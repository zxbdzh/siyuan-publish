import type { PublishSignal } from './kernel-events.js';

export type AutoPublishWork = { reconcile: boolean; documentIds: readonly string[] };

/** 统一协调保存、同步与补查；执行过程中收到的消息留给下一轮。 */
export function createAutoScheduler(run: (work: AutoPublishWork, signal: AbortSignal) => Promise<void>) {
  const dirty = new Set<string>();
  const lifetime = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let syncTimeout: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let syncing = false;
  let reconcile = false;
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
    const work = { reconcile, documentIds: [...dirty] };
    dirty.clear();
    reconcile = false;
    running = true;
    try {
      await run(work, lifetime.signal);
      failures = 0;
    } catch {
      // 失败不能丢弃已合并的保存事件；退避后重新读取源文档。
      for (const id of work.documentIds) dirty.add(id);
      reconcile ||= work.reconcile;
      due = Math.max(due, Date.now() + Math.min(30_000 * 2 ** failures++, 300_000));
    } finally {
      running = false;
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
        if (signal.kind === 'sync-end') reconcile = true;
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
  } };
}
