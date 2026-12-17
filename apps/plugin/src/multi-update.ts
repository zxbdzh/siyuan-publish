import { publishManifestSchema, REVIEWED_PROTOCOL_VERSION, type PublishManifest, type ReaderReview, type ShareCheck } from '@siyuan-publish/shared';
import { fetchDrafts } from './blog-tree.js';
import type { DocumentTarget } from './document-home.js';
import { preparePostBatch, prepareShareChange, type PreparedShare } from './publish.js';
import type { PublishTransport } from './publish-transport.js';
import { SiteError, type Device, type PublishSite } from './site.js';
import { freezeDocument, standaloneDocument } from './siyuan-document.js';

export type Destination = { kind: 'share' | 'post'; publicationId: string; revisionId: string;
  visibility?: 'link' | 'password' | 'public'; burn?: boolean; historyPaused?: boolean; name: string; access: string; url: string; count: number; position: number };
type Batch = PreparedShare & { manifest: PublishManifest };
export type Reviewed = { destination: Destination; batch: Batch; preview: ReaderReview; confirmedScope: boolean };
export type UpdateTask = Pick<Destination, 'publicationId' | 'kind'> & { group: string; jobId: string;
  documentId: string; createdAt: number; state: 'pending' | 'sending' | 'done' | 'unchanged' | 'failed'; error?: string };

// 只记录恢复查询所需的身份。按站点和设备分开，任务标题、地址、正文、签名和附件均不落盘。
export function updateHistory(storage: Pick<Storage, 'setItem' | 'getItem'>, origin: string, device: Device) {
  const key = 'siyuan-publish:updates:' + origin + ':' + device.deviceId;
  const list = (): UpdateTask[] => {
    const value = JSON.parse(storage.getItem(key) || '[]');
    if (!Array.isArray(value)) throw new SiteError('INVALID_RESPONSE');
    return value.filter(item => item && typeof item.jobId === 'string' && typeof item.publicationId === 'string'
      && typeof item.documentId === 'string' && typeof item.createdAt === 'number');
  };
  const save = (items: UpdateTask[]) => {
    const ids = new Set(items.map(item => item.jobId));
    const merged = [...items, ...list().filter(item => !ids.has(item.jobId))].sort((a,b) => b.createdAt - a.createdAt);
    storage.setItem(key, JSON.stringify(merged.filter((item, index) => index < 100 || item.state === 'sending' || item.state === 'pending')));
  };
  return { list, save };
}

export async function prepareReviews(target: DocumentTarget, selected: Destination[], site: PublishSite, device: Device,
  transport: PublishTransport, untitled: string, options?: { direct: boolean; signal: AbortSignal; stage?: (value: 'source' | 'check' | 'preview') => void }) {
  const { epoch, protectionVersion } = await site.getDevice(device);
  if (protectionVersion === undefined) throw new SiteError('UPGRADE_REQUIRED');
  options?.signal.throwIfAborted();
  options?.stage?.('source');
  const frozen = await freezeDocument(target.id, target.notebookId, transport, selected.some(d => d.kind === 'post'), untitled);
  const blog = standaloneDocument(frozen.blog);
  const checkDraft = async () => {
    const ids = frozen.path.slice(1, -3).split('/');
    if ((await fetchDrafts(ids, transport)).size) throw new SiteError('BLOG_DRAFT');
  };
  const items: Reviewed[] = [];
  let quick: (Omit<Reviewed, 'preview'> & { preview: ShareCheck }) | undefined;
  const failures = new Map<string, unknown>();
  for (const destination of selected) {
    try {
      const { revisionId, publicationId, kind } = destination;
      if (kind === 'post') await checkDraft();
      // 签名覆盖两类清单。这里仅允许站点计算范围差异，实际扩展须在该处的 review 再明确勾选。
      const batch = kind === 'post' ? await preparePostBatch([blog], { ...blog, single: true }, device) :
        await prepareShareChange(frozen.share, device, revisionId, epoch, { publicationId, action: 'replace', confirmedScope: true });
      batch.manifest = publishManifestSchema.parse({ ...batch.manifest, baseRevisionId: revisionId, deviceEpoch: epoch, protectionVersion });
      options?.signal.throwIfAborted();
      const mode = destination.visibility;
      const direct = options?.direct && selected.length === 1 && kind === 'share' && !destination.historyPaused && !destination.burn &&
        (mode === 'link' || mode === 'password');
      options?.stage?.(direct ? 'check' : 'preview');
      const preview = direct ? await site.checkShare(device, batch.manifest, frozen.share.html, mode, options.signal) :
        await site.review(device, batch.manifest, kind === 'post' ? blog.html : frozen.share.html);
      options?.signal.throwIfAborted();
      if ('unchanged' in preview) {
        // 慢请求期间也可能又存过稿。未变时在报结果前复查，已改时交给提交前的同一次复查。
        if (preview.unchanged && !await frozen.unchanged()) throw new SiteError('SOURCE_CHANGED');
        quick = { batch, destination, preview, confirmedScope: false };
      } else items.push({ batch, destination, preview, confirmedScope: false });
    } catch (error) { failures.set(destination.publicationId, error); }
  }
  return { frozen, checkDraft, quick, items, failures };
}

export async function lookupUpdate(site: PublishSite, device: Device, task: UpdateTask): Promise<UpdateTask> {
  const job = await site.getJob(device, task.jobId);
  if (job.state === 'failed') return { ...task, state: 'failed', error: job.errorCode };
  if (job.state !== 'done') return { ...task, state: 'sending' };
  const result = 'posts' in job ? task.kind === 'post' && job.posts.find(p => p.documentId === task.documentId)
    : task.kind === 'share' && job;
  if (!result) throw new SiteError('INVALID_RESPONSE');
  return { ...task, state: result.unchanged ? 'unchanged' : 'done' };
}


/** 上次提交的响应丢失时，只查原任务。这次点击不发送另一份正文。 */
export async function recoverUpdate(site: PublishSite, device: Device, history: ReturnType<typeof updateHistory>, documentId: string, publicationId: string) {
  const task = history.list().find(t => t.state === 'sending' && t.documentId === documentId && t.publicationId === publicationId);
  if (!task) return;
  try {
    const next = await lookupUpdate(site, device, task);
    history.save([next]);
    return next;
  } catch (reason) {
    // 明确未找到才允许下次点击重新核对；超时与断网仍保留原任务号。
    if (!(reason instanceof SiteError && reason.code === 'NOT_FOUND' && reason.status === 404)) throw reason;
    const next = { ...task, state: 'pending' as const };
    history.save([next]);
    return next;
  }
}
type Plan = Awaited<ReturnType<typeof prepareReviews>>;
export async function submitReviews(plan: Pick<Plan, 'frozen' | 'checkDraft'> & { items: Array<Reviewed | NonNullable<Plan['quick']>> }, site: PublishSite, device: Device,
  history: ReturnType<typeof updateHistory>, onChange: (task: UpdateTask) => void, active: () => boolean) {
  if (!plan.items.length || plan.items.some(item => item.preview.expanded && !item.confirmedScope)) throw new SiteError('DYNAMIC_SCOPE_EXPANDED');
  if (!await plan.frozen.unchanged()) throw new SiteError('SOURCE_CHANGED');
  // 防止将“已经相同”的只读结果误当成一项待上传任务。
  if (plan.items.some(item => 'unchanged' in item.preview && item.preview.unchanged)) throw new SiteError('INVALID_MANIFEST');
  const group = plan.items[0]!.batch.jobId;
  const tasks: UpdateTask[] = plan.items.map(({ batch, destination }) => ({
    group, jobId: batch.jobId, documentId: batch.manifest.target.documentId, kind: destination.kind,
    publicationId: destination.publicationId, createdAt: Date.now(), state: 'pending',
  }));
  if (!active()) return;
  history.save(tasks);
  const record = (task: UpdateTask) => { history.save([task]); onChange(task); };
  for (const [index, item] of plan.items.entries()) {
    if (!active()) break;
    let task = tasks[index]!;
    const { batch, preview: { signature, expiresAt }, confirmedScope } = item;
    try {
      if (task.kind === 'post') await plan.checkDraft();
      if (expiresAt <= Date.now()) throw new SiteError('BASE_CONFLICT');
      const manifest = publishManifestSchema.parse({ ...batch.manifest, protocol: REVIEWED_PROTOCOL_VERSION,
        review: { signature, expiresAt, confirmedScope } });
      batch.form.set('manifest', JSON.stringify(manifest));
      if (!active()) break;
      task = { ...task, state: 'sending' };
      record(task);
      await site.submitShare(device, batch, { previewEpoch: manifest.deviceEpoch, noWithdraw: true });
    } catch (error) {
      // 没有收到响应不能宣称失败，下面仍用原任务回查，避免作者误把已提交项重新上传。
      if (task.state === 'pending' || (error instanceof SiteError && !['UNREACHABLE', 'INVALID_RESPONSE'].includes(error.code))) {
        record({ ...task, state: 'failed', error: error instanceof SiteError ? error.code : 'INVALID_MANIFEST' });
        continue;
      }
    }
    try {
      for (let attempt = 0; attempt < 8 && active(); attempt++) {
        const result = await lookupUpdate(site, device, task);
        if (result.state !== 'sending') { record(result); break; }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    } catch { onChange(task); }
  }
}
