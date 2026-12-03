import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { PROTOCOL_VERSION, publishManifestSchema } from '@siyuan-publish/shared';
import type { Device } from './site.js';
import { SiteError } from './site.js';
import type { SourceDocument } from './siyuan-document.js';

export type PreparedShare = { jobId: string; form: FormData };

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
