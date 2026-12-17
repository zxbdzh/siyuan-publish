import type { CreatedDocument, PublishSignal } from './kernel-events.js';

export type AutoPublishWork = { reconcile: boolean; syncOnly?: boolean; documentIds: readonly string[];
  /** 本轮明确可信的新建证据；移动或再次保存不会让普通保存变成新增。 */
  creations: readonly CreatedDocument[] };

/** 统一协调保存、同步与补查；执行过程中收到的消息留给下一轮。 */
export function createAutoScheduler(run: (work: AutoPublishWork, signal: AbortSignal) => Promise<void>) {
  const dirty = new Set<string>();
  // 新建证据只保留到本轮消费；同一篇后续保存不改变证据，移动则立即撤回。
  const creations = new Map<string, CreatedDocument>();
  let activeCreations: CreatedDocument[] = [];
  const lifetime = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let syncTimeout: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let syncing = false;
  let reconcile: boolean | 'sync' = false;
  let due = 0;
  let failures = 0;

  function schedule(delay: number) {
    due = Date.now() + delay;
    arm();
  }

  function arm() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (lifetime.signal.aborted || running || syncing || (!reconcile && !dirty.size)) return;
    timer = setTimeout(() => { timer = undefined; void flush(); }, Math.max(0, due - Date.now()));
  }

  async function flush() {
    activeCreations = [...creations.values()];
    const work = { reconcile: !!reconcile, documentIds: [...dirty], creations: activeCreations,
      ...(reconcile === 'sync' && !dirty.size && !activeCreations.length ? { syncOnly: true } : {}) };
    dirty.clear();
    reconcile = false;
    creations.clear();
    running = true;
    try {
      await run(work, lifetime.signal);
      failures = 0;
    } catch {
      // 失败不能丢弃已合并的保存事件或尚未消费的创建证据；退避后重新读取源文档。
      for (const id of work.documentIds) dirty.add(id);
      for (const creation of activeCreations) if (!creations.has(creation.documentId)) creations.set(creation.documentId, creation);
      if (work.reconcile) reconcile = true;
      due = Math.max(due, Date.now() + Math.min(30_000 * 2 ** failures++, 300_000));
    } finally {
      running = false;
      activeCreations = [];
      arm();
    }
  }

  function receive(signal: PublishSignal) {
    if (lifetime.signal.aborted) return;
    switch (signal.kind) {
      case 'saved':
        dirty.add(signal.documentId);
        schedule(30_000);
        break;
      case 'created':
        // 创建后仍可能立即编辑或移动，和保存一样静默 30 秒再核对路径。
        creations.set(signal.document.documentId, signal.document);
        dirty.add(signal.document.documentId);
        schedule(30_000);
        break;
      case 'moved': {
        // 父目录移动也撤回后代的创建证据，包括正在导出以及等待退避重试的批次。
        const movedIds = new Set(signal.documents.map((d) => d.documentId));
        const stale = (doc: CreatedDocument) => signal.uncertain || doc.treePath.split('/').some((id) => movedIds.has(id));
        for (const [id, doc] of creations) if (stale(doc)) creations.delete(id);
        for (let i = activeCreations.length - 1; i >= 0; i--) if (stale(activeCreations[i]!)) activeCreations.splice(i, 1);
        for (const id of movedIds) dirty.add(id);
        if (signal.uncertain) reconcile = true;
        schedule(30_000);
        break;
      }
      case 'sync-start':
        syncing = true;
        if (syncTimeout !== undefined) clearTimeout(syncTimeout);
        // 中断或断线可能漏掉结束消息，超时后只恢复常规对账，不推断删除。
        syncTimeout = setTimeout(() => {
          syncing = false;
          reconcile = true;
          schedule(30_000);
        }, 15 * 60_000);
        arm();
        break;
      case 'sync-end':
      case 'sync-fail':
        if (syncTimeout !== undefined) clearTimeout(syncTimeout);
        syncTimeout = undefined;
        syncing = false;
        // 同步结束不能覆盖已排队的启动、重连、失败重试或定期核对。
        if (signal.kind === 'sync-end') reconcile ||= 'sync';
        schedule(signal.kind === 'sync-end' ? 5_000 : 30_000);
        break;
      case 'reconcile':
        reconcile = true;
        schedule(Math.max(5_000, due - Date.now()));
        break;
    }
  }

  const periodic = setInterval(() => receive({ kind: 'reconcile' }), 6 * 60 * 60_000);
  return { receive, stop() {
    lifetime.abort();
    if (timer !== undefined) clearTimeout(timer);
    if (syncTimeout !== undefined) clearTimeout(syncTimeout);
    clearInterval(periodic);
    dirty.clear();
    creations.clear();
  } };
}
