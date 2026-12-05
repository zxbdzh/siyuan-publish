import { createHash, createHmac } from 'node:crypto';
import { access, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

/** 备份块存储；键是相对路径，本地和 S3 共用同一套清单。 */
export type BackupTarget = {
  readonly name: 'local' | 's3';
  put(key: string, data: Buffer): Promise<void>;
  has(key: string): Promise<boolean>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  /** 返回以 prefix 开头的相对键。 */
  list(prefix: string): Promise<string[]>;
};

function assertKey(key: string, allowEmpty = false): string {
  if ((!key && !allowEmpty) || key.startsWith('/') || key.includes('..') || key.includes('\\') || key.includes('\0')) {
    throw new Error(`备份键无效：${key}`);
  }
  return key;
}

export function createLocalTarget(root: string): BackupTarget {
  const base = resolve(root);
  const pathOf = (key: string) => {
    const path = resolve(base, assertKey(key));
    if (!path.startsWith(`${base}${sep}`)) throw new Error(`备份键越界：${key}`);
    return path;
  };
  return {
    name: 'local',
    async put(key, data) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data);
    },
    async has(key) {
      try {
        await access(pathOf(key));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    },
    get: (key) => readFile(pathOf(key)),
    delete: (key) => rm(pathOf(key), { force: true }),
    async list(prefix) {
      // 备份键固定为 blocks/<hash> 或 snapshots/<id>.json，目录只有一层。
      const folder = prefix.replace(/\/$/, '');
      try {
        const names = await readdir(pathOf(folder));
        return names.map((name) => `${folder}/${name}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    },
  };
}

export type S3Options = {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string | undefined;
  prefix?: string | undefined;
  /** 兼容自建 MinIO 等只支持路径风格的实现。 */
  forcePathStyle?: boolean | undefined;
};

const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
const amzDate = (now: Date) => now.toISOString().replace(/[:-]|\.\d{3}/g, '');

/** 最小 S3 客户端：PUT/GET/HEAD/DELETE 与 ListObjectsV2，签名用 SigV4。 */
export function createS3Target(options: S3Options): BackupTarget {
  const endpoint = new URL(options.endpoint);
  const region = options.region ?? 'us-east-1';
  const prefix = (options.prefix ?? '').replace(/^\/+|\/+$/g, '');
  const pathStyle = options.forcePathStyle ?? true;
  const fullKey = (key: string) => (prefix ? `${prefix}/${assertKey(key, key === '')}` : assertKey(key, key === ''));

  /** key 为 null 时只定位到桶根，供 ListObjectsV2 使用：前缀只能出现在查询参数里。 */
  function urlFor(key: string | null): URL {
    const url = new URL(endpoint.href);
    const full = key === null ? '' : fullKey(key);
    if (pathStyle) {
      url.pathname = `${url.pathname.replace(/\/$/, '')}/${options.bucket}${full ? `/${full}` : ''}`;
    } else {
      url.hostname = `${options.bucket}.${url.hostname}`;
      if (full) url.pathname = `${url.pathname.replace(/\/$/, '')}/${full}`;
    }
    return url;
  }

  async function signedFetch(method: string, url: URL, body?: Buffer): Promise<Response> {
    const payloadHash = sha256Hex(body ?? '');
    const now = new Date();
    const stamp = amzDate(now);
    const date = stamp.slice(0, 8);
    // 查询参数按名称排序后参与签名；S3 的 list 请求依赖这一点。
    const canonicalQuery = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join('&');
    const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${stamp}\n`;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = [method, url.pathname, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${date}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonicalRequest)].join('\n');
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${options.secretAccessKey}`, date), region), 's3'), 'aws4_request');
    const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
    return fetch(url, {
      method,
      headers: {
        authorization: `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${scope}, `
          + `SignedHeaders=${signedHeaders}, Signature=${signature}`,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': stamp,
        ...(body ? { 'content-length': String(body.length) } : {}),
      },
      ...(body ? { body: new Uint8Array(body) } : {}),
    });
  }

  async function request(method: string, key: string, body?: Buffer): Promise<Response> {
    return signedFetch(method, urlFor(key), body);
  }

  async function ensure(response: Response, action: string) {
    if (!response.ok) throw new Error(`S3 ${action} 失败：${response.status} ${await response.text()}`);
    return response;
  }

  return {
    name: 's3',
    async put(key, data) {
      await ensure(await request('PUT', key, data), 'PUT');
    },
    async has(key) {
      const response = await request('HEAD', key);
      if (response.status === 404) return false;
      await ensure(response, 'HEAD');
      return true;
    },
    async get(key) {
      return Buffer.from(await (await ensure(await request('GET', key), 'GET')).arrayBuffer());
    },
    async delete(key) {
      const response = await request('DELETE', key);
      if (response.status !== 404) await ensure(response, 'DELETE');
    },
    async list(listPrefix) {
      const keys: string[] = [];
      let token: string | undefined;
      for (;;) {
        const url = urlFor(null);
        url.searchParams.set('list-type', '2');
        url.searchParams.set('prefix', fullKey(listPrefix));
        url.searchParams.set('max-keys', '1000');
        if (token) url.searchParams.set('continuation-token', token);
        const response = await signedFetch('GET', url);
        const xml = await (await ensure(response, 'LIST')).text();
        for (const match of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
          const value = match[1]!;
          keys.push(prefix && value.startsWith(`${prefix}/`) ? value.slice(prefix.length + 1) : value);
        }
        if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) break;
        token = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1];
        if (!token) break;
      }
      return keys;
    },
  };
}
