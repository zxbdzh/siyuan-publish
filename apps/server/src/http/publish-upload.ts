import { argon2, createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Busboy } from '@fastify/busboy';
import { isSafeRelativePath, MAX_PUBLISH_FILES, MAX_PUBLISH_MANIFEST_BYTES, publishManifestSchema, SHARE_PROTOCOL_VERSION, shareAccessInputSchema, sharePasswordHashSchema, type PublishManifest, type ShareAccessInput } from '@siyuan-publish/shared';

// 批次上传仍受总大小与单文件大小限制；篇数及文件数和插件共用限制。
const MAX_FILE = 20 * 1024 * 1024;
export const MAX_UPLOAD = 256 * 1024 * 1024;

export class UploadError extends Error {
  constructor(readonly status: 400 | 413, message: string) { super(message); }
}

const invalid = (message: string) => new UploadError(400, message);
const tooLarge = () => new UploadError(413, '上传超过允许的大小或文件数量。');
const invalidBody = () => invalid('multipart 上传格式无效或未完整结束。');
const mimePattern = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

type DeclaredFile = { hash: string; mime: string; size?: number };

// 64 MiB、3 轮、单通道；参数写进摘要格式，后续调整不能把已有摘要按新参数误读。
const argon2Prefix = '$argon2id$v=19$m=65536,t=3,p=1$';
function derivePassword(password: string, nonce: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { message: password, nonce, memory: 65536, passes: 3, parallelism: 1, tagLength: 32 },
      (error, hash) => error ? reject(error) : resolve(hash));
  });
}

export async function hashSharePassword(password: string, salt = randomBytes(16).toString('hex')): Promise<string> {
  const nonce = Buffer.from(salt, 'hex');
  return `${argon2Prefix}${nonce.toString('base64').replace(/=+$/, '')}$${(await derivePassword(password, nonce)).toString('base64').replace(/=+$/, '')}`;
}

export async function matchesSharePassword(password: string, stored: string | null): Promise<boolean> {
  const parsed = sharePasswordHashSchema.safeParse(stored);
  if (!parsed.success) return false;
  if (parsed.data.startsWith(argon2Prefix)) {
    const [salt, expected] = parsed.data.slice(argon2Prefix.length).split('$');
    return timingSafeEqual(await derivePassword(password, Buffer.from(salt!, 'base64')), Buffer.from(expected!, 'base64'));
  }
  // 旧分享和已落盘的排队任务继续按原 scrypt 参数校验，不必要求用户重新设密。
  const [, salt, expected] = parsed.data.split(':');
  const hash = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password, Buffer.from(salt!, 'hex'), 32, (error, hash) => error ? reject(error) : resolve(hash));
  });
  return timingSafeEqual(hash, Buffer.from(expected!, 'hex'));
}

function collectFiles(manifest: PublishManifest) {
  const { documents: docs, target } = manifest;
  if (docs.some((doc) => !doc.htmlPath || doc.av.length) ||
      new Set(docs.map((doc) => doc.documentId)).size !== docs.length ||
      new Set(docs.map((doc) => doc.htmlPath)).size !== docs.length) {
    throw invalid('每篇文档必须唯一，并各自提供独立的 HTML 文件。');
  }
  if (manifest.kind === 'share') {
    if (!docs.some((doc) => doc.documentId === target.documentId) || (target.scope !== 'doc' && !target.treePath)) {
      throw invalid('分享必须包含当前文档，树和笔记本分享必须指定内部路径。');
    }
  } else if (target.scope === 'doc' || docs.some((doc) => doc.assets.some((asset) => asset.uploadPath))) {
    throw invalid('博客批次需要使用原有的文档范围和附件路径。');
  }
  const htmlPaths = new Set(docs.map((doc) => doc.htmlPath));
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
    const logicalPaths = new Set<string>();
    for (const asset of doc.assets) {
      const path = asset.uploadPath ?? asset.path;
      if (logicalPaths.has(asset.path) || htmlPaths.has(path)) throw invalid('清单中的文件路径冲突。');
      logicalPaths.add(asset.path);
      add(path, { hash: asset.hash, mime: asset.mime.toLowerCase(), size: asset.size });
    }
  }
  if (files.size > MAX_PUBLISH_FILES) throw tooLarge();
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

export async function receivePublishUpload(source: Readable, contentType: string, folder: string, deviceId: string, idempotencyKey?: string) {
  let parser: ReturnType<typeof Busboy>;
  try {
    parser = Busboy({ headers: { 'content-type': contentType }, preservePath: true,
      limits: { fields: 1, fieldSize: MAX_PUBLISH_MANIFEST_BYTES, files: MAX_PUBLISH_FILES, fileSize: MAX_FILE + 1 } });
  } catch {
    throw invalidBody();
  }

  let count = 0;
  const limit = new Transform({ transform(chunk: Buffer, _encoding, cb) {
    count += chunk.length;
    cb(count > MAX_UPLOAD ? tooLarge() : null, chunk);
  } });

  let manifest: PublishManifest | undefined;
  let access: ShareAccessInput | undefined;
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
      const payload = JSON.parse(value);
      // 上传方只能提交访问设置，不能把预先生成的密码摘要冒充成受理结果。
      if (!payload || typeof payload !== 'object' || Object.hasOwn(payload, 'shareAccess')) throw invalid('分享访问设置无效。');
      const parsed = publishManifestSchema.safeParse(payload);
      if (!parsed.success || parsed.data.deviceId !== deviceId) throw invalid('发布清单格式错误或设备与令牌不符。');
      manifest = parsed.data;
      manifest.jobId = manifest.jobId.toLowerCase();
      if (Object.hasOwn(payload, 'access')) {
        const input = shareAccessInputSchema.safeParse(payload.access);
        if (!input.success || manifest.protocol !== SHARE_PROTOCOL_VERSION || manifest.kind !== 'share' || manifest.baseRevisionId !== null) {
          throw invalid('分享访问设置无效。');
        }
        access = input.data;
      }
      if (manifest.protocol === SHARE_PROTOCOL_VERSION && manifest.baseRevisionId === null && !access) {
        throw invalid('缺少分享访问设置。');
      }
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
    if (access) {
      const { password, ...settings } = access;
      // 有幂等键时换任务 ID 仍是同一请求；无键时按原任务隔离盐。
      const salt = createHash('sha256').update(JSON.stringify([deviceId, idempotencyKey !== undefined ? 'key' : 'job', idempotencyKey ?? manifest.jobId]))
        .digest('hex').slice(0, 32);
      manifest.shareAccess = password === undefined ? settings : { ...settings, passwordHash: await hashSharePassword(password, salt) };
    }
    return manifest;
  } finally {
    source.unpipe(limit);
    source.off('error', aborted);
    source.off('close', onClose);
    if (!source.destroyed && !source.readableEnded) source.resume();
  }
}
