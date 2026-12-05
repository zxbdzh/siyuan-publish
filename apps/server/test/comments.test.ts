import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';

const origin = 'https://publish.example.test';
const publicationId = '11111111-1111-4111-8111-111111111111';
const documentId = '20261203120000-cmnt001';
const revisionId = '22222222-2222-4222-8222-222222222222';

let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let session: string;

/** 直接写入可评论文章，评论接口只关心页面状态，不必跑完整发布任务。 */
async function seedPost() {
  const now = Date.now();
  db.prepare('INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(documentId, '20261203120000-note001', '评论测试', '/评论测试', now, now);
  db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, 'post', ?, ?, ?, ?)`).run(publicationId, documentId, revisionId, now, now);
  db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state)
    VALUES (?, ?, 1, ?, '<p>正文</p>', ?, ?, 'active')`).run(revisionId, publicationId, '评论测试',
    'a'.repeat(64), now);
  db.prepare("INSERT INTO posts (publication_id, alias, status) VALUES (?, 'comment-post', 'active')").run(publicationId);
}

function submit(body: Record<string, unknown> = {}) {
  return app.inject({ method: 'POST', url: '/api/comments', payload: {
    publicationId, nickname: '访客', body: '第一条留言', ...body,
  } });
}

function asAuthor(method: 'GET' | 'PATCH' | 'POST', url: string, payload?: unknown) {
  return app.inject({ method, url, headers: {
    cookie: ['__Host-siyuan-session', session].join('='),
    ...(method === 'GET' ? {} : { origin, 'content-type': 'application/json' }),
  }, ...(payload === undefined ? {} : { payload }) });
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-comments-'));
  db = await openDatabase(dataDir);
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent', siteUrl: origin,
    githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'fixture-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  await seedPost();
  // 作者会话：评论审核接口只认 GitHub 登录会话。
  db.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '1001', 'author', ?)")
    .run(Date.now());
  session = randomToken();
  db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), hashToken(session), Date.now(), Date.now() + 60_000, Date.now());
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('默认关闭评论，访客提交和读取都不可见', async () => {
  expect((await submit()).statusCode).toBe(404);
  expect((await app.inject({ url: `/api/comments?publicationId=${publicationId}` })).statusCode).toBe(404);
});

it('待审核评论只有作者可见，通过后才公开', async () => {
  expect((await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true })).statusCode).toBe(200);
  const created = await submit();
  expect(created.statusCode).toBe(201);
  expect(created.json().data.status).toBe('pending');

  const publicList = await app.inject({ url: `/api/comments?publicationId=${publicationId}` });
  expect(publicList.json().data.comments).toEqual([]);

  const authorList = await asAuthor('GET', `/api/comments?publicationId=${publicationId}`);
  const pending = authorList.json().data.comments;
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ nickname: '访客', body: '第一条留言', status: 'pending', isAuthor: false });

  expect((await asAuthor('PATCH', `/api/comments/${pending[0].id}`, { status: 'approved' })).statusCode).toBe(200);
  const approved = (await app.inject({ url: `/api/comments?publicationId=${publicationId}` })).json().data.comments;
  expect(approved).toHaveLength(1);
  expect(approved[0]).toMatchObject({ id: pending[0].id, nickname: '访客' });
  expect(approved[0]).not.toHaveProperty('status');
});

it('隐藏和删除后不再公开，删除的评论也不再出现在管理列表', async () => {
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  expect((await submit()).statusCode).toBe(201);
  const id = (await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments[0].id;
  await asAuthor('PATCH', `/api/comments/${id}`, { status: 'approved' });
  expect((await asAuthor('PATCH', `/api/comments/${id}`, { status: 'hidden' })).statusCode).toBe(200);
  expect((await app.inject({ url: `/api/comments?publicationId=${publicationId}` })).json().data.comments).toEqual([]);
  expect((await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments)
    .toHaveLength(1);

  expect((await asAuthor('PATCH', `/api/comments/${id}`, { status: 'deleted' })).statusCode).toBe(200);
  expect((await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments).toEqual([]);
});

it('作者回复直接通过审核，并挂在顶层评论下', async () => {
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  await submit();
  const id = (await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments[0].id;
  await asAuthor('PATCH', `/api/comments/${id}`, { status: 'approved' });
  const reply = await asAuthor('POST', `/api/comments/${id}/reply`, { body: '谢谢留言' });
  expect(reply.statusCode).toBe(201);
  expect(reply.json().data.status).toBe('approved');

  const comments = (await app.inject({ url: `/api/comments?publicationId=${publicationId}` })).json().data.comments;
  expect(comments).toHaveLength(2);
  const authorReply = comments.find((comment: { isAuthor: boolean }) => comment.isAuthor);
  expect(authorReply).toMatchObject({ parentId: id, nickname: 'author', body: '谢谢留言' });
});

it('蜜罐字段被填写时静默丢弃', async () => {
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  const response = await submit({ website: 'https://spam.example' });
  expect(response.statusCode).toBe(201);
  expect(db.prepare('SELECT COUNT(*) FROM comments').pluck().get()).toBe(0);
});

it('同一来源短时间重复提交会被限流', async () => {
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  for (let index = 0; index < 5; index += 1) expect((await submit({ body: `留言 ${index}` })).statusCode).toBe(201);
  const blocked = await submit({ body: '第六条' });
  expect(blocked.statusCode).toBe(429);
  expect(blocked.json().code).toBe('RATE_LIMITED');
});

it('链接分享可以评论，撤销后不再接受新评论', async () => {
  const sharePublication = '33333333-3333-4333-8333-333333333333';
  const shareRevision = '44444444-4444-4444-8444-444444444444';
  const now = Date.now();
  db.prepare('INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('20261203120000-shar001', '20261203120000-note001', '分享', '/分享', now, now);
  db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, 'share', ?, ?, ?, ?)`).run(sharePublication, '20261203120000-shar001', shareRevision, now, now);
  db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state)
    VALUES (?, ?, 1, '分享', '<p>正文</p>', ?, ?, 'active')`).run(shareRevision, sharePublication, 'b'.repeat(64), now);
  db.prepare("INSERT INTO shares (publication_id, short_id, visibility, created_at) VALUES (?, ?, 'link', ?)")
    .run(sharePublication, 'abcdefghijklmnopqrstuv', now);

  await asAuthor('PATCH', '/api/comments/settings', { publicationId: sharePublication, enabled: true });
  expect((await submit({ publicationId: sharePublication })).statusCode).toBe(201);
  db.prepare('UPDATE shares SET revoked_at = ? WHERE publication_id = ?').run(now, sharePublication);
  expect((await submit({ publicationId: sharePublication })).statusCode).toBe(404);
});

it('审核接口要求登录且校验来源', async () => {
  expect((await app.inject({ method: 'PATCH', url: '/api/comments/settings',
    payload: { publicationId, enabled: true } })).statusCode).toBe(401);
  const noOrigin = await app.inject({ method: 'PATCH', url: '/api/comments/settings',
    headers: { cookie: ['__Host-siyuan-session', session].join('='), 'content-type': 'application/json' },
    payload: { publicationId, enabled: true } });
  expect(noOrigin.statusCode).toBe(403);
  expect(noOrigin.json().code).toBe('CSRF_CHECK_FAILED');
});
