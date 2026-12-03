import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Busboy } from '@fastify/busboy';
import { isSafeRelativePath, publishManifestSchema, type PublishManifest } from '@siyuan-publish/shared';

// 博客批次一次上传整棵子树，文件和体积上限相应放宽；单文件上限保持 20 MiB。
const MAX_MANIFEST = 1024 * 1024;
const MAX_FILE = 20 * 1024 * 1024;
const MAX_FILES = 2000;
export const MAX_UPLOAD = 256 * 1024 * 1024;

export class UploadError extends Error {
  constructor(readonly status: 400 | 413, message: string) { super(message); }
}

const invalid = (message: string) => new UploadError(400, message);
const tooLarge = () => new UploadError(413, '上传超过允许的大小或文件数量。');
const invalidBody = () => invalid('multipart 上传格式无效或未完整结束。');
const mimePattern = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

type DeclaredFile = { hash: string; mime: string; size?: number };

function collectFiles(manifest: PublishManifest) {
  const docs = manifest.documents;
  if (manifest.kind === 'share') {
    const doc = docs[0];
    if (manifest.target.scope !== 'doc' || docs.length !== 1 || !doc?.htmlPath || doc.av.length ||
        doc.documentId !== manifest.target.documentId) {
      throw invalid('普通分享只接收带独立 HTML 文件的单篇文档。');
    }
  } else {
    // 博客批次逐篇提交；每篇都要有独立 HTML，且同一批不能重复发布同一文档。
    if (manifest.target.scope === 'doc' || docs.some((doc) => !doc.htmlPath || doc.av.length)) {
      throw invalid('博客批次需要每篇文档各自提供 HTML 文件。');
    }
    if (new Set(docs.map((doc) => doc.documentId)).size !== docs.length) {
      throw invalid('博客批次包含重复文档。');
    }
  }
  const files = new Map<string, DeclaredFile>();
  const names = new Set<string>();
  const directories = new Set<string>();
  function add(path: string, file: DeclaredFile) {
    // 同一批次里多篇文章可能引用同一附件；路径相同且内容一致时只需上传一份。
    const previous = files.get(path);
    if (previous) {
      if (previous.hash === file.hash && previous.mime === file.mime && previous.size === file.size) return;
      throw invalid('清单中的文件路径冲突。');
    }
    // Windows 指定驱动器、备用数据流及保留设备名不一定含斜杠；Linux 也采用同一套限制。
    if (!isSafeRelativePath(path) || path.split('/').some((name) =>
      Buffer.byteLength(name) > 255 || /[<>:"|?*\x00-\x1f]|[. ]$/u.test(name) ||
      /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/iu.test(name))) {
      throw invalid('清单包含不支持的文件路径。');
    }
    const canonical = path.normalize('NFC').toLowerCase();
    if (names.has(canonical) || directories.has(canonical) || canonical === 'manifest.json' || canonical.startsWith('manifest.json/')) {
      throw invalid('清单中的文件路径冲突。');
    }
    const segments = canonical.split('/');
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join('/');
      if (names.has(parent)) throw invalid('清单中的文件路径冲突。');
      directories.add(parent);
    }
    if (!mimePattern.test(file.mime)) throw invalid('清单中的 MIME 类型无效。');
    if (file.size !== undefined && file.size > MAX_FILE) throw tooLarge();
    names.add(canonical);
    files.set(path, file);
  }
  for (const doc of docs) {
    add(doc.htmlPath!, { hash: doc.digest, mime: 'text/html' });
    for (const asset of doc.assets) add(asset.path, { hash: asset.hash, mime: asset.mime.toLowerCase(), size: asset.size });
  }
  if (files.size > MAX_FILES) throw tooLarge();
  return files;
}

async function storeFile(file: Readable & { truncated: boolean }, destination: string, expected: DeclaredFile) {
  await mkdir(dirname(destination), { recursive: true });
  const hash = createHash('sha256');
  let size = 0;
  // 在流经时计数和计算摘要，不把附件加载到内存，也不接受解析器截断后的文件。
  await pipeline(file, new Transform({ transform(chunk: Buffer, _encoding, cb) {
    size += chunk.length;
    if (size > MAX_FILE) return cb(tooLarge());
    if (expected.size !== undefined && size > expected.size) return cb(invalid('上传文件大小与清单不符。'));
    hash.update(chunk);
    cb(null, chunk);
  } }), createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  if (file.truncated) throw tooLarge();
  if (expected.size !== undefined && size !== expected.size) throw invalid('上传文件大小与清单不符。');
  if (hash.digest('hex') !== expected.hash) throw invalid('上传文件摘要与清单不符。');
}

export async function receivePublishUpload(source: Readable, contentType: string, folder: string, deviceId: string) {
  let parser: ReturnType<typeof Busboy>;
  try {
    parser = Busboy({ headers: { 'content-type': contentType }, preservePath: true,
      limits: { fields: 1, fieldSize: MAX_MANIFEST, files: MAX_FILES, fileSize: MAX_FILE + 1 } });
  } catch {
    throw invalidBody();
  }

  let count = 0;
  const limit = new Transform({ transform(chunk: Buffer, _encoding, cb) {
    count += chunk.length;
    cb(count > MAX_UPLOAD ? tooLarge() : null, chunk);
  } });

  let manifest: PublishManifest | undefined;
  let expected: Map<string, DeclaredFile> | undefined;
  let failure: Error | undefined;
  const writes: Promise<void>[] = [];
  const activeFiles = new Set<Readable>();
  const cancel = (error: Error) => {
    // 停止解析并关闭所有写入，外层要等写入关闭后才能在 Windows 清理目录。
    failure ??= error;
    for (const file of activeFiles) file.destroy(error);
    parser.destroy(error);
  };
  const aborted = () => cancel(invalidBody());
  const onClose = () => { if (!source.readableEnded) aborted(); };

  parser.on('field', (name, value, nameTruncated, valueTruncated) => {
    if (failure) return;
    if (valueTruncated) return cancel(tooLarge());
    if (nameTruncated || name !== 'manifest' || manifest) return cancel(invalid('首项必须是唯一的 manifest 字段。'));
    try {
      const parsed = publishManifestSchema.safeParse(JSON.parse(value));
      if (!parsed.success || parsed.data.deviceId !== deviceId) throw invalid('发布清单格式错误或设备与令牌不符。');
      manifest = parsed.data;
      manifest.jobId = manifest.jobId.toLowerCase();
      expected = collectFiles(manifest);
    } catch (error) {
      cancel(error instanceof UploadError ? error : invalid('发布清单不是有效的 JSON。'));
    }
  });
  parser.on('file', (name, file, path, _encoding, mime) => {
    // 解析器在 multipart 提前断开时可能直接向文件流发出错误。
    file.on('error', () => {});
    if (failure) { file.destroy(); return; }
    const declaration = expected?.get(path);
    if (name !== 'file' || !declaration || declaration.mime !== mime.toLowerCase()) {
      file.destroy();
      return cancel(invalid('文件未在清单中声明、重复上传或 MIME 类型不符。'));
    }
    expected!.delete(path);
    activeFiles.add(file);
    writes.push(storeFile(file, join(folder, path), declaration)
      .catch((error: Error) => cancel(error))
      .finally(() => activeFiles.delete(file)));
  });
  parser.on('filesLimit', () => cancel(tooLarge()));
  parser.on('fieldsLimit', () => cancel(invalid('只允许一个 manifest 字段。')));
  source.once('error', aborted);
  source.once('close', onClose);
  try {
    // 单独连接原请求，解析失败时仍能回复 HTTP 错误而不是关闭客户端连接。
    const parsed = pipeline(limit, parser);
    if (source.destroyed && !source.readableEnded) aborted();
    else source.pipe(limit);
    await parsed.catch((error: Error) => cancel(error instanceof UploadError ? error : invalidBody()));
    await Promise.all(writes);
    if (failure) throw failure;
    if (!manifest || !expected || expected.size) throw invalid('缺少清单或清单中声明的文件。');
    return manifest;
  } finally {
    source.unpipe(limit);
    source.off('error', aborted);
    source.off('close', onClose);
    if (!source.destroyed && !source.readableEnded) source.resume();
  }
}
