import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AUTO_POST_PROTOCOL_VERSION, publishManifestSchema, type DynamicScope, type PublishManifest } from '@siyuan-publish/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';

const id = '20261208120000-root001';
const box = '20261208120000-book001';
const region = { blockId: '20261208120000-block01', kind: 'av' as const, sourceId: 'av-one', viewId: 'view-one',
  rowIds: ['row-one', 'row-two'], fieldIds: ['name'], sourceIds: ['source-one'] };
let dir: string;
let db: AppDatabase;
let app: ReturnType<typeof buildApp>;
let deviceId: string;
let authorization: string;
let body = '<p>动态正文</p>';
const digest = createHash('sha256').update(body).digest('hex');

beforeEach(async () => {
  body = '<p>动态正文</p>';
  dir = await mkdtemp(join(tmpdir(), 'siyuan-dynamic-post-'));
  db = await openDatabase(dir);
  app = buildApp({ db, config: { nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir: dir,
    logLevel: 'silent', siteUrl: 'https://publish.example.test', githubClientId: 'fixture', githubClientSecret: 'synthetic-only' }, setupToken: 'synthetic-setup', logger: false });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'synthetic-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  deviceId = randomUUID();
  const token = randomToken();
  authorization = `Bearer ${token}`;
  db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at, auto_publish) VALUES (?, ?, ?, ?, 0, 1)')
    .run(deviceId, '合成设备', 'test', hashToken(token));
  db.prepare('INSERT INTO publish_state (id, epoch, auto_device_id) VALUES (1, 1, ?)').run(deviceId);
  db.prepare('INSERT INTO blog_roots (id, notebook_id, path, nav_name, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)')
    .run('root', box, `/${id}`, '合成目录');
});
afterEach(async () => { await app.close(); db.close(); await rm(dir, { recursive: true, force: true }); });

function batch(scope: DynamicScope | undefined) {
  return publishManifestSchema.parse({ protocol: 1, jobId: randomUUID(), deviceId, deviceEpoch: 1, kind: 'post',
    target: { documentId: id, notebookId: box, scope: 'tree', rootPath: '/动态文章', treePath: `/${id}` },
    baseRevisionId: null, sourceUpdatedAt: 0, documents: [{ documentId: id, title: '动态文章', hpath: '/动态文章',
      treePath: `/${id}`, siblingOrder: 0, htmlPath: `docs/${id}.html`, digest: createHash('sha256').update(body).digest('hex'), sourceUpdatedAt: 0, dynamicScope: scope }] });
}
async function upload(value: PublishManifest) {
  const boundary = 'dynamic-publish-boundary';
  return app.inject({ method: 'POST', url: '/api/publish/jobs', headers: { authorization,
    'content-type': `multipart/form-data; boundary=${boundary}` }, payload:
    `--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${JSON.stringify(value)}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="docs/${id}.html"\r\nContent-Type: text/html\r\n\r\n${body}\r\n--${boundary}--\r\n` });
}
async function finished(jobId: string) {
  for (let i = 0; i < 100; i++) {
    const result = (await app.inject({ url: `/api/publish/jobs/${jobId}`, headers: { authorization } })).json().data;
    if (result.state === 'done' || result.state === 'failed') return result;
    await delay(10);
  }
  throw new Error('合成任务未结束');
}
async function manual(scope: DynamicScope | undefined) {
  const value = batch(scope);
  expect((await upload(value)).statusCode).toBe(202);
  expect((await finished(value.jobId)).state).toBe('done');
}
async function automatic(scope: DynamicScope | undefined) {
  const value = batch(scope);
  const result = await app.inject({ method: 'POST', url: '/api/publish/preview?automatic=1', headers: { authorization },
    payload: { target: value.target, documents: value.documents } });
  expect(result.statusCode).toBe(200);
  const current = db.prepare('SELECT current_revision_id FROM publications WHERE document_id = ?').pluck().get(id) as string;
  const metadata = createHash('sha256').update(JSON.stringify([box, '/动态文章', `/${id}`, 0, null])).digest('hex');
  return { preview: result.json().data, value: publishManifestSchema.parse({ ...value, protocol: AUTO_POST_PROTOCOL_VERSION,
    documents: [{ ...value.documents[0], expectedRevisionId: current, expectedMetadataDigest: metadata }] }) };
}
const currentRevision = () => db.prepare('SELECT current_revision_id FROM publications WHERE document_id = ?').pluck().get(id);

it('实际上传允许改值和删除行，删除后恢复已确认行也可继续发布', async () => {
  await manual([region]);
  const first = currentRevision();
  body = '<p>修改后的单元格值</p>';
  const changed = await automatic([region]);
  expect((await upload(changed.value)).statusCode).toBe(202);
  expect((await finished(changed.value.jobId)).state).toBe('done');
  expect(currentRevision()).not.toBe(first);
  expect(db.prepare('SELECT html FROM revisions WHERE id = ?').pluck().get(currentRevision())).toContain('修改后的单元格值');
  const reduced = await automatic([{ ...region, rowIds: ['row-one'] }]);
  expect(reduced.preview.blocked).toEqual([]);
  expect((await upload(reduced.value)).statusCode).toBe(202);
  expect((await finished(reduced.value.jobId)).state).toBe('done');
  expect(currentRevision()).not.toBe(first);
  const restored = await automatic([region]);
  expect((await upload(restored.value)).statusCode).toBe(202);
  expect((await finished(restored.value.jobId)).state).toBe('done');
});

it.each([
  { rowIds: ['row-one', 'row-two', 'new-row'] }, { fieldIds: ['name', 'new-field'] },
  { sourceIds: ['source-one', 'new-source'] },
])('范围扩大预览和上传都阻止，整篇版本及索引不变：%j', async (change) => {
  await manual([region]);
  const first = currentRevision();
  const candidate = await automatic([{ ...region, ...change }]);
  expect(candidate.preview.blocked).toEqual([{ documentId: id, code: 'DYNAMIC_SCOPE_EXPANDED' }]);
  expect(candidate.preview.baselines).toEqual([]);
  const response = await upload(candidate.value);
  expect(response.statusCode).toBe(409);
  expect(response.json().code).toBe('DYNAMIC_SCOPE_EXPANDED');
  expect(currentRevision()).toBe(first);
});

it('旧文章没有范围时不接受动态自动发布，手动确认后允许', async () => {
  await manual(undefined);
  const candidate = await automatic([region]);
  expect((await upload(candidate.value)).json().code).toBe('DYNAMIC_SCOPE_EXPANDED');
  await manual([region]);
  expect((await upload((await automatic([region])).value)).statusCode).toBe(202);
});

it('协议三普通文章仍按后台规则更新，但不能覆盖已确认的动态范围', async () => {
  await manual(undefined);
  body = '<p>旧插件的普通文章更新</p>';
  const candidate = await automatic([]);
  const { dynamicScope: _scope, ...legacyDocument } = candidate.value.documents[0]!;
  const legacy = publishManifestSchema.parse({ ...candidate.value, protocol: 3, documents: [legacyDocument] });
  expect((await upload(legacy)).statusCode).toBe(202);
  expect((await finished(legacy.jobId)).state).toBe('done');
  await manual([region]);
  const current = await automatic([]);
  const { dynamicScope: _currentScope, ...nextLegacy } = current.value.documents[0]!;
  expect((await upload(publishManifestSchema.parse({ ...current.value, protocol: 3, documents: [nextLegacy] }))).json().code)
    .toBe('DYNAMIC_SCOPE_EXPANDED');
});

it('绕过受理直接排队仍由提交事务阻止新增来源', async () => {
  await manual([region]);
  const first = currentRevision();
  const { value } = await automatic([{ ...region, sourceIds: ['new-source'] }]);
  const folder = join(dir, 'uploads', value.jobId);
  await mkdir(join(folder, 'docs'), { recursive: true });
  await writeFile(join(folder, 'manifest.json'), JSON.stringify(value));
  await writeFile(join(folder, `docs/${id}.html`), body);
  const { jobId: _jobId, ...contents } = value;
  const jobDigest = createHash('sha256').update(JSON.stringify(contents)).digest('hex');
  db.prepare(`INSERT INTO publish_jobs (id, device_id, device_epoch, source_updated_at, digest, payload_path, state, created_at, updated_at)
    VALUES (?, ?, 1, 0, ?, ?, 'queued', 0, 0)`).run(value.jobId, deviceId, jobDigest, `uploads/${value.jobId}`);
  // 新的受理请求唤起队列，先执行上面绕过受理的合成任务。
  await manual([region]);
  expect(await finished(value.jobId)).toMatchObject({ state: 'failed', errorCode: 'DYNAMIC_SCOPE_EXPANDED' });
  expect(currentRevision()).toBe(first);
});
