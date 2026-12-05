import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createBackupKey } from '../src/backup/crypto.js';
import { createBackupService } from '../src/backup/snapshot.js';
import { createS3Target, type S3Options } from '../src/backup/targets.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';

const origin = 'https://publish.example.test';
const backupKey = 'test-backup-key-0123456789';
const bucket = 'bucket';
const prefix = 'siyuan-publish';
const assetBody = Buffer.from('S3 备份的合成附件', 'utf8');
const assetHash = createHash('sha256').update(assetBody).digest('hex');
const assetStorageKey = `assets/${assetHash.slice(0, 2)}/${assetHash.slice(2, 4)}/${assetHash}`;

type Stored = { data: Buffer };

/** 假 S3：只实现备份用到的最小接口，用来验证签名、路径和对象往返。 */
async function startFakeS3() {
  const objects = new Map<string, Stored>();
  const requests: Array<{ method: string; path: string; search: string; authorization: string; sha256: string }> = [];
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    requests.push({
      method: request.method ?? '', path: url.pathname, search: url.search,
      authorization: request.headers.authorization ?? '',
      sha256: String(request.headers['x-amz-content-sha256'] ?? ''),
    });
    const key = decodeURIComponent(url.pathname.replace(`/${bucket}/`, ''));
    if (request.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const wanted = url.searchParams.get('prefix') ?? '';
      const keys = [...objects.keys()].filter((item) => item.startsWith(wanted)).sort();
      const contents = keys.map((item) => `<Contents><Key>${item}</Key></Contents>`).join('');
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end(`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}
        <NextContinuationToken></NextContinuationToken></ListBucketResult>`);
      return;
    }
    if (request.method === 'PUT') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        objects.set(key, { data: Buffer.concat(chunks) });
        response.writeHead(200).end();
      });
      return;
    }
    if (request.method === 'DELETE') {
      objects.delete(key);
      response.writeHead(204).end();
      return;
    }
    const stored = objects.get(key);
    if (!stored) {
      response.writeHead(404).end();
      return;
    }
    if (request.method === 'HEAD') {
      response.writeHead(200, { 'content-length': String(stored.data.length) }).end();
      return;
    }
    if (request.method === 'GET') {
      response.writeHead(200, { 'content-length': String(stored.data.length) });
      response.end(stored.data);
      return;
    }
    response.writeHead(405).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    objects, requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let session: string;
let fake: Awaited<ReturnType<typeof startFakeS3>>;
let s3: S3Options;

function asAuthor(url: string, method = 'GET', payload?: unknown) {
  return app.inject({ method: method as 'GET', url, headers: {
    cookie: ['__Host-siyuan-session', session].join('='),
    ...(method === 'GET' ? {} : { origin, 'content-type': 'application/json' }),
  }, ...(payload === undefined ? {} : { payload }) });
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-backup-s3-'));
  db = await openDatabase(dataDir);
  fake = await startFakeS3();
  s3 = { endpoint: fake.endpoint, bucket, accessKeyId: 'fixture-key', secretAccessKey: 'fixture-secret',
    region: 'us-east-1', prefix };
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent', siteUrl: origin,
    githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
    backupKey, backupRetention: 2,
    s3Endpoint: s3.endpoint, s3Bucket: bucket, s3AccessKeyId: s3.accessKeyId,
    s3SecretAccessKey: s3.secretAccessKey, s3Region: s3.region, s3Prefix: prefix, s3ForcePathStyle: true,
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'fixture-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  db.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '1001', 'author', ?)")
    .run(Date.now());
  session = randomToken();
  db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), hashToken(session), Date.now(), Date.now() + 60_000, Date.now());
  const now = Date.now();
  const documentId = '20261203120000-s30001';
  const publicationId = randomUUID();
  const revisionId = randomUUID();
  db.prepare('INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(documentId, '20261203120000-note002', 'S3', '/S3', now, now);
  db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, 'post', ?, ?, ?, ?)`).run(publicationId, documentId, revisionId, now, now);
  db.prepare('INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(revisionId, publicationId, 1, 'S3', '<p>S3</p>', 'b'.repeat(64), now, 'active');
  db.prepare('INSERT INTO assets (hash, size, mime, storage_key, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(assetHash, assetBody.length, 'text/plain', assetStorageKey, now);
  db.prepare('INSERT INTO revision_assets (revision_id, asset_hash, logical_path) VALUES (?, ?, ?)')
    .run(revisionId, assetHash, 'files/s3.txt');
  const path = join(dataDir, assetStorageKey);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, assetBody);
});

afterEach(async () => {
  await app.close();
  db.close();
  await fake.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('通过 S3 目标创建签名备份并记录清单', async () => {
  const response = await asAuthor('/api/backups', 'POST', { target: 's3' });
  expect(response.statusCode).toBe(201);
  const snapshot = response.json().data;
  expect(snapshot).toMatchObject({ state: 'complete', target: 's3', encrypted: 1 });
  expect(fake.requests.length).toBeGreaterThan(0);
  expect(fake.requests.every((request) => request.authorization.startsWith('AWS4-HMAC-SHA256'))).toBe(true);
  expect(fake.requests.every((request) => /^[0-9a-f]{64}$/.test(request.sha256))).toBe(true);
  expect([...fake.objects.keys()].every((key) => key.startsWith(`${prefix}/`))).toBe(true);
  expect(fake.objects.has(`${prefix}/snapshots/${snapshot.id}.json`)).toBe(true);

  const list = await asAuthor('/api/backups?target=s3');
  expect(list.json().data.snapshots.map((row: { id: string }) => row.id)).toEqual([snapshot.id]);
});

it('S3 备份可恢复且内容一致', async () => {
  const snapshot = (await asAuthor('/api/backups', 'POST', { target: 's3' })).json().data;
  const restoreDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-restore-s3-'));
  try {
    const service = createBackupService({ db, dataDir, key: createBackupKey(backupKey),
      retention: 2, target: createS3Target(s3) });
    const result = await service.restore(snapshot.id, restoreDir);
    expect(result.assets).toBe(1);
    expect(await readFile(join(restoreDir, assetStorageKey))).toEqual(assetBody);
    const restored = await openDatabase(restoreDir);
    try {
      expect(restored.prepare("SELECT value FROM site_settings WHERE key = 'setup_complete'").pluck().get()).toBe('true');
    } finally {
      restored.close();
    }
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }
});

it('S3 列表请求打在桶根，前缀只作为查询参数', async () => {
  const target = createS3Target(s3);
  await target.list('');
  const listRequest = fake.requests.filter((request) => request.search.includes('list-type=2')).at(-1);
  // 配了 prefix 时若把前缀拼进路径，真实 S3 会当成对象请求并返回 404。
  expect(listRequest?.path).toBe(`/${bucket}`);
});

it('S3 目标按保留份数删除过期清单和孤儿块', async () => {
  const ids: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    ids.push((await asAuthor('/api/backups', 'POST', { target: 's3' })).json().data.id);
  }
  const target = createS3Target(s3);
  await expect(target.has(`${prefix}/snapshots/${ids[0]}.json`)).resolves.toBe(false);
  const remaining = await target.list('snapshots/');
  // S3 列表按键名排序，不保证时间顺序，这里只核对集合。
  expect(new Set(remaining)).toEqual(new Set([`snapshots/${ids[2]}.json`, `snapshots/${ids[1]}.json`]));
  // 清理阶段发出过 ListObjectsV2 请求，且没有把仍在使用的块删掉。
  expect(fake.requests.some((request) => request.search.includes('list-type=2'))).toBe(true);
  for (const hash of await target.list('blocks/')) {
    expect(await target.has(hash)).toBe(true);
  }
  expect(fake.requests.some((request) => request.method === 'DELETE')).toBe(true);
});
