import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { load } from 'cheerio';
import { SHARE_CHANGE_PROTOCOL_VERSION, type DynamicScope, type PublishManifest } from '@siyuan-publish/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';

const api = '/api/publish/jobs';
const documentId = '20261203120000-g2p4zkn';
const childId = '20261203120001-g2p4zkn';
const rootHtml = Buffer.from('<p>根文档正文</p><img src="assets/pixel.png" alt="根图">');
const childV1 = Buffer.from('<p>子文档第一版</p>');
const childV2 = Buffer.from('<p>子文档第二版</p>');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ioAAAAASUVORK5CYII=', 'base64');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const queryScope: DynamicScope = [{ blockId: '20261203120001-query01', kind: 'query', sourceId: '20261203120001-query01',
  viewId: '', rowIds: ['row-1', 'row-2'], fieldIds: [], sourceIds: ['note-1'] }];

let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let config: Config;
let authorDevice: ReturnType<typeof addDevice>;

function addDevice() {
  const id = randomUUID();
  const token = randomToken();
  db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, '合成设备', 'test', hashToken(token), Date.now());
  return { id, authorization: `Bearer ${token}` };
}

function upload(manifest: PublishManifest, parts: readonly { path: string; type: string; bytes: Buffer }[], previewEpoch?: number) {
  const boundary = `share-change-${randomUUID()}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${JSON.stringify(manifest)}\r\n`),
    ...parts.flatMap(({ path, type, bytes }) => [
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path}"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes, Buffer.from('\r\n'),
    ]),
    Buffer.from(`--${boundary}--\r\n`),
  ]);
  return app.inject({ method: 'POST', url: previewEpoch === undefined ? api : api + '?previewEpoch=' + previewEpoch, headers: {
    'content-type': `multipart/form-data; boundary=${boundary}`,
    authorization: authorDevice.authorization
  }, payload });
}

async function finished(id: string) {
  let data;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const response = await app.inject({ url: `${api}/${id}`, headers: { authorization: authorDevice.authorization } });
    expect(response.statusCode).toBe(200);
    data = response.json().data;
    if (!['queued', 'running'].includes(data.state)) return data;
    await delay(20);
  }
  throw new Error(`任务未结束：${JSON.stringify(data)}`);
}

function treeManifest(childScope: DynamicScope = []): PublishManifest {
  const treePath = `/${documentId}`;
  return {
    protocol: 1, jobId: randomUUID(), deviceId: authorDevice.id, deviceEpoch: 0, kind: 'share',
    target: { documentId, notebookId: documentId, scope: 'tree', rootPath: '/合成文档', treePath },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    documents: [
      { documentId, title: '根文档', hpath: '/合成文档', htmlPath: 'docs/source.html', treePath, siblingOrder: 0,
        digest: digest(rootHtml), assets: [{ path: 'assets/pixel.png', size: png.length, hash: digest(png), mime: 'image/png' }],
        av: [], dynamicScope: [], sourceUpdatedAt: 1000 },
      { documentId: childId, title: '子文档', hpath: '/合成文档/子文档', htmlPath: 'docs/child.html',
        treePath: `${treePath}/${childId}`, siblingOrder: 1, digest: digest(childV1), assets: [],
        av: [], dynamicScope: childScope, sourceUpdatedAt: 1000 },
    ],
  };
}

it('新建分享预览只处理指定篇，使用上线清洗规则且不生成链接或任务', async () => {
  const url = '/api/publish/review/share';
  const headers = { authorization: authorDevice.authorization };
  const { target, documents } = treeManifest();
  const html = rootHtml.toString() + '<span data-type="tag">内部标签</span><script>bad()</script>';
  const doc = { ...documents[0], digest: digest(Buffer.from(html)) };
  const payload = { doc, html, notebookId: target.notebookId, collection: true };
  const post = (body: object) => app.inject({ method: 'POST', url, headers, payload: body });
  expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
  expect((await post({ ...payload, html: '未核对的新稿' })).statusCode).toBe(400);
  expect((await post({ ...payload, access: { visibility: 'link' } })).statusCode).toBe(400);
  const response = await post(payload);
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  const preview = response.json().data;
  expect(preview.html).toContain('根文档正文');
  expect(preview.html).toContain('/assets/' + digest(png) + '/pixel.png');
  expect(preview.html).not.toMatch(/内部标签|bad\(\)|子文档|<script/);
  expect(preview.layoutCss).toContain('.reader-share-page');
  expect(preview).not.toHaveProperty('signature');
  for (const table of ['shares', 'publish_jobs', 'revisions', 'assets']) {
    expect(db.prepare('SELECT count(*) FROM ' + table).pluck().get()).toBe(0);
  }
  db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').run(Date.now(), authorDevice.id);
  expect((await post(payload)).statusCode).toBe(401);
});
function replaceChild(publicationId: string, baseRevisionId: string, body: Buffer,
  options: { confirmedScope?: boolean; dynamicScope?: DynamicScope; documentId?: string; epoch?: number } = {}): PublishManifest {
  const targetId = options.documentId ?? childId;
  return {
    protocol: SHARE_CHANGE_PROTOCOL_VERSION,
    jobId: randomUUID(), deviceId: authorDevice.id, deviceEpoch: options.epoch ?? 0, kind: 'share',
    target: { documentId: targetId, notebookId: documentId, scope: 'doc', rootPath: '/合成文档/子文档' },
    baseRevisionId, sourceUpdatedAt: 2000,
    documents: [{ documentId: targetId, title: '子文档', hpath: '/合成文档/子文档', htmlPath: 'docs/source.html',
      digest: digest(body), assets: [], av: [], dynamicScope: options.dynamicScope ?? [], sourceUpdatedAt: 2000 }],
    shareChange: { publicationId, action: 'replace',
      ...(options.confirmedScope === undefined ? {} : { confirmedScope: options.confirmedScope }) },
  };
}

it('撤销前按当前整套成员核对其余可读去向，排除已撤销和旧版成员', async () => {
  const team = treeManifest();
  expect((await upload(team, treeParts)).statusCode).toBe(202);
  const first = await finished(team.jobId);
  const single = treeManifest();
  single.target = { documentId: childId, notebookId: documentId, scope: 'doc', rootPath: '/合成文档/子文档' };
  single.documents = [{ ...replaceChild(first.publicationId, first.revisionId, childV1).documents[0]! }];
  expect((await upload(single, [{ path: 'docs/source.html', type: 'text/html', bytes: childV1 }])).statusCode).toBe(202);
  const customer = await finished(single.jobId);
  const headers = { authorization: authorDevice.authorization };
  const url = `/api/device/records/${first.publicationId}/impact`;
  const read = async (id: string) => (await app.inject({ url: `/api/device/records/${id}/impact`, headers })).json().data;
  expect((await app.inject(url)).statusCode).toBe(401);
  const impact = await read(first.publicationId);
  expect(impact).toMatchObject({ count: 2, total: 1, others: [{ publicationId: customer.publicationId, title: '子文档', kind: 'share' }] });
  expect(JSON.stringify(impact)).not.toContain('/p/');
  expect(await read(customer.publicationId)).toMatchObject({ count: 1, total: 1, others: [{ publicationId: first.publicationId }] });
  const next = treeManifest();
  next.baseRevisionId = first.revisionId;
  next.documents.pop();
  expect((await upload(next, [treeParts[0]!, treeParts[2]!])).statusCode).toBe(202);
  expect((await finished(next.jobId)).state).toBe('done');
  expect(await read(customer.publicationId)).toMatchObject({ total: 0, others: [] });
  const extra = treeManifest();
  expect((await upload(extra, treeParts)).statusCode).toBe(202);
  const link = await finished(extra.jobId);
  expect((await read(customer.publicationId)).total).toBe(1);
  await app.inject({ method: 'POST', url: `/api/device/shares/${link.publicationId}/revoke`, headers });
  expect((await read(customer.publicationId)).total).toBe(0);
});

const treeParts = [
  { path: 'docs/source.html', type: 'text/html', bytes: rootHtml },
  { path: 'docs/child.html', type: 'text/html', bytes: childV1 },
  { path: 'assets/pixel.png', type: 'image/png', bytes: png },
];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-share-change-'));
  db = await openDatabase(dataDir);
  config = {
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

it('作者恢复资料集先核对整套成员和附件，改权限后旧确认无效，恢复不重开旧讨论', async () => {
  const initial = treeManifest();
  expect((await upload(initial, treeParts)).statusCode).toBe(202);
  const first = await finished(initial.jobId);
  const token = randomToken(), now = Date.now();
  db.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '42', 'author', ?)").run(now);
  db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), hashToken(token), now, now + 60_000, now);
  const headers = { cookie: '__Host-siyuan-session=' + token, origin: config.siteUrl };
  db.prepare(`INSERT INTO comments (id, publication_id, document_id, nickname, body, status, created_at)
    VALUES (?, ?, ?, '小雨', '旧讨论', 'approved', ?)`).run(randomUUID(), first.publicationId, childId, now);
  const next = treeManifest();
  next.baseRevisionId = first.revisionId;
  next.documents.pop();
  next.documents[0]!.assets = [];
  next.documents[0]!.digest = digest(childV2);
  expect((await upload(next, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  expect((await finished(next.jobId)).state).toBe('done');
  const base = '/api/history/' + first.revisionId;
  const plan = async () => (await app.inject({ url: base + '/plan', headers })).json().data;
  const restore = (confirmation?: string) => app.inject({ method: 'POST', url: base + '/restore', headers,
    payload: { confirmation } });
  expect((await app.inject(base + '/plan')).statusCode).toBe(401);
  const review = await plan();
  expect(review.members).toEqual([expect.objectContaining({ documentId, action: 'changed' }),
    expect.objectContaining({ documentId: childId, action: 'added', discussions: 1 })]);
  expect(review.assets).toEqual([expect.objectContaining({ action: 'added', path: expect.stringContaining('pixel.png') })]);
  const preview = await app.inject({ url: '/admin/history/' + first.revisionId + '/preview?doc=' + childId, headers });
  expect(preview.body).toContain('子文档第一版');
  expect(preview.body).not.toContain('根文档正文');
  expect((await app.inject({ url: '/admin/history/' + first.revisionId + '/preview?doc=unknown', headers })).statusCode).toBe(404);
  expect((await app.inject({ url: '/admin/history/' + first.revisionId + '/preview?doc=a&doc=b', headers })).statusCode).toBe(404);
  expect((await restore()).statusCode).toBe(409);
  db.prepare("UPDATE shares SET visibility = 'public' WHERE publication_id = ?").run(first.publicationId);
  expect((await restore(review.confirmation)).statusCode).toBe(409);
  const restored = await restore((await plan()).confirmation);
  expect(restored.statusCode).toBe(200);
  expect(restored.json().data).toMatchObject({ url: first.shareUrl, readable: true });
  expect((await restore(review.confirmation)).statusCode).toBe(409);
  expect((await app.inject(new URL(first.shareUrl).pathname + '?doc=' + childId)).body).toContain('子文档第一版');
  expect(db.prepare('SELECT needs_confirmation FROM comments WHERE document_id = ?').pluck().get(childId)).toBe(1);
});
it('手机暂停后拒绝另一设备的在途更新、旧整套任务和嵌入来源，恢复不会复活暂停前的任务', async () => {
  const initial = treeManifest();
  expect((await upload(initial, treeParts)).statusCode).toBe(202);
  const first = await finished(initial.jobId);
  const phone = addDevice();
  const url = '/api/device/protection/' + childId;
  const headers = { authorization: phone.authorization };
  const change = (paused: boolean, version: number) =>
    app.inject({ url, method: 'POST', headers, payload: { paused, version } });
  expect((await app.inject(url)).statusCode).toBe(401);
  expect((await app.inject({ url, headers })).json().data).toMatchObject({ documentId: childId, paused: false, version: 0 });
  const job = replaceChild(first.publicationId, first.revisionId, childV2);
  const parts = [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }];
  // 受理后立即用手机暂停，在队列下一次切换版本前提交。
  expect((await upload(job, parts)).statusCode).toBe(202);
  const state = (await change(true, 0)).json().data;
  expect(state).toMatchObject({ paused: true, version: 1 });
  expect((await change(false, 0)).statusCode).toBe(409);
  expect(await finished(job.jobId)).toMatchObject({ state: 'failed', errorCode: 'DOCUMENT_PAUSED' });
  expect((await upload({ ...treeManifest(), baseRevisionId: first.revisionId }, treeParts)).json().code).toBe('DOCUMENT_PAUSED');
  const dependency = replaceChild(first.publicationId, first.revisionId, childV2, { documentId,
    dynamicScope: [{ ...queryScope[0]!, sourceIds: [childId] }], confirmedScope: true });
  expect((await upload(dependency, parts)).json().code).toBe('DOCUMENT_PAUSED');
  expect((await change(false, state.version)).json().data).toMatchObject({ paused: false, version: 2 });
  expect((await upload({ ...job, jobId: randomUUID() }, parts)).json().code).toBe('PROTECTION_STALE');
  expect((await app.inject({ method: 'POST', url: api + '/' + job.jobId + '/retry',
    headers: { authorization: authorDevice.authorization } })).statusCode).toBe(202);
  expect(await finished(job.jobId)).toMatchObject({ state: 'failed', errorCode: 'PROTECTION_STALE' });
  expect((await app.inject(new URL(first.shareUrl).pathname + '?doc=' + childId)).body).toContain('子文档第一版');
  const refreshed = { ...job, jobId: randomUUID(), protectionVersion: 2 };
  expect((await upload(refreshed, parts)).statusCode).toBe(202);
  expect(await finished(refreshed.jobId)).toMatchObject({ state: 'done', documentCount: 2 });
});

it('普通单篇核对不排版、不建任务，核对附件和原版本后才允许跳过上传', async () => {
  const tree = treeManifest();
  expect((await upload(tree, treeParts)).statusCode).toBe(202);
  const first = await finished(tree.jobId);
  const headers = { authorization: authorDevice.authorization };
  const check = (body: Buffer, id = childId, scope: DynamicScope = []) => {
    const manifest = { ...replaceChild(first.publicationId, first.revisionId, body,
      { documentId: id, confirmedScope: true, dynamicScope: scope }), protectionVersion: 0 };
    const doc = manifest.documents[0]!;
    if (id === documentId) Object.assign(doc, { title: '根文档', assets: tree.documents[0]!.assets });
    return { manifest, html: body.toString() };
  };
  const post = (payload: object) => app.inject({ method: 'POST', url: '/api/publish/review?check=link', headers, payload });
  const original = check(childV1);
  const same = await post(original);
  expect(same.statusCode).toBe(200);
  expect(same.headers['cache-control']).toBe('no-store');
  expect(same.json().data).toEqual({ unchanged: true, expanded: false, signature: expect.any(String), expiresAt: expect.any(Number) });
  const root = check(rootHtml, documentId);
  expect((await post(root)).json().data.unchanged).toBe(true);
  root.manifest.documents[0]!.assets[0]!.hash = 'a'.repeat(64);
  expect((await post(root)).json().data.unchanged).toBe(false);
  original.manifest.documents[0]!.title = '只改标题';
  expect((await post(original)).json().data.unchanged).toBe(false);
  expect((await post({ ...original, html: '摘要不匹配' })).statusCode).toBe(400);
  expect((await post(check(childV2, childId, queryScope))).json().data).toMatchObject({ expanded: true, html: expect.any(String) });
  expect(db.prepare('SELECT count(*) FROM publish_jobs').pluck().get()).toBe(1);
  const changed = check(childV2);
  const { signature, expiresAt, unchanged } = (await post(changed)).json().data;
  expect(unchanged).toBe(false);
  const reviewed = { ...changed.manifest, protocol: 7 as const, review: { signature, expiresAt, confirmedScope: false } };
  const parts = [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }];
  db.prepare("UPDATE shares SET visibility = 'public' WHERE publication_id = ?").run(first.publicationId);
  expect((await post(changed)).statusCode).toBe(409);
  expect((await upload(reviewed, parts)).json().code).toBe('BASE_CONFLICT');
  db.prepare("UPDATE shares SET visibility = 'link' WHERE publication_id = ?").run(first.publicationId);
  expect((await upload(reviewed, parts)).statusCode).toBe(202);
  expect(await finished(reviewed.jobId)).toMatchObject({ state: 'done', documentCount: 2 });
  expect((await post(original)).statusCode).toBe(409);
});

it('暂停和焚毁链接保留完整确认，核对后暂停会拦住旧请求', async () => {
  const tree = treeManifest();
  expect((await upload(tree, treeParts)).statusCode).toBe(202);
  const first = await finished(tree.jobId);
  const headers = { authorization: authorDevice.authorization };
  const manifest = { ...replaceChild(first.publicationId, first.revisionId, childV2, { confirmedScope: true }), protectionVersion: 0 };
  const post = () => app.inject({ method: 'POST', url: '/api/publish/review?check=link', headers,
    payload: { manifest, html: childV2.toString() } });
  db.prepare('UPDATE shares SET burn_after_read = 1 WHERE publication_id = ?').run(first.publicationId);
  expect((await post()).json().data.html).toContain('子文档第二版');
  db.prepare('UPDATE shares SET burn_after_read = 0 WHERE publication_id = ?').run(first.publicationId);
  const { signature, expiresAt } = (await post()).json().data;
  await app.inject({ method: 'POST', url: '/api/device/protection/' + childId, headers, payload: { version: 0, paused: true } });
  expect((await post()).statusCode).toBe(409);
  const reviewed = { ...manifest, protocol: 7 as const, review: { signature, expiresAt, confirmedScope: false } };
  expect((await upload(reviewed, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(409);
  manifest.protectionVersion = 1;
  expect((await post()).json().data.html).toContain('子文档第二版');
});

it('读者预览只允许指定设备确认这一处，设置、动态范围或清单变化后不覆盖旧版', async () => {
  const tree = treeManifest();
  expect((await upload(tree, treeParts)).statusCode).toBe(202);
  const first = await finished(tree.jobId);
  const headers = { authorization: authorDevice.authorization };
  const url = '/api/publish/review';
  const parts = [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }];
  await app.inject({ method: 'POST', url: '/api/device/protection/' + childId, headers, payload: { version: 0, paused: true } });
  const manifest = { ...replaceChild(first.publicationId, first.revisionId, childV2,
    { confirmedScope: true, dynamicScope: queryScope }), protectionVersion: 1 };
  const preview = () => app.inject({ method: 'POST', url, headers, payload: { manifest, html: childV2.toString() } });
  const response = await preview();
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  const { html, previousHtml, layoutCss, expanded } = response.json().data;
  expect(expanded).toBe(true);
  expect(html).toContain(childV2.toString());
  expect(previousHtml).toContain(childV1.toString());
  expect(previousHtml).toContain('class="article-wrap share-reading"');
  expect(html + previousHtml).not.toMatch(/<script|\/api\/visits|data-progress=|\?share=|根文档正文/);
  expect(layoutCss).toContain('.reader-share-page');
  const { signature, expiresAt } = response.json().data;
  const confirmed = { ...manifest, protocol: 7 as const, review: { signature, expiresAt, confirmedScope: true } };
  expect((await upload({ ...confirmed, review: { signature, expiresAt, confirmedScope: false } }, parts)).json().code).toBe('DYNAMIC_SCOPE_EXPANDED');
  expect((await upload({ ...confirmed, jobId: randomUUID() }, parts)).json().code).toBe('BASE_CONFLICT');
  db.prepare("UPDATE shares SET visibility = 'public' WHERE publication_id = ?").run(first.publicationId);
  expect((await upload(confirmed, parts)).json().code).toBe('BASE_CONFLICT');
  expect((await app.inject(new URL(first.shareUrl).pathname + '?doc=' + childId)).body).toContain('子文档第一版');
  const retry = (await preview()).json().data;
  const reviewed = { ...confirmed, review: { ...confirmed.review, signature: retry.signature, expiresAt: retry.expiresAt } };
  expect((await upload(reviewed, parts)).statusCode).toBe(202);
  expect(await finished(manifest.jobId)).toMatchObject({ state: 'done', documentCount: 2 });
  expect((await app.inject(new URL(first.shareUrl).pathname + '?doc=' + childId)).body).toContain('子文档第二版');
  expect((await app.inject({ url: '/api/device/protection/' + childId, headers })).json().data.paused).toBe(true);
});
it('核对旧图只允许原设备取本篇当前版本，改密或撤权后原签名失效', async () => {
  const tree = treeManifest();
  expect((await upload(tree, treeParts)).statusCode).toBe(202);
  const first = await finished(tree.jobId);
  const headers = { authorization: authorDevice.authorization };
  const review = async (id: string) => {
    const manifest = { ...replaceChild(first.publicationId, first.revisionId, childV2, { documentId: id }), protectionVersion: 0 };
    const response = await app.inject({ method: 'POST', url: '/api/publish/review', headers,
      payload: { manifest, html: childV2.toString() } });
    expect(response.statusCode).toBe(200);
    const { signature, expiresAt } = response.json().data;
    return { manifest, signature, expiresAt, hash: digest(png), offset: 0 };
  };
  const get = (payload: object, authorization = authorDevice.authorization) =>
    app.inject({ method: 'POST', url: '/api/publish/review/image', headers: { authorization }, payload });
  const root = await review(documentId);
  const image = await get(root);
  expect(image.statusCode).toBe(200);
  expect(image.headers['cache-control']).toBe('no-store');
  expect(image.json().data).toEqual({ mime: 'image/png', size: png.length, bytes: png.toString('base64') });
  expect((await get(await review(childId))).statusCode).toBe(404);
  expect((await get({ ...root, hash: 'a'.repeat(64) })).statusCode).toBe(404);
  expect((await get({ ...root, expiresAt: root.expiresAt + 1 })).statusCode).toBe(409);
  expect((await get(root, addDevice().authorization)).statusCode).toBe(401);
  db.prepare("UPDATE shares SET visibility = 'password', password_hash = 'changed' WHERE publication_id = ?").run(first.publicationId);
  expect((await get(root)).statusCode).toBe(409);
  const changed = await review(documentId);
  db.prepare('UPDATE devices SET revoked_at = 1 WHERE id = ?').run(authorDevice.id);
  expect((await get(changed)).statusCode).toBe(401);
});
it('去向摘要不传成员，更新一篇保留同套其他成员的上线时间，原稿确认不新增版本', async () => {
  const tree = treeManifest();
  expect((await upload(tree, treeParts)).statusCode).toBe(202);
  const first = await finished(tree.jobId);
  const get = async (id: string) => (await app.inject({ url: '/api/device/destinations/' + id,
    headers: { authorization: authorDevice.authorization } })).json().data.shares[0];
  const root = await get(documentId);
  expect(root).toMatchObject({ memberCount: 2, position: 0, publicationId: first.publicationId });
  expect(root).not.toHaveProperty('members');
  const lookup = await app.inject({ method: 'POST', url: '/api/device/task-targets',
    headers: { authorization: authorDevice.authorization },
    payload: [childId, '20261211120000-absent0'].map(documentId => ({ documentId, publicationId: first.publicationId })) });
  expect(lookup.json().data.targets).toEqual([
    { title: '子文档', publicationId: first.publicationId, notebookId: documentId, remark: '' }, null,
  ]);
  const replace = async (body: Buffer) => {
    const job = replaceChild(first.publicationId, first.revisionId, body);
    expect((await upload(job, [{ path: 'docs/source.html', type: 'text/html', bytes: body }])).statusCode).toBe(202);
    return finished(job.jobId);
  };
  expect(await replace(childV1)).toMatchObject({ unchanged: true, revisionId: first.revisionId });
  const second = await replace(childV2);
  expect(await get(documentId)).toMatchObject({ memberUpdatedAt: root.memberUpdatedAt, revisionId: second.revisionId });
  expect((await get(childId)).memberUpdatedAt).toBeGreaterThan(root.memberUpdatedAt);
});
it('资料集按当前版本查正文和修订，不混入旧稿、移出成员或同名分享', async () => {
  const tree = treeManifest();
  expect((await upload(tree, treeParts)).statusCode).toBe(202);
  const first = await finished(tree.jobId);
  const path = new URL(first.shareUrl).pathname;
  const lookup = (query: string, more = {}) => app.inject({ method: 'POST', url: path + '/contents',
    payload: { documentId, query, ...more } });
  const hit = await lookup('第一版');
  expect(hit.headers['cache-control']).toContain('no-store');
  expect(hit.json().items).toMatchObject([{ documentId: childId, snippet: '子文档第一版' }]);
  expect((await lookup('第一版', { titlesOnly: true })).json().items).toEqual([]);
  const change = replaceChild(first.publicationId, first.revisionId, childV2);
  expect((await upload(change, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  const second = await finished(change.jobId);
  expect((await lookup('第一版')).json().items).toEqual([]);
  expect((await lookup('', { since: 1 })).json().items).toMatchObject([{ documentId: childId, change: 'revised' }]);
  const page = load((await app.inject(path)).body);
  expect(page('[rel="next"]').attr('href')).toBe(path + '?doc=' + childId);
  expect(page('main').text()).not.toContain('第二版');
  db.prepare('DELETE FROM share_revision_documents WHERE revision_id = ? AND document_id = ?').run(second.revisionId, childId);
  expect((await lookup('第二版')).json().items).toEqual([]);
  expect((await lookup('', { documentId: childId })).statusCode).toBe(404);
  db.prepare('UPDATE shares SET revoked_at = 1').run();
  const revoked = await lookup('正文');
  expect(revoked.statusCode).toBe(404);
  expect(revoked.body).not.toContain('根文档');
});
it('replace 只替换目标成员，保留目录顺序、主文档正文和线上资源', async () => {
  const initial = treeManifest();
  expect((await upload(initial, treeParts)).statusCode).toBe(202);
  const first = await finished(initial.jobId);
  expect(first).toMatchObject({ state: 'done', documentCount: 2 });

  const change = replaceChild(first.publicationId, first.revisionId, childV2);
  expect((await upload(change, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  const updated = await finished(change.jobId);
  expect(updated).toMatchObject({ state: 'done', shareUrl: first.shareUrl, publicationId: first.publicationId,
    documentCount: 2 });
  expect(updated.revisionId).not.toBe(first.revisionId);

  const path = new URL(first.shareUrl).pathname;
  const rootPage = load((await app.inject(path)).body);
  expect(rootPage('article').text()).toContain('根文档正文');
  const childHref = rootPage('nav[aria-label="分享文档"] a').last().attr('href');
  expect(childHref).toBeTruthy();
  const childPage = await app.inject(childHref!);
  expect(childPage.body).toContain('子文档第二版');
  expect(childPage.body).not.toContain('子文档第一版');

  const members = db.prepare(`SELECT document_id AS documentId, position, title FROM share_revision_documents
    WHERE revision_id = ? ORDER BY position`).all(updated.revisionId);
  expect(members).toEqual([
    { documentId, position: 0, title: '根文档' },
    { documentId: childId, position: 1, title: '子文档' },
  ]);
  // 主文档引用的图片仍在线上，访问路径不变。
  const imageUrl = rootPage('article img').attr('src')!;
  expect((await app.inject(imageUrl)).rawPayload).toEqual(png);
  expect(db.prepare('SELECT COUNT(*) FROM revision_assets WHERE revision_id = ?').pluck().get(updated.revisionId)).toBe(1);
});

it('部分更新在受理时拒绝旧轮次、缺失成员和未确认的动态范围', async () => {
  const initial = treeManifest();
  expect((await upload(initial, treeParts)).statusCode).toBe(202);
  const first = await finished(initial.jobId);

  const stale = replaceChild(first.publicationId, first.revisionId, childV2, { epoch: 1 });
  expect((await upload(stale, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(409);
  expect((await upload(stale, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).json().code).toBe('EPOCH_STALE');

  const missing = replaceChild(first.publicationId, first.revisionId, childV2,
    { documentId: '20261203120009-g2p4zkn' });
  expect((await upload(missing, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(404);
  expect((await upload({ ...missing, jobId: randomUUID() },
    [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).json().code).toBe('NOT_FOUND');

  const plain = replaceChild(first.publicationId, first.revisionId, childV2);
  expect((await upload(plain, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  const current = await finished(plain.jobId);
  expect(current.state).toBe('done');

  const expanded = replaceChild(first.publicationId, current.revisionId, childV2, { dynamicScope: queryScope });
  const rejected = await upload(expanded, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }]);
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().code).toBe('DYNAMIC_SCOPE_EXPANDED');
  // 首次触发展示快照后，作者确认仍以同一内容补录范围，不新建版本。
  const confirmed = { ...expanded, jobId: randomUUID(), shareChange: { ...expanded.shareChange!, confirmedScope: true } };
  expect((await upload(confirmed, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  const result = await finished(confirmed.jobId);
  expect(result).toMatchObject({ state: 'done', revisionId: current.revisionId });
  expect(JSON.parse(db.prepare(`SELECT scope_json FROM share_revision_dynamic_scopes
    WHERE revision_id = ? AND document_id = ?`).pluck().get(current.revisionId, childId) as string)).toEqual(queryScope);
});

it('已焚毁的旧整链更新不再覆盖线上版本', async () => {
  const single: PublishManifest = {
    protocol: 1, jobId: randomUUID(), deviceId: authorDevice.id, deviceEpoch: 0, kind: 'share',
    target: { documentId, notebookId: documentId, scope: 'doc', rootPath: '/合成文档' },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    documents: [{ documentId, title: '根文档', hpath: '/合成文档', htmlPath: 'docs/source.html',
      digest: digest(rootHtml), assets: [], av: [], sourceUpdatedAt: 1000 }],
  };
  expect((await upload(single, [{ path: 'docs/source.html', type: 'text/html', bytes: rootHtml }])).statusCode).toBe(202);
  const original = await finished(single.jobId);
  db.prepare('UPDATE shares SET burned_at = ? WHERE publication_id = ?').run(Date.now(), original.publicationId);

  const next = { ...single, jobId: randomUUID(), baseRevisionId: original.revisionId,
    documents: [{ ...single.documents[0]!, digest: digest(childV2) }] };
  expect((await upload(next, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  expect(await finished(next.jobId)).toMatchObject({ state: 'failed', errorCode: 'NOT_FOUND' });
  expect(db.prepare('SELECT current_revision_id FROM publications WHERE id = ?').pluck().get(original.publicationId))
    .toBe(original.revisionId);
});

it('append 把原单篇链接扩成目录，并保留原主文档与地址', async () => {
  const appendedId = '20261203120002-g2p4zkn';
  const appendedHtml = Buffer.from('<p>跟随新建的文档</p>');
  const single: PublishManifest = {
    protocol: 1, jobId: randomUUID(), deviceId: authorDevice.id, deviceEpoch: 0, kind: 'share',
    target: { documentId, notebookId: documentId, scope: 'doc', rootPath: '/合成文档' },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    documents: [{ documentId, title: '根文档', hpath: '/合成文档', htmlPath: 'docs/source.html',
      digest: digest(rootHtml), assets: [], av: [], sourceUpdatedAt: 1000 }],
  };
  expect((await upload(single, [{ path: 'docs/source.html', type: 'text/html', bytes: rootHtml }])).statusCode).toBe(202);
  const original = await finished(single.jobId);

  // 合成一条已开启的跟随策略；新文档在开启后创建，才允许自动纳入。
  const enabledAt = Date.now() - 1_000;
  db.prepare(`INSERT INTO share_workflows (publication_id, enabled, scope, root_path, enabled_at, version,
      excluded_ids_json, baseline_ids_json, updated_at) VALUES (?, 1, 'tree', ?, ?, 3, '[]', '[]', ?)`)
    .run(original.publicationId, `/${documentId}`, enabledAt, enabledAt);
  const append: PublishManifest = {
    protocol: SHARE_CHANGE_PROTOCOL_VERSION, jobId: randomUUID(), deviceId: authorDevice.id,
    deviceEpoch: 0, kind: 'share',
    target: { documentId: appendedId, notebookId: documentId, scope: 'doc', rootPath: '/合成文档/跟随新建' },
    baseRevisionId: original.revisionId, sourceUpdatedAt: 2000,
    documents: [{ documentId: appendedId, title: '跟随新建', hpath: '/合成文档/跟随新建',
      htmlPath: 'docs/source.html', digest: digest(appendedHtml), assets: [], av: [], dynamicScope: [],
      sourceUpdatedAt: 2000 }],
    shareChange: { publicationId: original.publicationId, action: 'append',
      creation: { at: Date.now(), treePath: `/${documentId}/${appendedId}`, order: 1 }, policyVersion: 3 },
  };
  expect((await upload(append, [{ path: 'docs/source.html', type: 'text/html', bytes: appendedHtml }])).statusCode).toBe(202);
  const expanded = await finished(append.jobId);
  expect(expanded).toMatchObject({ state: 'done', shareUrl: original.shareUrl,
    publicationId: original.publicationId, documentCount: 2 });

  const listed = await app.inject({ url: `/api/device/shares/${documentId}`,
    headers: { authorization: authorDevice['authorization'] } });
  expect(listed.json().data.shares.find((share: { publicationId: string }) =>
    share.publicationId === original.publicationId)).toMatchObject({ hasDirectory: true, membersComplete: true,
    members: [{ documentId, title: '根文档', treePath: `/${documentId}`, position: 0 },
      { documentId: appendedId, title: '跟随新建', treePath: `/${documentId}/${appendedId}`, position: 1 }] });
  const path = new URL(original.shareUrl).pathname;
  const rootPage = load((await app.inject(path)).body);
  expect(rootPage('nav[aria-label="分享文档"] a').map((_, link) => rootPage(link).text()).get())
    .toEqual(['根文档', '跟随新建']);
  expect(rootPage('article').text()).toContain('根文档正文');
  expect((await app.inject(rootPage('nav[aria-label="分享文档"] a').last().attr('href')!)).body)
    .toContain('跟随新建的文档');
});

it('入队时记录可确认的分享归属与单篇文档，失败回读不依赖上传清单', async () => {
  const initial = treeManifest();
  expect((await upload(initial, treeParts)).statusCode).toBe(202);
  const first = await finished(initial.jobId);

  const change = replaceChild(first.publicationId, first.revisionId, childV2);
  expect((await upload(change, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  expect(db.prepare('SELECT publication_id AS publicationId, document_id AS documentId FROM publish_jobs WHERE id = ?')
    .get(change.jobId)).toEqual({ publicationId: first.publicationId, documentId: childId });
  expect(await finished(change.jobId)).toMatchObject({ state: 'done', publicationId: first.publicationId });
});

it('未来创建时间不能作为追加证据', async () => {
  const single: PublishManifest = {
    protocol: 1, jobId: randomUUID(), deviceId: authorDevice.id, deviceEpoch: 0, kind: 'share',
    target: { documentId, notebookId: documentId, scope: 'doc', rootPath: '/合成文档' },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    documents: [{ documentId, title: '根文档', hpath: '/合成文档', htmlPath: 'docs/source.html',
      digest: digest(rootHtml), assets: [], av: [], sourceUpdatedAt: 1000 }],
  };
  expect((await upload(single, [{ path: 'docs/source.html', type: 'text/html', bytes: rootHtml }])).statusCode).toBe(202);
  const original = await finished(single.jobId);

  const appendedId = '20261203120003-g2p4zkn';
  const append: PublishManifest = {
    protocol: SHARE_CHANGE_PROTOCOL_VERSION, jobId: randomUUID(), deviceId: authorDevice.id,
    deviceEpoch: 0, kind: 'share',
    target: { documentId: appendedId, notebookId: documentId, scope: 'doc', rootPath: '/合成文档/新文档' },
    baseRevisionId: original.revisionId, sourceUpdatedAt: 2000,
    documents: [{ documentId: appendedId, title: '新文档', hpath: '/合成文档/新文档',
      htmlPath: 'docs/source.html', digest: digest(childV2), assets: [], av: [], dynamicScope: [],
      sourceUpdatedAt: 2000 }],
    shareChange: { publicationId: original.publicationId, action: 'append',
      creation: { at: Date.now() + 60_000, treePath: `/${documentId}/${appendedId}` }, policyVersion: 0 },
  };
  const rejected = await upload(append, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }]);
  expect(rejected.statusCode).toBe(400);
  expect(rejected.json().code).toBe('INVALID_MANIFEST');
});

it('资料集从 4 篇增加到 6 篇，缺图、空间不足和更换设备时原链接仍保留四篇', async () => {
  const group = treeManifest();
  const parts = [...treeParts];
  function expand(size: number) {
    while (group.documents.length < size) {
      const n = group.documents.length + 1;
      const id = '2026120312000' + n + '-g2p4zkn';
      const path = 'docs/' + n + '.html';
      group.documents.push({ ...group.documents[1]!, documentId: id, title: '第' + n + '篇',
        htmlPath: path, treePath: `/${documentId}/${id}`, siblingOrder: n - 1 });
      parts.push({ path, type: 'text/html', bytes: childV1 });
    }
  }
  expand(4);
  expect((await upload(group, parts, 0)).statusCode).toBe(202);
  const first = await finished(group.jobId);
  const path = new URL(first.shareUrl).pathname;
  const check = async (size: number) => {
    const page = load((await app.inject(path)).body);
    expect(page('nav[aria-label="分享文档"] a').map((_, a) => page(a).text()).get())
      .toEqual(group.documents.slice(0, size).map(d => d.title));
    expect((await app.inject(page('article img').attr('src')!)).rawPayload).toEqual(png);
    expect((await app.inject(path + '?doc=' + group.documents[5]!.documentId)).statusCode).toBe(size === 6 ? 200 : 404);
  };
  expand(6);
  group.jobId = randomUUID();
  group.baseRevisionId = first.revisionId;
  expect((await upload(group, parts.filter(p => p.type !== 'image/png'), 0)).json().code).toBe('INVALID_MANIFEST');
  await check(4);
  await app.close();
  app = buildApp({ config: { ...config, minFreeSpace: Number.MAX_SAFE_INTEGER }, db, setupToken: 'fixture-setup', logger: false });
  expect((await upload(group, parts, 0)).json().code).toBe('SPACE_INSUFFICIENT');
  await check(4);
  await app.close();
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  db.prepare('INSERT INTO publish_state (id, epoch, auto_device_id) VALUES (1, 1, ?)').run(addDevice().id);
  expect((await upload(group, parts, 0)).json().code).toBe('EPOCH_STALE');
  await check(4);
  expect((await upload(group, parts, 1)).statusCode).toBe(202);
  expect(await finished(group.jobId)).toMatchObject({ state: 'done', documentCount: 6, shareUrl: first.shareUrl });
  await check(6);
});

it('其他设备在核对后排除分支，提交旧清单不会加入该分支的新文档', async () => {
  const initial = treeManifest();
  expect((await upload(initial, treeParts)).statusCode).toBe(202);
  const first = await finished(initial.jobId);
  const addedId = '20261203120005-leaf001';
  const next = treeManifest();
  next.baseRevisionId = first.revisionId;
  next.documents.push({ ...next.documents[1]!, documentId: addedId, title: '新增子文档',
    htmlPath: 'docs/new.html', treePath: `/${documentId}/${childId}/${addedId}`, siblingOrder: 2 });
  const patch = await app.inject({ method: 'PATCH', url: `/api/device/share-workflows/${first.publicationId}`,
    headers: { authorization: authorDevice.authorization }, payload: { baseRevisionId: first.revisionId, version: 0,
      enabled: true, scope: 'tree', rootPath: `/${documentId}`, baselineIds: [documentId, childId, addedId], excludedIds: [childId] } });
  expect(patch.statusCode).toBe(200);
  expect((await upload(next, [...treeParts, { path: 'docs/new.html', type: 'text/html', bytes: childV1 }])).statusCode).toBe(202);
  expect(await finished(next.jobId)).toMatchObject({ state: 'failed', errorCode: 'EXCLUDED' });
  expect(db.prepare('SELECT current_revision_id FROM publications WHERE id = ?').pluck().get(first.publicationId)).toBe(first.revisionId);
});

it('confirmedScope 也不能放过 AV 行列与声明范围不一致', async () => {
  const initial = treeManifest();
  expect((await upload(initial, treeParts)).statusCode).toBe(202);
  const first = await finished(initial.jobId);

  const blockId = '20261203120001-avblock';
  const avId = '20261203120002-av00001';
  const viewId = '20261203120003-view001';
  const av = [{ blockId, avId, viewId, viewType: 'table',
    columns: [{ id: 'c1', name: '列', type: 'text' }],
    rows: [{ id: 'r1', cells: [{ text: 'A' }] }, { id: 'r2', cells: [{ text: 'B' }] }] }];
  const region: DynamicScope = [{ blockId, kind: 'av', sourceId: avId, viewId,
    rowIds: ['r1'], fieldIds: ['c1'], sourceIds: [] }];
  const change = replaceChild(first.publicationId, first.revisionId, childV2,
    { confirmedScope: true, dynamicScope: region });
  change.documents[0] = { ...change.documents[0]!, av };
  const rejected = await upload(change, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }]);
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().code).toBe('DYNAMIC_SCOPE_EXPANDED');
});

it('再次人工确认仅记住本次展示的行和字段', async () => {
  const initial = treeManifest([{ ...queryScope[0]!, fieldIds: ['旧字段'] }]);
  expect((await upload(initial, treeParts)).statusCode).toBe(202);
  const first = await finished(initial.jobId);
  const shown = [{ ...queryScope[0]!, rowIds: ['row-3'], fieldIds: ['新字段'] }];
  const change = replaceChild(first.publicationId, first.revisionId, childV2, { dynamicScope: shown, confirmedScope: true });
  const part = [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }];
  expect((await upload(change, part)).statusCode).toBe(202);
  const latest = await finished(change.jobId);
  const later = replaceChild(first.publicationId, latest.revisionId, childV2, { dynamicScope: [{ ...shown[0]!, fieldIds: ['旧字段'] }] });
  const result = await upload(later, part);
  expect(result.statusCode).toBe(409);
  expect(result.json().code).toBe('DYNAMIC_SCOPE_EXPANDED');
});

it('普通 replace 保留历史已确认范围，重复提交也不缩小', async () => {
  const initial = treeManifest(queryScope);
  expect((await upload(initial, treeParts)).statusCode).toBe(202);
  const first = await finished(initial.jobId);

  const plain = replaceChild(first.publicationId, first.revisionId, childV2);
  expect((await upload(plain, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  const updated = await finished(plain.jobId);
  const scopeOf = (revisionId: string) => JSON.parse(db.prepare(`SELECT scope_json
    FROM share_revision_dynamic_scopes WHERE revision_id = ? AND document_id = ?`)
    .pluck().get(revisionId, childId) as string);
  expect(scopeOf(updated.revisionId)).toEqual(queryScope);

  // 同一内容再次提交走 no-op，确认范围仍不能退回到本次空清单。
  const repeat = replaceChild(first.publicationId, updated.revisionId, childV2);
  expect((await upload(repeat, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  expect(await finished(repeat.jobId)).toMatchObject({ state: 'done', revisionId: updated.revisionId });
  expect(scopeOf(updated.revisionId)).toEqual(queryScope);
});

it('单篇升级目录时旧根附件补根 ID，替换根后不再泄露旧附件', async () => {
  const single: PublishManifest = {
    protocol: 1, jobId: randomUUID(), deviceId: authorDevice.id, deviceEpoch: 0, kind: 'share',
    target: { documentId, notebookId: documentId, scope: 'doc', rootPath: '/合成文档' },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    documents: [{ documentId, title: '根文档', hpath: '/合成文档', htmlPath: 'docs/source.html',
      digest: digest(rootHtml), assets: [{ path: 'assets/pixel.png', size: png.length, hash: digest(png), mime: 'image/png' }],
      av: [], dynamicScope: [], sourceUpdatedAt: 1000 }],
  };
  expect((await upload(single, [
    { path: 'docs/source.html', type: 'text/html', bytes: rootHtml },
    { path: 'assets/pixel.png', type: 'image/png', bytes: png },
  ])).statusCode).toBe(202);
  const original = await finished(single.jobId);
  db.prepare(`INSERT INTO share_workflows (publication_id, enabled, scope, root_path, enabled_at, version,
      excluded_ids_json, baseline_ids_json, remark, updated_at) VALUES (?, 1, 'tree', ?, ?, 1, '[]', ?, '', ?)`)
    .run(original.publicationId, `/${documentId}`, Date.now() - 1_000, JSON.stringify([documentId]), Date.now() - 1_000);

  const appendedId = '20261203120004-g2p4zkn';
  const append: PublishManifest = {
    protocol: SHARE_CHANGE_PROTOCOL_VERSION, jobId: randomUUID(), deviceId: authorDevice.id,
    deviceEpoch: 0, kind: 'share',
    target: { documentId: appendedId, notebookId: documentId, scope: 'doc', rootPath: '/合成文档/新文档' },
    baseRevisionId: original.revisionId, sourceUpdatedAt: 2000,
    documents: [{ documentId: appendedId, title: '新文档', hpath: '/合成文档/新文档',
      htmlPath: 'docs/source.html', digest: digest(childV2), assets: [], av: [], dynamicScope: [],
      sourceUpdatedAt: 2000 }],
    shareChange: { publicationId: original.publicationId, action: 'append',
      creation: { at: Date.now(), treePath: `/${documentId}/${appendedId}`, order: 1 }, policyVersion: 1 },
  };
  expect((await upload(append, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  const expanded = await finished(append.jobId);
  expect(expanded).toMatchObject({ state: 'done', documentCount: 2 });
  const paths = db.prepare('SELECT logical_path AS path FROM revision_assets WHERE revision_id = ? ORDER BY path')
    .pluck().all(expanded.revisionId);
  expect(paths).toEqual([`${documentId}/assets/pixel.png`]);

  // 替换根文档后，旧根附件必须随旧引用一起消失，不能在目录版本里继续被授权。
  const replaceRoot: PublishManifest = {
    protocol: SHARE_CHANGE_PROTOCOL_VERSION, jobId: randomUUID(), deviceId: authorDevice.id,
    deviceEpoch: 0, kind: 'share',
    target: { documentId, notebookId: documentId, scope: 'doc', rootPath: '/合成文档' },
    baseRevisionId: expanded.revisionId, sourceUpdatedAt: 3000,
    documents: [{ documentId, title: '根文档', hpath: '/合成文档', htmlPath: 'docs/source.html',
      digest: digest(childV2), assets: [], av: [], dynamicScope: [], sourceUpdatedAt: 3000 }],
    shareChange: { publicationId: original.publicationId, action: 'replace' },
  };
  expect((await upload(replaceRoot, [{ path: 'docs/source.html', type: 'text/html', bytes: childV2 }])).statusCode).toBe(202);
  const replaced = await finished(replaceRoot.jobId);
  expect(replaced).toMatchObject({ state: 'done', documentCount: 2 });
  expect(db.prepare('SELECT COUNT(*) FROM revision_assets WHERE revision_id = ? AND asset_hash = ?')
    .pluck().get(replaced.revisionId, digest(png))).toBe(0);
});
