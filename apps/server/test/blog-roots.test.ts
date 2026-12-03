import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDatabase, type AppDatabase } from '../src/db.js';

const origin = 'https://publish.example.test';
const notebookId = '20261203000000-book001';
const parent = '/20261203000000-parent1';
const child = `${parent}/20261203000000-child01`;
let dataDir: string;
let db: AppDatabase;
let app: ReturnType<typeof buildApp>;
let cookie: string;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-blog-roots-'));
  db = await openDatabase(dataDir);
  app = buildApp({ db, setupToken: 'fixture-setup', logger: false,
    config: { nodeEnv: 'production', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
      siteUrl: origin, githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret' },
    // 按请求地址区分令牌交换与身份查询，便于同一实例内重复登录。
    githubFetch: vi.fn<typeof fetch>(async (input) => String(input).includes('access_token')
      ? Response.json({ access_token: 'fixture-access' }) : Response.json({ id: 42, login: 'author' })),
  });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: { setupToken: 'fixture-setup', githubLogin: 'author' } })).statusCode).toBe(303);
  const start = await app.inject('/auth/github');
  const state = new URL(start.headers.location!).searchParams.get('state');
  const result = await app.inject({ url: `/auth/github/callback?state=${state}&code=fixture-code`,
    headers: { cookie: String(start.headers['set-cookie']).split(';')[0]! } });
  expect(result.statusCode).toBe(303);
  cookie = [result.headers['set-cookie']].flat().find((value) => value?.startsWith('__Host-siyuan-session='))!.split(';')[0]!;
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

function add(rootPath: string, navName: string, sortOrder = 0) {
  return app.inject({ method: 'POST', url: '/api/blog-roots', headers: { cookie, origin },
    payload: { notebookId, path: rootPath, navName, sortOrder } });
}

it('作者可以添加重叠根、排序并独立启停，重复来源只保存一条', async () => {
  const outer = await add(`${parent}.sy`, '随笔', 20);
  const inner = await add(child, '工作', 10);
  expect(outer.statusCode).toBe(201);
  expect(inner.statusCode).toBe(201);
  const outerId = outer.json().data.id;
  const innerId = inner.json().data.id;
  const duplicate = await add(`${parent}/`, '重复');
  expect(duplicate.statusCode).toBe(409);
  const list = () => app.inject({ url: '/api/blog-roots', headers: { cookie } });
  expect((await list()).json().data).toMatchObject([
    { id: innerId, enabled: true, overlapIds: [outerId] },
    { id: outerId, enabled: true, path: parent, overlapIds: [innerId] },
  ]);

  const edit = (payload: object) => app.inject({ method: 'PATCH', url: `/api/blog-roots/${outerId}`,
    headers: { cookie, origin }, payload });
  expect((await edit({ enabled: false, navName: '旧随笔', sortOrder: 1 })).statusCode).toBe(200);
  expect((await edit({ enabled: false })).statusCode).toBe(200);
  expect((await list()).json().data).toMatchObject([
    { id: outerId, navName: '旧随笔', enabled: false, overlapIds: [] },
    { id: innerId, enabled: true, overlapIds: [] },
  ]);
  expect((await edit({ enabled: true })).statusCode).toBe(200);
  expect((await list()).json().data[0].overlapIds).toEqual([innerId]);
});

it('私有配置仅供作者读取，同源 JSON 写入才可添加根目录', async () => {
  const payload = { notebookId, path: '/', navName: '整本笔记本' };
  expect((await app.inject('/api/blog-roots')).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: '/api/blog-roots', headers: { cookie, origin: 'https://outside.example.test' }, payload })).statusCode).toBe(403);
  expect((await add('/显示标题', '不接受标题路径')).statusCode).toBe(400);
  const whole = await add('', payload.navName);
  expect(whole.statusCode).toBe(201);
  expect(whole.json().data.path).toBe('/');
  expect((await add('/', payload.navName)).statusCode).toBe(409);
});

it('作者管理提供博客根目录入口，访客打开该页需要先登录', async () => {
  const unauthenticated = await app.inject('/admin/blog-roots');
  expect(unauthenticated.statusCode).toBe(302);
  expect(unauthenticated.headers.location).toBe('/auth/github?next=blog-roots');
  const admin = await app.inject({ url: '/admin', headers: { cookie } });
  expect(admin.body).toContain('href="/admin/blog-roots"');
  const page = await app.inject({ url: '/admin/blog-roots', headers: { cookie } });
  expect(page.statusCode).toBe(200);
  expect(page.headers['cache-control']).toBe('no-store');
  expect(page.body).toContain('<h1>博客根目录</h1>');
});

it('思源右键来源经登录往返保留，确认页不再手填来源', async () => {
  const source = new URLSearchParams({ notebook: notebookId, path: `${parent}.sy`, name: '随笔' });
  const anonymous = await app.inject(`/admin/blog-roots?${source}`);
  expect(anonymous.statusCode).toBe(302);
  const login = new URL(anonymous.headers.location!, origin);
  expect(login.pathname).toBe('/auth/github');
  expect(login.searchParams.get('next')).toBe('blog-roots');
  expect(login.searchParams.get('notebook')).toBe(notebookId);

  const start = await app.inject(`/auth/github?next=blog-roots&${source}`);
  const state = new URL(start.headers.location!).searchParams.get('state');
  const callback = await app.inject({ url: `/auth/github/callback?state=${state}&code=fixture-code`,
    headers: { cookie: String(start.headers['set-cookie']).split(';')[0]! } });
  expect(callback.statusCode).toBe(303);
  const destination = new URL(callback.headers.location!, origin);
  expect(destination.pathname).toBe('/admin/blog-roots');
  expect(destination.searchParams.get('notebook')).toBe(notebookId);
  // 站点内部路径统一去掉 .sy，重建后的参数也应是规范形式。
  expect(destination.searchParams.get('path')).toBe(parent);
  expect(destination.searchParams.get('name')).toBe('随笔');

  const page = await app.inject({ url: `/admin/blog-roots?${source}`, headers: { cookie } });
  expect(page.body).toContain('来自思源文档树');
  expect(page.body).toContain(parent);
  // 来源由思源提供，页面不得再出现手填笔记本 ID 的输入框。
  expect(page.body).not.toContain('name="notebookId"');
});

it('非法来源参数不会被带出确认页或登录跳转', async () => {
  const invalid = new URLSearchParams({ notebook: 'not-a-notebook', path: '/显示标题', name: '伪造' });
  const page = await app.inject({ url: `/admin/blog-roots?${invalid}`, headers: { cookie } });
  expect(page.statusCode).toBe(200);
  expect(page.body).not.toContain('来自思源文档树');
  const anonymous = await app.inject(`/admin/blog-roots?${invalid}`);
  expect(new URL(anonymous.headers.location!, origin).searchParams.has('notebook')).toBe(false);
});
