import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { AUTO_POST_PROTOCOL_VERSION, AUTO_SHARE_PROTOCOL_VERSION, MAX_PUBLISH_FILES, MAX_PUBLISH_MANIFEST_BYTES, PROTOCOL_VERSION, SHARE_CHANGE_PROTOCOL_VERSION, SHARE_FILE_MIB, SHARE_PROTOCOL_VERSION, SHARE_SOURCE_MIB, publishManifestSchema, shareAccessInputSchema, type PublishManifest, type ShareAccessInput, type ShareChange } from '@siyuan-publish/shared';
import type { Device, PublishSite } from './site.js';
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

export function prepareShare(source: SourceDocument, device: Device, jobId = newJobId()): Promise<PreparedShare> {
  const { documentId, notebookId, hpath } = source;
  return prepareShareBatch([source], { documentId, notebookId, scope: 'doc', rootPath: hpath }, device, undefined, jobId);
}

export async function prepareShareBatch(sources: readonly SourceDocument[], target: PublishManifest['target'], device: Device,
  access?: ShareAccessInput, jobId = newJobId(), baseRevisionId: string | null = null,
  automaticEpoch?: number, protectionVersion?: number): Promise<PreparedShare & { manifest: PublishManifest }> {
  const settings = shareAccessInputSchema.optional().safeParse(access);
  if (!settings.success || (baseRevisionId !== null && access !== undefined) ||
      !sources.some(({ documentId }) => documentId === target.documentId) ||
      new Set(sources.map(({ documentId }) => documentId)).size !== sources.length ||
      sources.some(({ notebookId }) => notebookId !== target.notebookId)) throw new SiteError('INVALID_MANIFEST');
  const single = target.scope === 'doc';
  const mib = 1024 * 1024;
  const files: { path: string; blob: Blob }[] = [];
  let size = 0;
  function add(path: string, blob: Blob) {
    size += blob.size;
    // 与导出层共用同一组上限；单附件超限算附件本身太大，合计超限算整批装不下。
    if (files.length >= (single ? 100 : MAX_PUBLISH_FILES) || blob.size > SHARE_FILE_MIB * mib ||
        size >= SHARE_SOURCE_MIB * mib) throw new SiteError('UPLOAD_TOO_LARGE');
    files.push({ path, blob });
  }
  const documents = [];
  for (const source of sources) {
    const { documentId, title, hpath, sourceUpdatedAt, treePath, siblingOrder } = source;
    const htmlPath = single ? 'docs/source.html' : `docs/${documentId}.html`;
    const html = new Blob([source.html], { type: 'text/html' });
    add(htmlPath, html);
    const assets = [];
    for (const [index, { path, blob }] of source.assets.entries()) {
      // 同名附件可以来自不同目录；上传位置独立，正文仍引用该篇的原始路径。
      const uploadPath = single ? undefined : `attachments/${documentId}/${index}`;
      add(uploadPath ?? path, blob);
      assets.push({ path, uploadPath, size: blob.size, mime: blob.type, hash: await digest(blob) });
    }
    documents.push({ documentId, title, hpath, htmlPath, assets, av: source.av, dynamicScope: source.dynamicScope ?? [],
      digest: await digest(html), sourceUpdatedAt,
      ...(!single ? { treePath, siblingOrder } : {}) });
  }
  const manifest = publishManifestSchema.safeParse({
    protocol: automaticEpoch !== undefined ? AUTO_SHARE_PROTOCOL_VERSION : settings.data || !single ? SHARE_PROTOCOL_VERSION : PROTOCOL_VERSION,
    jobId, deviceId: device.deviceId, deviceEpoch: automaticEpoch ?? 0, protectionVersion, kind: 'share', target,
    baseRevisionId,
    sourceUpdatedAt: Math.max(0, ...documents.map((doc) => doc.sourceUpdatedAt)), documents,
  });
  if (!manifest.success) throw new SiteError('INVALID_MANIFEST');
  // 更新只替换正文和附件，沿用链接原有的可见性、密码和截止时间。
  const json = JSON.stringify({ ...manifest.data,
    access: baseRevisionId === null ? settings.data ?? (single ? undefined : { visibility: 'link' }) : undefined });
  if (new Blob([json]).size > (single ? 256 * 1024 : MAX_PUBLISH_MANIFEST_BYTES)) throw new SiteError('UPLOAD_TOO_LARGE');
  const form = new FormData();
  form.set('manifest', json);
  for (const { path, blob } of files) form.append('file', blob, path);
  // 清单预览不携带密码；仅在用户确认后把 multipart 交给上传。
  return { jobId, form, manifest: manifest.data };
}

/**
 * 单篇部分更新：只导出目标文档，服务端保留链接里的其他成员和线上资源。
 * epoch 由调用方先 getDevice 取得；append 的创建证据由跟随流程生成后传入。
 */
export async function prepareShareChange(source: SourceDocument, device: Device, baseRevisionId: string,
  epoch: number, shareChange: ShareChange, jobId = newJobId()): Promise<PreparedShare & { manifest: PublishManifest }> {
  const { documentId, notebookId, hpath } = source;
  const batch = await prepareShareBatch([source], { documentId, notebookId, scope: 'doc', rootPath: hpath }, device,
    undefined, jobId, baseRevisionId);
  const parsed = publishManifestSchema.safeParse({ ...batch.manifest, protocol: SHARE_CHANGE_PROTOCOL_VERSION,
    deviceEpoch: epoch, shareChange });
  if (!parsed.success) throw new SiteError('INVALID_MANIFEST');
  const json = JSON.stringify(parsed.data);
  if (new Blob([json]).size > 256 * 1024) throw new SiteError('UPLOAD_TOO_LARGE');
  batch.form.set('manifest', json);
  // 返回与 prepareShareBatch 相同的结构，提交仍走 site.submitShare。
  return { ...batch, manifest: parsed.data };
}

/** 复用已经预览过的单篇正文和附件，后台只替换任务协议及其逐篇基线。 */
export function prepareAutomaticPost(batch: PreparedShare & { manifest: PublishManifest },
  preview: Awaited<ReturnType<PublishSite['previewAutomaticPost']>>) {
  const [document] = batch.manifest.documents;
  if (!document || batch.manifest.documents.length !== 1) throw new SiteError('INVALID_MANIFEST');
  const baseline = preview.baselineByDocument.get(document.documentId);
  // 缺失表示站点未授权这篇；两项均为 null 才是站点明确确认的首次发布。
  if (!baseline) return undefined;
  const parsed = publishManifestSchema.safeParse({ ...batch.manifest, protocol: AUTO_POST_PROTOCOL_VERSION,
    deviceEpoch: preview.epoch, documents: [{ ...document, ...baseline }] });
  if (!parsed.success) throw new SiteError('INVALID_MANIFEST');
  const json = JSON.stringify(parsed.data);
  if (new Blob([json]).size > 1024 * 1024) throw new SiteError('UPLOAD_TOO_LARGE');
  batch.form.set('manifest', json);
  return { ...batch, manifest: parsed.data };
}
export type PostBatchTarget = { documentId: string; notebookId: string; hpath: string; path?: string; single?: boolean;
  /** 作者为该文档手动指定的文章地址；整棵树只有当前文档生效。 */
  alias?: string };

// 与服务端 blogBodyMetadata 对齐思源常见导出：空占位只作目录，图片、分隔线和图表仍算正文。
// shortcut: 客户端仅判断本地导出，站点清洗规则变更时需同步核对；长期应共用正文判定。
export function hasBlogBody(source: Pick<SourceDocument, 'html' | 'assets'>): boolean {
  const stack: DefaultTreeAdapterTypes.ChildNode[] = [...parseFragment(source.html).childNodes];
  const files = new Set(source.assets.map(({ path }) => path));
  const nonBody = /^(?:script|style|textarea|option|xmp|noscript|iframe|object|embed|form|input|button|select|svg|math|template)$/;
  while (stack.length) {
    const node = stack.pop()!;
    if ('value' in node && /[^\s​-‍﻿]/u.test(node.value)) return true;
    if (!('tagName' in node) || nonBody.test(node.tagName)) continue;
    const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
    if (attrs.class?.split(/\s+/).some((name) => /^(?:protyle-attr|protyle-icons|protyle-action__(?!language$)[-\w]+)$/.test(name)) ||
        attrs['data-type']?.split(/\s+/).includes('tag')) continue;
    if (node.tagName === 'div' && attrs['data-syp-html-block']) return true;
    if (node.tagName === 'hr' || attrs['data-content']) return true;
    if (node.tagName === 'img' && attrs.src) {
      const address = attrs.src.replace(/[\t\r\n]/g, '').trim();
      if (/^https?:\/\//i.test(address) && URL.canParse(address)) return true;
      try {
        const path = address.replace(/^\.\//, '').split(/[?#]/, 1)[0]!;
        if (path.startsWith('assets/') && files.has(path.split('/').map(decodeURIComponent).join('/'))) return true;
      } catch { /* 无效附件地址不会成为公开正文。 */ }
    }
    for (const child of node.childNodes) stack.push(child);
  }
  return false;
}

const maxFiles = 2000;
const maxUpload = 256 * 1024 * 1024;

/** 更新与自动更新只提交站点判定为新增或修改的文章，未变化的文档不必重复上传。 */
export function selectChangedSources<T extends { documentId: string }>(sources: readonly T[],
  added: readonly { documentId: string }[], modified: readonly { documentId: string }[]): T[] {
  const changed = new Set([...added, ...modified].map(({ documentId }) => documentId));
  return sources.filter(({ documentId }) => changed.has(documentId));
}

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
      titleImage: source.titleImage, av: source.av, dynamicScope: source.dynamicScope,
      // 地址只挂在当前文档上，子树其他文档仍用各自的稳定地址。
      ...(source.documentId === target.documentId && target.alias ? { alias: target.alias } : {}),
      digest: await digest(html.blob), assets: refs, sourceUpdatedAt: source.sourceUpdatedAt });
  }
  if (files.size > maxFiles || [...files.values()].some((blob) => blob.size > SHARE_FILE_MIB * 1024 * 1024) ||
      [...files.values()].reduce((sum, blob) => sum + blob.size, 0) >= maxUpload) throw new SiteError('UPLOAD_TOO_LARGE');
  const manifest = publishManifestSchema.safeParse({
    protocol: PROTOCOL_VERSION, jobId, deviceId: device.deviceId, deviceEpoch: 0, kind: 'post',
    target: { documentId: target.documentId, notebookId: target.notebookId,
      scope: target.single ? 'doc' : target.path === '/' || target.hpath === '/' ? 'notebook' : 'tree', rootPath: target.hpath, treePath: target.path },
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
