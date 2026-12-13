import type { DocumentTarget } from './document-home.js';
import { prepareShareBatch, prepareShareChange } from './publish.js';
import type { PublishTransport } from './publish-transport.js';
import { exportDocument, exportSelectedShareDocuments, type SourceDocument } from './siyuan-document.js';
import { SiteError, type Device, type PublishSite, type WorkflowShare } from './site.js';

/** 每次提交固定这条链接、这份源快照与基线；服务端指出动态范围扩大后才请作者核对。 */
export async function updateHomeShare(options: {
  target: DocumentTarget; share: WorkflowShare; whole: boolean; site: PublishSite; device: Device;
  transport: PublishTransport; untitled: string; active: () => boolean;
  confirmScope: (sources: SourceDocument[]) => Promise<boolean>;
  documentError: (title: string, error: unknown) => string;
  track: (jobId: string | null) => void;
}) {
  const { target, share, whole, site, device, transport, untitled, active } = options;
  if (!active()) return false;
  const { epoch, protectionVersion } = await site.getDevice(device);
  if (!active()) return false;
  // 精确匹配地址和发布对象，避免同篇文档多条链接串用；只更新按钮必须仍对应线上成员。
  const latest = (await site.listRelatedShares(device, target.id)).find((s) => s.publicationId === share.publicationId && s.shareUrl === share.shareUrl);
  if (!latest || latest.notebookId !== target.notebookId || latest.rootDocumentId !== share.rootDocumentId) throw new SiteError('SHARE_INACTIVE');
  if (latest.revisionId !== share.revisionId) throw new SiteError('BASE_CONFLICT');
  let sources: SourceDocument[];
  let batchTarget;
  if (whole && latest.hasDirectory) {
    let failure: string | undefined;
    const result = await exportSelectedShareDocuments(latest.rootDocumentId, latest.notebookId, latest.members,
      true, transport, untitled, () => {}, (title, error) => { failure ??= options.documentError(title, error); });
    if (!result) throw new Error(failure ?? new SiteError('SHARE_MEMBERS_CHANGED').message);
    sources = result.sources;
    batchTarget = result.target;
  } else {
    try { sources = [await exportDocument(target.id, latest.notebookId, transport, false, untitled)]; }
    catch (error) { throw new Error(options.documentError(target.title, error)); }
  }
  for (const confirmed of [false, true]) {
    if (!active()) return false;
    const batch = batchTarget ? await prepareShareBatch(sources, batchTarget, device, undefined, undefined,
      latest.revisionId, confirmed ? undefined : epoch) : await prepareShareChange(sources[0]!, device, latest.revisionId, epoch,
      { publicationId: latest.publicationId, action: 'replace', ...(confirmed ? { confirmedScope: true } : {}) });
    if (!active()) return false;
    options.track(batch.jobId);
    try {
      await site.submitShare(device, batch, { previewEpoch: epoch, protectionVersion });
      const deadline = Date.now() + 120_000;
      do {
        if (!active()) return false;
        const job = await site.getJob(device, batch.jobId);
        if (job.state === 'done') {
          if (!('shareUrl' in job) || job.shareUrl !== latest.shareUrl) throw new SiteError('INVALID_RESPONSE');
          options.track(null);
          return true;
        }
        if (job.state === 'failed') { options.track(null); throw new SiteError(job.errorCode); }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      } while (Date.now() < deadline);
      throw new SiteError('POLL_TIMEOUT');
    } catch (error) {
      // 明确拒绝可重新操作；响应丢失要保留原任务编号，避免重复提交另一次发布。
      if (error instanceof SiteError && !['UNREACHABLE', 'POLL_TIMEOUT', 'INVALID_RESPONSE'].includes(error.code)) options.track(null);
      if (!(error instanceof SiteError) || error.code !== 'DYNAMIC_SCOPE_EXPANDED' || confirmed) throw error;
      if (!active() || !await options.confirmScope(sources)) return false;
    }
  }
  return false;
}
