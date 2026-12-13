import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { MAX_POST_DOCUMENTS, type ManifestDocument } from '@siyuan-publish/shared';
import type { BlogTreeRow } from './blog-tree.js';
import { preparePostBatch, type PostBatchTarget } from './publish.js';
import type { PublishTransport } from './publish-transport.js';
import { SiteError, type Device, type PublishSite } from './site.js';
import { freezeDocument, readAutomaticSource, type SourceDocument } from './siyuan-document.js';

const hash = (value: string) => bytesToHex(sha256(new TextEncoder().encode(value)));
type Stamp = { source: string; digest: string };

// 只有不依赖其他块、附件和派生属性的静态稿才可复用正文摘要。未知节点按需要重新导出处理。
function selfContained(raw: string, source: SourceDocument, row: BlogTreeRow) {
  if (source.assets.length || source.av?.length || source.dynamicScope?.length || source.titleImage ||
      source.tags?.length || source.summary || source.title !== row.title || source.hpath !== row.hpath ||
      /block-ref|file-annotation-ref|siyuan:\/\/blocks|assets\/|title-img|NodeAttributeView|NodeBlockQueryEmbed/i.test(raw)) return false;
  const nodes = [JSON.parse(raw)];
  while (nodes.length) {
    const node = nodes.pop();
    if (!/^Node(Document|Paragraph|Heading|Text|List|ListItem|Blockquote|SuperBlock|ThematicBreak|CodeBlock|CodeBlockCode|CodeBlockFenceInfoMarker|Table|TableHead|TableRow|TableCell|SoftBreak|HardBreak|TaskListItemMarker)$/.test(node?.Type) &&
        !(node?.Type === 'NodeTextMark' && /^(strong|em|mark|s|u|code|sub|sup)( (strong|em|mark|s|u|code|sub|sup))*$/.test(node.TextMarkType))) return false;
    if (node.Children) for (const child of node.Children) nodes.push(child);
  }
  return true;
}

export async function reviewBlogTree(options: {
  docs: BlogTreeRow[]; order: Map<string, number>; target: PostBatchTarget; device: Device; epoch: number;
  site: Pick<PublishSite, 'origin' | 'previewBatch'>; transport: PublishTransport; update: boolean; untitled: string;
  storage: Pick<Storage, 'getItem' | 'setItem'>; format: string; progress: (row: BlogTreeRow, n: number, total: number) => void;
  onPreview?: () => void;
}) {
  const { docs, order, target, device, epoch, site, transport, storage, update, format } = options;
  if (docs.length > MAX_POST_DOCUMENTS) throw new SiteError('UPLOAD_TOO_LARGE');
  const key = `siyuan-publish:scan:${site.origin}:${device.deviceId}:${target.notebookId}:${target.path}`;
  // 只存内容指纹和上一次已核实的 HTML 哈希。更换内核、导出设置、设备轮次会令旧依据失效。
  const fingerprint = (row: BlogTreeRow, raw: string) => hash(JSON.stringify([1, format, epoch, row.id, row.path,
    row.hpath, row.title, order.get(row.id), row.id === target.documentId ? target.alias : null]) + raw);
  let previous: Record<string, Stamp> = {};
  if (update && !target.single && format) {
    try { previous = JSON.parse(storage.getItem(key) ?? '{}') ?? {}; } catch { /* 无法读取时走完整导出。 */ }
  }
  const stamps = new Map<string, Stamp>();
  const cached = new Map<string, ManifestDocument>();
  const candidates = docs.filter(row => /^[a-f0-9]{64}$/.test(previous[row.id]?.digest ?? ''));
  let cursor = 0;
  // 限制同时在内存里的源文件数。只读本机源文件，未变的篇目不执行 HTML 导出和附件读取。
  await Promise.all(Array.from({ length: Math.min(6, candidates.length) }, async () => {
    while (cursor < candidates.length) {
      const row = candidates[cursor++]!;
      const stamp = previous[row.id]!;
      const raw = await readAutomaticSource(row.id, target.notebookId, row.path, transport);
      if (stamp.source !== fingerprint(row, raw)) continue;
      stamps.set(row.id, stamp);
      cached.set(row.id, { documentId: row.id, title: row.title, hpath: row.hpath, treePath: row.path.slice(0, -3),
        siblingOrder: order.get(row.id), sourceUpdatedAt: 0, digest: stamp.digest, assets: [], tags: [], av: [], dynamicScope: [],
        ...(row.id === target.documentId && target.alias ? { alias: target.alias } : {}) });
    }
  }));
  const exported = new Map<string, SourceDocument>();
  const checks = new Map<string, () => Promise<boolean>>();
  async function read(rows: BlogTreeRow[]) {
    for (const [index, row] of rows.entries()) {
      options.progress(row, index + 1, rows.length);
      const frozen = await freezeDocument(row.id, target.notebookId, transport, true, options.untitled);
      if (frozen.path !== row.path) throw new SiteError('SOURCE_CHANGED');
      const source = { ...frozen.blog, siblingOrder: order.get(row.id) };
      if (format && selfContained(frozen.raw, source, row)) {
        stamps.set(row.id, { source: fingerprint(row, frozen.raw), digest: hash(source.html) });
      } else stamps.delete(row.id);
      exported.set(row.id, source);
      checks.set(row.id, frozen.unchanged);
      cached.delete(row.id);
    }
  }
  await read(docs.filter(row => !cached.has(row.id)));
  async function compare() {
    const sources = docs.flatMap(row => exported.get(row.id) ?? []);
    const batch = await preparePostBatch(sources, target, device);
    const documents = new Map(batch.manifest.documents.map(doc => [doc.documentId, doc]));
    // 预览始终按完整范围比对；缓存行没有 HTML 文件，绝不塞进真正上传的清单。
    options.onPreview?.();
    const preview = await site.previewBatch(device, { target: batch.manifest.target,
      documents: docs.map(row => documents.get(row.id) ?? cached.get(row.id)!) }, { noWithdraw: update, metadata: true });
    // 接管会使先前设备的摘要失效。整批已导出时由调用方再次核对最新轮次并要求确认。
    if (preview.epoch !== epoch && cached.size) throw new SiteError('EPOCH_STALE');
    return { preview, batch, sources };
  }
  let plan = await compare();
  const changed = () => new Set([...plan.preview.added, ...plan.preview.modified].map(doc => doc.documentId));
  const initial = changed();
  const recheck = docs.filter(row => cached.has(row.id) && (plan.preview.firstPublish !== false || initial.has(row.id)));
  if (recheck.length) {
    await read(recheck);
    plan = await compare();
  }
  const pending = changed();
  if ([...pending].some(id => !exported.has(id))) throw new SiteError('BASE_CONFLICT');
  const remember = (success: { documentId: string }[]) => {
    if (!format || target.single) return;
    const done = new Set(success.map(item => item.documentId));
    const safe = [...stamps].filter(([id]) => done.has(id) || (plan.preview.firstPublish === false && !pending.has(id)));
    try { storage.setItem(key, JSON.stringify(Object.fromEntries(safe))); } catch { /* 不影响已确认的线上结果。 */ }
  };
  async function verify(sources: SourceDocument[]) {
    for (const source of sources) if (!await checks.get(source.documentId)?.()) throw new SiteError('SOURCE_CHANGED');
  }
  return { ...plan, rechecked: recheck.length, remember, verify };
}
