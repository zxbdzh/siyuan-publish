import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { PROTOCOL_VERSION, publishManifestSchema, type PublishManifest } from '@siyuan-publish/shared';
import type { Device } from './site.js';
import { SiteError } from './site.js';
import type { SourceDocument } from './siyuan-document.js';

export type PreparedShare = { jobId: string; form: FormData; manifest?: PublishManifest };

function newJobId() {
  // 移动端通过普通 HTTP 访问思源时也要能生成随机任务 ID。
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const digest = async (blob: Blob) => bytesToHex(sha256(new Uint8Array(await blob.arrayBuffer())));

export async function prepareShare(source: SourceDocument, device: Device, jobId = newJobId()): Promise<PreparedShare> {
  const { documentId, notebookId, title, hpath, sourceUpdatedAt, assets } = source;
  const htmlPath = 'docs/source.html';
  const html = new Blob([source.html], { type: 'text/html' });
  const files = [{ path: htmlPath, blob: html }, ...assets];
  const mib = 1024 * 1024;
  if (files.length > 100 || files.some(({ blob }) => blob.size > 20 * mib) ||
      files.reduce((sum, { blob }) => sum + blob.size, 0) >= 50 * mib) throw new SiteError('UPLOAD_TOO_LARGE');
  const refs = [];
  // 逐份计算摘要，避免同时把全部附件复制到内存。
  for (const { path, blob } of assets) refs.push({ path, size: blob.size, mime: blob.type, hash: await digest(blob) });
  const manifest = publishManifestSchema.safeParse({
    protocol: PROTOCOL_VERSION, jobId, deviceId: device.deviceId, deviceEpoch: 0, kind: 'share',
    target: { documentId, notebookId, scope: 'doc', rootPath: hpath },
    baseRevisionId: null, // 当前入口每次新建独立分享，没有指定旧分享时不能覆盖。
    sourceUpdatedAt,
    documents: [{ documentId, title, hpath, htmlPath, digest: await digest(html), assets: refs, sourceUpdatedAt }],
  });
  if (!manifest.success) throw new SiteError('INVALID_MANIFEST');
  const json = JSON.stringify(manifest.data);
  if (new Blob([json]).size > 256 * 1024) throw new SiteError('UPLOAD_TOO_LARGE');
  const form = new FormData();
  form.set('manifest', json);
  for (const { path, blob } of files) form.append('file', blob, path);
  return { jobId, form };
}

export type PostBatchTarget = { documentId: string; notebookId: string; hpath: string; path?: string;
  /** 作者为该文档手动指定的文章地址；整棵树只有当前文档生效。 */
  alias?: string };

const maxFiles = 2000;
const maxUpload = 256 * 1024 * 1024;

/**
 * 博客批次：每篇文档独立 HTML，同一附件在整批中只上传一份。
 * 清单里的路径必须与导出的正文引用保持一致，单篇导出已完成这一步。
 */
export async function preparePostBatch(sources: readonly SourceDocument[], target: PostBatchTarget,
  device: Device, jobId = newJobId()): Promise<PreparedShare & { manifest: PublishManifest }> {
  if (!sources.length && !target.path) throw new SiteError('INVALID_MANIFEST');
  const files = new Map<string, Blob>();
  const htmls = sources.map((source) => {
    const path = `docs/${source.documentId}.html`;
    const blob = new Blob([source.html], { type: 'text/html' });
    if (files.has(path)) throw new SiteError('INVALID_MANIFEST');
    files.set(path, blob);
    return { path, blob };
  });
  const documents = [];
  for (const [index, source] of sources.entries()) {
    const refs = [];
    for (const { path, blob } of source.assets) {
      const previous = files.get(path);
      // 同一路径只允许同一份内容；不同内容会撞掉服务端的文件声明。
      if (previous && previous.size !== blob.size) throw new SiteError('INVALID_MANIFEST');
      if (!previous) files.set(path, blob);
      refs.push({ path, size: blob.size, mime: blob.type, hash: await digest(blob) });
    }
    const html = htmls[index]!;
    documents.push({ documentId: source.documentId, title: source.title, hpath: source.hpath, htmlPath: html.path,
      treePath: source.treePath, siblingOrder: source.siblingOrder, tags: source.tags, summary: source.summary,
      // 地址只挂在当前文档上，子树其他文档仍用各自的稳定地址。
      ...(source.documentId === target.documentId && target.alias ? { alias: target.alias } : {}),
      digest: await digest(html.blob), assets: refs, sourceUpdatedAt: source.sourceUpdatedAt });
  }
  if (files.size > maxFiles || [...files.values()].some((blob) => blob.size > 20 * 1024 * 1024) ||
      [...files.values()].reduce((sum, blob) => sum + blob.size, 0) >= maxUpload) throw new SiteError('UPLOAD_TOO_LARGE');
  const manifest = publishManifestSchema.safeParse({
    protocol: PROTOCOL_VERSION, jobId, deviceId: device.deviceId, deviceEpoch: 0, kind: 'post',
    target: { documentId: target.documentId, notebookId: target.notebookId,
      scope: target.path === '/' || target.hpath === '/' ? 'notebook' : 'tree', rootPath: target.hpath, treePath: target.path },
    baseRevisionId: null,
    sourceUpdatedAt: Math.max(0, ...sources.map((source) => source.sourceUpdatedAt)),
    documents,
  });
  if (!manifest.success) throw new SiteError('INVALID_MANIFEST');
  const json = JSON.stringify(manifest.data);
  if (new Blob([json]).size > 1024 * 1024) throw new SiteError('UPLOAD_TOO_LARGE');
  const form = new FormData();
  form.set('manifest', json);
  for (const [path, blob] of files) form.append('file', blob, path);
  // 预览与上传复用解析后的同一份清单，避免重新导出或计算摘要。
  return { jobId, form, manifest: manifest.data };
}
