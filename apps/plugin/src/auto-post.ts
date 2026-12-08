import type { AutoPublishWork } from './auto-scheduler.js';
import type { PublishRoot } from './blog-root.js';
import { fetchBlogSiblingOrder, fetchBlogTree, fetchDrafts, scanBlogTree } from './blog-tree.js';
import { prepareAutomaticPost, preparePostBatch } from './publish.js';
import type { PublishTransport } from './publish-transport.js';
import { exportDocument, readAutomaticSource } from './siyuan-document.js';
import { SiteError, type Device, type PublishSite } from './site.js';

export function createAutoPostRunner(site: PublishSite, device: Device, transport: PublishTransport) {
  const pending = new Map<string, string>();

  async function finish(documentId: string, jobId: string, signal: AbortSignal) {
    const deadline = Date.now() + 120_000;
    while (!signal.aborted && Date.now() < deadline) {
      const result = await site.getJob(device, jobId).catch((error: unknown) => {
        if (error instanceof SiteError && error.code === 'NOT_FOUND') return undefined;
        throw error;
      });
      if (!result) return false;
      if (result.state === 'failed') {
        pending.delete(documentId);
        throw new SiteError(result.errorCode);
      }
      if (result.state === 'done') {
        if (!('posts' in result) || result.posts.length !== 1 || result.posts[0]?.documentId !== documentId) {
          throw new SiteError('INVALID_RESPONSE');
        }
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
    signal.throwIfAborted();
    throw new SiteError('POLL_TIMEOUT');
  }

  return async (roots: readonly PublishRoot[], work: AutoPublishWork, signal: AbortSignal,
    stillEnabled: (root: PublishRoot) => Promise<boolean>) => {
    if (!roots.length) return;
    signal.throwIfAborted();
    const state = await site.getDevice(device);
    if (!state.autoPublish) return;
    const wanted = new Set(work.documentIds);
    const completed = new Set<string>();
    const trees = new Map<string, Awaited<ReturnType<typeof fetchBlogTree>>>();
    let failure: unknown;
    for (const root of roots) {
      signal.throwIfAborted();
      try {
        let tree = trees.get(root.notebookId);
        if (!tree) {
          tree = await fetchBlogTree(root.notebookId, transport);
          trees.set(root.notebookId, tree);
        }
        const rows = scanBlogTree(tree, root.path).filter(({ id, draft }) => !draft && (work.reconcile || wanted.has(id)));
        for (const row of rows) {
          signal.throwIfAborted();
          if (completed.has(row.id)) continue;
          try {
            const prior = pending.get(row.id);
            // 上传响应丢失时，先查原任务，避免为同一轮导出生成第二个任务。
            if (prior) {
              await finish(row.id, prior, signal);
              pending.delete(row.id);
              // 查询期间可能又收到保存事件，仍需读最新源文档并向站点核对。
            }
            const before = await readAutomaticSource(row.id, root.notebookId, row.path, transport);
            if (before === undefined) continue;
            const source = await exportDocument(row.id, root.notebookId, transport, true);
            const order = await fetchBlogSiblingOrder(root.notebookId, [row], transport);
            if (source.treePath !== row.path.slice(0, -3)) throw new SiteError('BASE_CONFLICT');
            const draft = await preparePostBatch([{ ...source, siblingOrder: order.get(row.id) }], root, device);
            const preview = await site.previewAutomaticPost(device, draft.manifest);
            if (preview.epoch !== state.epoch) throw new SiteError('EPOCH_STALE');
            const batch = prepareAutomaticPost(draft, preview);
            if (!batch) continue;
            // 导出时可能同步了草稿、移动目录或换了内容。上传前重读原文及继承后的草稿状态。
            const ancestors = source.treePath.slice(1).split('/');
            if ((await fetchDrafts(ancestors, transport)).size || !await stillEnabled(root)) continue;
            if (await readAutomaticSource(row.id, root.notebookId, row.path, transport) !== before) throw new SiteError('BASE_CONFLICT');
            signal.throwIfAborted();
            pending.set(row.id, batch.jobId);
            try {
              await site.submitShare(device, batch, { noWithdraw: true });
            } catch (error) {
              if (!(error instanceof SiteError) || !['UNREACHABLE', 'INVALID_RESPONSE'].includes(error.code)) pending.delete(row.id);
              throw error;
            }
            if (!await finish(row.id, batch.jobId, signal)) throw new SiteError('POLL_TIMEOUT');
            pending.delete(row.id);
            completed.add(row.id);
          } catch (error) {
            // 唯一失败篇保留线上版本；其它可用文档仍有机会发布。
            if (error instanceof SiteError && ['FORBIDDEN', 'EPOCH_STALE', 'DEVICE_REVOKED', 'AUTH_REQUIRED'].includes(error.code)) throw error;
            failure ??= error;
          }
        }
      } catch (error) {
        // 未确认的目录不能提交，另一个显式启用且已确认的重叠目录仍可处理。
        if (error instanceof SiteError && error.code === 'FORBIDDEN') continue;
        if (error instanceof SiteError && ['EPOCH_STALE', 'DEVICE_REVOKED', 'AUTH_REQUIRED'].includes(error.code)) throw error;
        failure ??= error;
      }
    }
    if (failure) throw failure;
  };
}
