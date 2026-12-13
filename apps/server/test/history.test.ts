import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';

const origin = 'https://publish.example.test';
const notebookId = '20261204120000-book001';
const docA = '20261204120000-doca001';
const docB = '20261204120000-docb001';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const pngOld = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ioAAAAASUVORK5CYII=', 'base64');
const pngNew = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let cookie: string;
let device: ReturnType<typeof addDevice>;

function addDevice() {
  const id = randomUUID();
  const token = randomToken();
  db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, '合成设备', 'test', hashToken(token), Date.now());
  return { id, authorization: `Bearer ${token}` };
}

type Doc = { id: string; treePath?: string; siblingOrder?: number; title: string; tags?: string[]; titleImage?: string; hpath: string; body: Buffer; assets: Array<{ path: string; bytes: Buffer; mime: string }> };

function doc(id: string, title: string, text: string, assets: Doc['assets'] = []): Doc {
  const image = assets[0] ? `<img src="${assets[0].path}" alt="配图">` : '';
  return { id, title, hpath: `/技术笔记/${title}`, body: Buffer.from(`<p>${text}</p>${image}`), assets };
}

function manifest(docs: readonly Doc[], jobId = randomUUID()) {
  return {
    protocol: 1, jobId, deviceId: device.id, deviceEpoch: 0, kind: 'post',
    target: { documentId: docA, notebookId, scope: 'tree', rootPath: '/技术笔记', treePath: docs[0]?.treePath },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    documents: docs.map((entry) => ({
      documentId: entry.id, title: entry.title, hpath: entry.hpath, htmlPath: `docs/${entry.id}.html`,
      digest: digest(entry.body), sourceUpdatedAt: 1000,
      tags: entry.tags, titleImage: entry.titleImage,
      treePath: entry.treePath, siblingOrder: entry.siblingOrder,
      assets: entry.assets.map((asset) => ({ path: asset.path, size: asset.bytes.length,
        hash: digest(asset.bytes), mime: asset.mime })),
    })),
  };
}

function upload(manifestValue: ReturnType<typeof manifest>, docs: readonly Doc[]) {
  const boundary = `history-test-${randomUUID()}`;
  const parts = docs.flatMap((entry) => [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="docs/${entry.id}.html"\r\nContent-Type: text/html\r\n\r\n`),
    entry.body, Buffer.from('\r\n'),
    ...entry.assets.map((asset) => Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${asset.path}"\r\nContent-Type: ${asset.mime}\r\n\r\n`),
      asset.bytes, Buffer.from('\r\n'),
    ])),
  ]);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${JSON.stringify(manifestValue)}\r\n`),
    ...parts, Buffer.from(`--${boundary}--\r\n`),
  ]);
  return app.inject({ method: 'POST', url: '/api/publish/jobs', headers: {
    'content-type': `multipart/form-data; boundary=${boundary}`, authorization: device.authorization,
  }, payload });
}

async function finished(id: string) {
  let data;
  for (let attempt = 0; attempt < 200; attempt++) {
    const response = await app.inject({ url: `/api/publish/jobs/${id}`, headers: { authorization: device.authorization } });
    expect(response.statusCode).toBe(200);
    data = response.json().data;
    if (!['queued', 'running'].includes(data.state)) return data;
    await delay(20);
  }
  throw new Error(`任务未结束：${JSON.stringify(data)}`);
}

async function publish(docs: readonly Doc[], jobId = randomUUID()) {
  const batch = manifest(docs, jobId);
  expect((await upload(batch, docs)).statusCode).toBe(202);
  expect((await finished(batch.jobId)).state).toBe('done');
  return batch.jobId;
}

async function seedStatic() {
  await mkdir(join(dataDir, 'static/base/abc12345'), { recursive: true });
  await writeFile(join(dataDir, 'static/base/abc12345/base.css'), 'body{}');
  for (const name of ['daylight', 'midnight']) {
    await mkdir(join(dataDir, `static/themes/${name}/abc12345`), { recursive: true });
    await writeFile(join(dataDir, `static/themes/${name}/abc12345/theme.css`), ':root{}');
  }
  await writeFile(join(dataDir, 'static/manifest.json'), JSON.stringify({
    base: 'base/abc12345/base.css',
    themes: {
      daylight: { url: 'themes/daylight/abc12345/theme.css', modes: ['light'] },
      midnight: { url: 'themes/midnight/abc12345/theme.css', modes: ['dark'] },
    },
  }));
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-history-'));
  await seedStatic();
  db = await openDatabase(dataDir);
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
    siteUrl: origin, githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false,
    githubFetch: vi.fn<typeof fetch>(async (input) => String(input).includes('access_token')
      ? Response.json({ access_token: 'fixture-access' }) : Response.json({ id: 42, login: 'author' })),
  });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'fixture-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  const start = await app.inject('/auth/github');
  const state = new URL(start.headers.location!).searchParams.get('state');
  const result = await app.inject({ url: `/auth/github/callback?state=${state}&code=fixture-code`,
    headers: { cookie: String(start.headers['set-cookie']).split(';')[0]! } });
  cookie = [result.headers['set-cookie']].flat()
    .find((value) => value?.startsWith('__Host-siyuan-session='))!.split(';')[0]!;
  device = addDevice();
  // 搜索与列表只统计落在已启用根目录内的文章；测试用根文档自身作为入口。
  db.prepare(`INSERT INTO blog_roots (id, notebook_id, path, nav_name, sort_order, enabled, created_at, updated_at)
    VALUES ('root-one', ?, ?, '技术笔记', 0, 1, 0, 0)`).run(notebookId, `/${docA}`);
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

function publicationOf(documentId: string): string {
  return (db.prepare(`SELECT p.id FROM publications p JOIN documents d ON d.id = p.document_id
    WHERE d.id = ?`).pluck().get(documentId)) as string;
}

function history(publicationId: string) {
  return app.inject({ url: `/api/history/${publicationId}`, headers: { cookie } });
}

function restore(revisionId: string) {
  return app.inject({ method: 'POST', url: `/api/history/${revisionId}/restore`,
    headers: { cookie, origin, 'content-type': 'application/json' }, payload: {} });
}

it('发布历史按版本倒序列出，未登录不可读取', async () => {
  await publish([doc(docA, '文章甲', '第一版正文')]);
  await publish([doc(docA, '文章甲', '第二版正文')]);
  const publicationId = publicationOf(docA);

  expect((await app.inject(`/api/history/${publicationId}`)).statusCode).toBe(401);
  const path = '/admin/history?publication=' + publicationId;
  expect((await app.inject(path)).headers.location).toBe('/auth/github?next=history&publication=' + publicationId);
  expect((await app.inject('/admin/history?publication=https://outside.test')).headers.location).toBe('/auth/github?next=history');
  expect((await app.inject('/admin/history?batches')).headers.location).toBe('/auth/github?next=history-batches');
  const page = await app.inject({ url: path, headers: { cookie } });
  expect(page.headers['cache-control']).toBe('no-store');
  expect(page.headers['referrer-policy']).toBe('no-referrer');
  expect(page.body).toContain('发布历史');
  expect(page.body).not.toContain('第一版正文');
  expect((await app.inject('/api/history/recent')).statusCode).toBe(401);
  const recent = await app.inject({ url: '/api/history/recent', headers: { cookie } });
  expect(recent.json().data.items).toEqual([expect.objectContaining({ publicationId, title: '文章甲', kind: 'post' })]);
  const response = await history(publicationId);
  expect(response.statusCode).toBe(200);
  const { revisions, retention } = response.json().data;
  expect(retention).toBe(20);
  expect(revisions.map((row: { seq: number; isCurrent: boolean }) => [row.seq, row.isCurrent]))
    .toEqual([[2, true], [1, false]]);
  expect((await app.inject('/api/history/00000000-0000-4000-8000-000000000000')).statusCode).toBe(401);
  expect((await app.inject({ url: `/api/history/${randomUUID()}`, headers: { cookie } })).statusCode).toBe(404);
});

it('恢复生成新版本并把阅读页切回旧正文，评论保持不动', async () => {
  await publish([doc(docA, '文章甲', '第一版正文')]);
  await publish([doc(docA, '文章甲', '第二版正文')]);
  const publicationId = publicationOf(docA);
  const oldRevision = (await history(publicationId)).json().data.revisions[1].id as string;

  const confirmedScope = JSON.stringify([{ blockId: docA, kind: 'query', sourceId: docA,
    viewId: '', rowIds: [docB], fieldIds: [], sourceIds: [docB] }]);
  db.prepare('UPDATE revisions SET dynamic_scope_json = ? WHERE id = ?').run(confirmedScope, oldRevision);
  db.prepare('INSERT INTO av_snapshots (revision_id, av_id, view_type, columns_json, rows_json) VALUES (?, ?, ?, ?, ?)')
    .run(oldRevision, `${docA}/synthetic-block`, 'table', '[]', '[]');
  // 评论不属于发布版本，恢复前后都应保留。
  db.prepare(`INSERT INTO comments (id, publication_id, nickname, body, status, created_at)
    VALUES (?, ?, '访客', '旧评论', 'approved', ?)`).run(randomUUID(), publicationId, Date.now());

  const response = await restore(oldRevision);
  expect(response.statusCode).toBe(200);
  expect(response.json().data).toMatchObject({ publicationId, revisionId: expect.any(String) });
  const restoredRevision = response.json().data.revisionId as string;
  expect(restoredRevision).not.toBe(oldRevision);
  expect(db.prepare('SELECT dynamic_scope_json FROM revisions WHERE id = ?').pluck().get(restoredRevision)).toBe(confirmedScope);
  expect(db.prepare('SELECT av_id FROM av_snapshots WHERE revision_id = ?').pluck().all(restoredRevision)).toEqual([`${docA}/synthetic-block`]);

  const page = await app.inject(`/blog/${docA}`);
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('第一版正文');
  expect(page.body).not.toContain('第二版正文');

  // 恢复是成功发布事件，历史里新增一条当前版本。
  const revisions = (await history(publicationId)).json().data.revisions as Array<{ seq: number; isCurrent: boolean }>;
  expect(revisions.map((row) => [row.seq, row.isCurrent])).toEqual([[3, true], [2, false], [1, false]]);
  expect((db.prepare('SELECT auto_update_paused FROM posts WHERE publication_id = ?').pluck().get(publicationId))).toBe(1);
  expect((db.prepare('SELECT COUNT(*) FROM comments WHERE publication_id = ?').pluck().get(publicationId))).toBe(1);

  // 当前版本不能再次恢复，未知版本返回 404。
  expect((await restore(restoredRevision)).statusCode).toBe(409);
  expect((await restore(randomUUID())).statusCode).toBe(404);
});

it('恢复版本后附件按该版本的资源地址可读，搜索索引跟随恢复正文', async () => {
  const old = doc(docA, '文章甲', '旧图正文', [{ path: 'assets/old.png', bytes: pngOld, mime: 'image/png' }]);
  await publish([{ ...old, tags: ['原来标签'], titleImage: 'assets/old.png' }]);
  const fresh = doc(docA, '文章甲', '新图正文', [{ path: 'assets/new.png', bytes: pngNew, mime: 'image/png' }]);
  await publish([{ ...fresh, tags: ['新标签'], titleImage: 'assets/new.png' }]);
  const publicationId = publicationOf(docA);
  const oldRevision = (await history(publicationId)).json().data.revisions[1].id as string;

  expect((await restore(oldRevision)).statusCode).toBe(200);
  const page = await app.inject(`/blog/${docA}`);
  expect(page.body).toContain('旧图正文');
  expect(db.prepare('SELECT title_image FROM revisions WHERE id = (SELECT current_revision_id FROM publications WHERE id = ?)')
    .pluck().get(publicationId)).toBe('assets/old.png');
  expect(db.prepare('SELECT name FROM tags JOIN post_tags ON tags.id = post_tags.tag_id WHERE publication_id = ?')
    .pluck().all(publicationId)).toEqual(['原来标签']);
  const assetPath = /\/assets\/[0-9a-f]{64}\/[^"']+/.exec(page.body)?.[0];
  expect(assetPath).toBeTruthy();
  expect((await app.inject(assetPath!)).statusCode).toBe(200);
  const results = await app.inject('/search?q=' + encodeURIComponent('旧图正文'));
  expect(results.body).toContain('文章甲');
});

it('历史版本预览只对作者开放，预览页的附件按作者会话放行', async () => {
  await publish([doc(docA, '文章甲', '旧图正文', [{ path: 'assets/old.png', bytes: pngOld, mime: 'image/png' }])]);
  await publish([doc(docA, '文章甲', '新图正文', [{ path: 'assets/new.png', bytes: pngNew, mime: 'image/png' }])]);
  const publicationId = publicationOf(docA);
  const oldRevision = (await history(publicationId)).json().data.revisions[1].id as string;

  expect((await app.inject(`/admin/history/${oldRevision}/preview`)).statusCode).toBe(401);
  const preview = await app.inject({ url: `/admin/history/${oldRevision}/preview`, headers: { cookie } });
  expect(preview.statusCode).toBe(200);
  expect(preview.headers['x-robots-tag']).toBe('noindex');
  expect(preview.body).toContain('旧图正文');
  expect(preview.body).not.toContain('新图正文');
  const previewAsset = /\/assets\/[0-9a-f]{64}\/[^"']+\?preview=[0-9a-f-]{36}/.exec(preview.body)?.[0];
  expect(previewAsset).toBeTruthy();
  // 没有作者会话时，带版本参数的附件仍不可读。
  expect((await app.inject(previewAsset!)).statusCode).toBe(404);
  expect((await app.inject({ url: previewAsset!, headers: { cookie } })).statusCode).toBe(200);
});

it('旧批次只恢复有版本记录的文章，逐篇报告跳过原因，不允许整体恢复', async () => {
  const job = randomUUID();
  await publish([doc(docA, '文章甲', '甲第一版'), doc(docB, '文章乙', '乙第一版')], job);
  await publish([doc(docA, '文章甲', '甲第二版'), doc(docB, '文章乙', '乙第二版')], randomUUID());

  const response = await app.inject({ method: 'POST', url: `/api/history/batches/${job}/restore`,
    headers: { cookie, origin, 'content-type': 'application/json' }, payload: {} });
  expect(response.statusCode).toBe(200);
  expect(response.json().data.restored).toHaveLength(2);
  expect((await batchPlan(job, 'blog')).statusCode).toBe(409);
  const previous = (await history(publicationOf(docB))).json().data.revisions.at(-1);
  db.prepare('DELETE FROM revisions WHERE id = ?').run(previous.id);
  const second = await batchPlan(job, 'batch');
  expect(second.json().data.items.map((item: { action: string }) => item.action)).toEqual(['restore', 'missing']);
  expect((await app.inject(`/blog/${docA}`)).body).toContain('甲第一版');
  expect((await app.inject(`/blog/${docB}`)).body).toContain('乙第一版');

  const unavailable = await app.inject({ method: 'POST', url: `/api/history/batches/${randomUUID()}/restore`,
    headers: { cookie, origin, 'content-type': 'application/json' }, payload: {} });
  expect(unavailable.statusCode).toBe(409);
});

function batchPlan(job: string, mode: 'batch' | 'blog') {
  return app.inject({ url: '/api/history/batches/' + job + '/plan?mode=' + mode, headers: { cookie } });
}

function applyBatch(job: string, confirmation?: string) {
  return app.inject({ method: 'POST', url: '/api/history/batches/' + job + '/restore',
    headers: { cookie, origin }, payload: { mode: 'blog', confirmation } });
}

const tree = (version: number) => [
  { ...doc(docA, '文章甲', '甲第' + version + '版'), treePath: '/' + docA, siblingOrder: 0 },
  { ...doc(docB, '文章乙', '乙第' + version + '版'), treePath: '/' + docA + '/' + docB, siblingOrder: version },
];

it('整体恢复先核对文章、目录和导航，过期确认不部分写入，成功后原地址可读且只暂停整个博客', async () => {
  const job = await publish(tree(1));
  await publish(tree(2));
  db.prepare("UPDATE blog_roots SET nav_name = '新目录', sort_order = 3").run();
  const plan = (await batchPlan(job, 'blog')).json().data;
  expect(plan.navigation).toEqual([expect.objectContaining({ name: '技术笔记', previousName: '新目录', order: 0 })]);
  expect(plan.items.find((item: { documentId: string }) => item.documentId === docB))
    .toMatchObject({ action: 'restore', order: 1, previousOrder: 2 });
  expect((await applyBatch(job)).statusCode).toBe(409);
  db.prepare("UPDATE posts SET alias = 'new-address' WHERE publication_id = ?").run(publicationOf(docB));
  expect((await applyBatch(job, plan.confirmation)).statusCode).toBe(409);
  expect((await app.inject('/blog/' + docA)).body).toContain('甲第2版');
  const fresh = (await batchPlan(job, 'blog')).json().data;
  const result = await applyBatch(job, fresh.confirmation);
  expect(result.statusCode).toBe(200);
  expect(result.json().data.restored).toHaveLength(2);
  expect((await app.inject('/blog/' + docA)).body).toContain('甲第1版');
  expect((await app.inject('/blog/new-address')).body).toContain('乙第1版');
  expect((await app.inject('/')).body).toContain('技术笔记');
  expect(db.prepare('SELECT sibling_order FROM posts WHERE alias = ?').pluck().get('new-address')).toBe(1);
  expect(db.prepare('SELECT paused FROM history_pauses WHERE scope = ?').pluck().get('blog')).toBe(1);
  expect(db.prepare('SELECT SUM(auto_update_paused) FROM posts').pluck().get()).toBe(0);
  const state = async () => (await app.inject({ url: '/api/device/posts/' + docB, headers: { authorization: device.authorization } })).json().data;
  expect(await state()).toMatchObject({ readable: true, autoUpdatePaused: false, blogPaused: true });
  db.prepare('UPDATE blog_roots SET enabled = 0').run();
  expect((await state()).readable).toBe(false);
  expect((await app.inject('/blog/new-address')).body).not.toContain('乙第1版');
  const resume = await app.inject({ method: 'POST', url: '/api/history/blog/resume', headers: { cookie, origin },
    payload: { version: result.json().data.pause.version } });
  expect(resume.json().data.paused).toBe(false);
  expect((await state()).blogPaused).not.toBe(true);
  expect((await applyBatch(job, fresh.confirmation)).statusCode).toBe(409);
});

it('整体恢复发现旧附件已损坏时，正文、目录和暂停状态都不变', async () => {
  const posts = tree(1);
  posts[1] = { ...posts[1]!, ...doc(docB, '文章乙', '有图', [{ path: 'assets/p.png', bytes: pngOld, mime: 'image/png' }]) };
  const job = await publish(posts);
  await publish(tree(2));
  const plan = (await batchPlan(job, 'blog')).json().data;
  const key = db.prepare('SELECT storage_key FROM assets WHERE hash = ?').pluck().get(digest(pngOld)) as string;
  await writeFile(join(dataDir, key), Buffer.alloc(pngOld.length));
  expect((await applyBatch(job, plan.confirmation)).json().code).toBe('ASSET_MISSING');
  expect((await app.inject('/blog/' + docA)).body).toContain('甲第2版');
  expect(db.prepare('SELECT COUNT(*) FROM history_pauses').pluck().get()).toBe(0);
});
it('整体恢复不再开放已撤下的文章，不改停用根，版本被清理后不提供整体恢复', async () => {
  db.prepare("INSERT INTO blog_roots VALUES ('root-two', ?, '/', '旧根', 1, 1, 0, 0)").run(notebookId);
  const job = await publish(tree(1));
  await publish(tree(2));
  db.prepare("UPDATE blog_roots SET nav_name = '停用目录', enabled = 0 WHERE id = 'root-two'").run();
  db.prepare("UPDATE posts SET status = 'withdrawn' WHERE publication_id = ?").run(publicationOf(docB));
  const plan = (await batchPlan(job, 'blog')).json().data;
  expect(plan.items.find((item: { documentId: string }) => item.documentId === docB).action).toBe('inactive');
  expect((await applyBatch(job, plan.confirmation)).json().data.restored).toHaveLength(1);
  expect(db.prepare("SELECT enabled, nav_name FROM blog_roots WHERE id = 'root-two'").get())
    .toEqual({ enabled: 0, nav_name: '停用目录' });
  expect((await app.inject('/blog/' + docB)).body).not.toContain('乙第1版');
  db.prepare('DELETE FROM revisions WHERE seq = 1 AND publication_id = ?').run(publicationOf(docB));
  expect((await batchPlan(job, 'blog')).statusCode).toBe(409);
  const rows = (await app.inject({ url: '/api/history/batches', headers: { cookie } })).json().data.batches;
  expect(rows.find((row: { jobId: string }) => row.jobId === job).complete).toBe(false);
});

it('恢复后插件读到暂停状态，手动恢复后清除标记', async () => {
  await publish([doc(docA, '文章甲', '第一版正文')]);
  await publish([doc(docA, '文章甲', '第二版正文')]);
  const publicationId = publicationOf(docA);
  const oldRevision = (await history(publicationId)).json().data.revisions[1].id as string;
  const state = (documentId: string) => app.inject({ url: `/api/device/posts/${documentId}`,
    headers: { authorization: device.authorization } });

  expect((await state(docA)).json().data).toMatchObject({ documentId: docA, status: 'active', autoUpdatePaused: false });
  expect((await restore(oldRevision)).statusCode).toBe(200);
  expect((await state(docA)).json().data).toMatchObject({ autoUpdatePaused: true });
  const stale = await app.inject({ method: 'POST', url: '/api/device/posts/' + docA + '/resume',
    headers: { authorization: device.authorization }, payload: { revisionId: oldRevision } });
  expect(stale.statusCode).toBe(409);
  expect((await state(docA)).json().data.autoUpdatePaused).toBe(true);

  const resumed = await app.inject({ method: 'POST', url: `/api/device/posts/${docA}/resume`,
    headers: { authorization: device.authorization } });
  expect(resumed.statusCode).toBe(200);
  expect(resumed.json().data).toMatchObject({ documentId: docA, autoUpdatePaused: false });
  expect(db.prepare('SELECT auto_update_paused FROM posts WHERE publication_id = ?').pluck().get(publicationId)).toBe(0);

  // 未带设备令牌、文档还不是文章都要拒绝。
  expect((await app.inject(`/api/device/posts/${docA}`)).statusCode).toBe(401);
  expect((await state(docB)).statusCode).toBe(404);
});
