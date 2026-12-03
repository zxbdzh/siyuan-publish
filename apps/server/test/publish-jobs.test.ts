import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';

const api = '/api/publish/jobs';
const html = Buffer.from('<p>合成文档</p>');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ioAAAAASUVORK5CYII=', 'base64');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const documentId = '20261203120000-g2p4zkn';
let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let authorDevice: ReturnType<typeof addDevice>;

function addDevice() {
  const id = randomUUID();
  const token = randomToken();
  db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, '合成设备', 'test', hashToken(token), Date.now());
  return { id, authorization: `Bearer ${token}` };
}

function fixture() {
  return {
    protocol: 1, jobId: randomUUID(), deviceId: authorDevice.id, deviceEpoch: 0, kind: 'share',
    target: { documentId, notebookId: documentId, scope: 'doc', rootPath: '/' },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    documents: [{ documentId, title: '合成文档', hpath: '/合成文档', htmlPath: 'docs/source.html',
      digest: digest(html), assets: [{ path: 'assets/pixel.png', size: png.length, hash: digest(png), mime: 'image/png' }],
      sourceUpdatedAt: 1000 }],
  };
}

const files = [
  { path: 'docs/source.html', type: 'text/html', bytes: html },
  { path: 'assets/pixel.png', type: 'image/png', bytes: png },
];

function upload(manifest: unknown, parts: readonly (typeof files)[number][] = files, options: { key?: string; authorization?: string; incomplete?: boolean } = {}) {
  const boundary = `publish-test-${randomUUID()}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${JSON.stringify(manifest)}\r\n`),
    ...parts.flatMap(({ path, type, bytes }) => [
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path}"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes, Buffer.from('\r\n'),
    ]),
    ...(options.incomplete ? [] : [Buffer.from(`--${boundary}--\r\n`)]),
  ]);
  return app.inject({ method: 'POST', url: api, headers: {
    'content-type': `multipart/form-data; boundary=${boundary}`,
    authorization: options.authorization ?? authorDevice.authorization,
    ...(options.key === undefined ? {} : { 'idempotency-key': options.key }),
  }, payload });
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-intake-'));
  db = await openDatabase(dataDir);
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
    siteUrl: 'https://publish.example.test', githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'fixture-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  authorDevice = addDevice();
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('完整的单篇分享上传获受理，设备可查询排队状态', async () => {
  const manifest = fixture();
  const response = await upload(manifest);
  expect(response.statusCode).toBe(202);
  expect(response.json()).toMatchObject({ code: 0, data: { jobId: manifest.jobId, state: 'queued' } });
  const status = await app.inject({ url: `${api}/${manifest.jobId}`, headers: { authorization: authorDevice.authorization } });
  expect(status.json()).toMatchObject({ code: 0, data: { jobId: manifest.jobId, state: 'queued' } });
  expect(await readFile(join(dataDir, 'uploads', manifest.jobId, 'docs', 'source.html'))).toEqual(html);
  expect(await readdir(join(dataDir, 'uploads'))).toEqual([manifest.jobId]);
});

it('从真实 HTTP 连接接收标准 FormData 和中文文件路径', async () => {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const manifest = fixture();
  const asset = manifest.documents[0]!.assets[0]!;
  asset.path = 'assets/合成图片.png';
  const form = new FormData();
  form.set('manifest', JSON.stringify(manifest));
  form.append('file', new Blob([Uint8Array.from(html)], { type: 'text/html' }), manifest.documents[0]!.htmlPath);
  form.append('file', new Blob([Uint8Array.from(png)], { type: asset.mime }), asset.path);

  const headers = { authorization: authorDevice.authorization, 'idempotency-key': 'real-http' };
  const response = await fetch(origin + api, { method: 'POST', headers, body: form });
  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({ code: 0, data: { jobId: manifest.jobId, state: 'queued' } });
  const status = await fetch(`${origin}${api}/${manifest.jobId}`, { headers });
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ code: 0, data: { jobId: manifest.jobId, state: 'queued' } });
  expect(await readFile(join(dataDir, 'uploads', manifest.jobId, asset.path))).toEqual(png);
});

async function pendingUploads() {
  const root = await readdir(dataDir);
  return root.includes('uploads') ? readdir(join(dataDir, 'uploads')) : [];
}

function statusFor(id: string, authorization = authorDevice.authorization) {
  return app.inject({ url: `${api}/${id}`, headers: { authorization } });
}

it('拒绝无效或撤销的设备凭据，并隔离其他设备的查询', async () => {
  const manifest = fixture();
  const invalid = await upload(manifest, files, { authorization: `Bearer ${randomToken()}` });
  expect(invalid.statusCode).toBe(401);
  expect(invalid.json().code).toBe('AUTH_REQUIRED');
  expect(await pendingUploads()).toEqual([]);
  expect((await upload(manifest)).statusCode).toBe(202);
  const other = addDevice();
  expect((await statusFor(manifest.jobId, other.authorization)).statusCode).toBe(404);
  const mismatch = await upload(fixture(), files, { authorization: other.authorization });
  expect(mismatch.statusCode).toBe(400);
  db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').run(Date.now(), authorDevice.id);
  for (const response of [await upload(fixture()), await statusFor(manifest.jobId)]) {
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('DEVICE_REVOKED');
  }
  expect(await pendingUploads()).toEqual([manifest.jobId]);
});

it.each([
  ['路径无效', (m: ReturnType<typeof fixture>) => { m.documents[0]!.htmlPath = '../not-an-upload.html'; }, files],
  ['摘要不符', (m: ReturnType<typeof fixture>) => { m.documents[0]!.digest = '0'.repeat(64); }, files],
  ['大小不符', (m: ReturnType<typeof fixture>) => { m.documents[0]!.assets[0]!.size += 1; }, files],
  ['缺少附件', (_m: ReturnType<typeof fixture>) => {}, files.slice(0, 1)],
  ['重复附件', (_m: ReturnType<typeof fixture>) => {}, [...files, files[1]!]],
  ['MIME 不符', (_m: ReturnType<typeof fixture>) => {}, [files[0]!, { ...files[1]!, type: 'text/plain' }]],
] as const)('拒绝%s并清理临时目录', async (_case, change, parts) => {
  const manifest = fixture();
  change(manifest);
  const response = await upload(manifest, parts);
  expect(response.statusCode).toBe(400);
  expect(response.json().code).toBe('INVALID_MANIFEST');
  expect((await statusFor(manifest.jobId)).statusCode).toBe(404);
  expect(await pendingUploads()).toEqual([]);
});

it('拒绝未完整结束的上传，不留下任务', async () => {
  const manifest = fixture();
  expect((await upload(manifest, files, { incomplete: true })).statusCode).toBe(400);
  expect((await statusFor(manifest.jobId)).statusCode).toBe(404);
  expect(await pendingUploads()).toEqual([]);
});

it('按实际接收的字节限制正文大小', async () => {
  const manifest = fixture();
  const oversized = Buffer.alloc(20 * 1024 * 1024 + 1);
  const response = await upload(manifest, [{ ...files[0]!, bytes: oversized }, files[1]!]);
  expect(response.statusCode).toBe(413);
  expect(response.json().code).toBe('UPLOAD_TOO_LARGE');
  expect(await pendingUploads()).toEqual([]);
});

it('同设备并发重试返回原任务，幂等键不能改用其他内容', async () => {
  const manifest = fixture();
  const retried = { ...manifest, jobId: randomUUID() };
  const options = { key: 'single-share-1' };
  const use = [await upload(manifest, files.slice(0, 1), options), ...await Promise.all([
    upload(manifest, files, options), upload(retried, files, options),
  ])];
  expect(use.map((response) => response.statusCode)).toEqual([400, 202, 202]);
  const result = use[1]!.json().data;
  expect(use[2]!.json().data).toEqual(result);
  expect(await pendingUploads()).toEqual([result.jobId]);
  const conflict = await upload({ ...fixture(), sourceUpdatedAt: 2000 }, files, options);
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json().code).toBe('PUBLISH_JOB_CONFLICT');
  expect(await pendingUploads()).toEqual([result.jobId]);
});

it('入队写入失败时清理文件，同一请求可重试', async () => {
  const manifest = fixture();
  db.exec("CREATE TRIGGER reject_job BEFORE INSERT ON publish_jobs BEGIN SELECT RAISE(ABORT, 'test'); END;");
  expect((await upload(manifest)).statusCode).toBe(500);
  expect((await statusFor(manifest.jobId)).statusCode).toBe(404);
  expect(await pendingUploads()).toEqual([]);
  db.exec('DROP TRIGGER reject_job');
  expect((await upload(manifest)).statusCode).toBe(202);
});
