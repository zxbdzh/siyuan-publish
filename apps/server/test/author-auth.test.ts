import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';

const config: Config = {
  nodeEnv: 'production', host: '127.0.0.1', port: 8080, dataDir: '', logLevel: 'silent',
  siteUrl: 'https://publish.example.test', githubClientId: 'test-client-id',
  githubClientSecret: 'test-secret-never-log',
};

let dataDir: string;
let db: AppDatabase;
let app: ReturnType<typeof buildApp>;
const githubFetch = vi.fn<typeof fetch>();

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-author-'));
  db = await openDatabase(dataDir);
  // 焚毁会话密钥和静态资源都写 dataDir，测试 app 必须指到本次临时目录。
  config.dataDir = dataDir;
  githubFetch.mockReset().mockImplementation(async () => { throw new Error('unexpected GitHub request'); });
  app = buildApp({ config, db, setupToken: 'test-setup-token', logger: false, githubFetch });
  const setup = await app.inject({
    method: 'POST', url: '/api/setup', payload: { githubLogin: 'Alice-1', setupToken: 'test-setup-token' },
  });
  expect(setup.statusCode).toBe(303);
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('初始化完成后可从页面发起 GitHub 登录，回调地址来自站点配置', async () => {
  const page = await app.inject('/setup/complete');
  expect(page.body).toContain('href="/auth/github"');
  const response = await app.inject({ url: '/auth/github', headers: { host: 'wrong.example.test' } });
  expect(response.statusCode).toBe(302);
  const redirect = new URL(response.headers.location!);
  expect(redirect.origin + redirect.pathname).toBe('https://github.com/login/oauth/authorize');
  expect(redirect.searchParams.get('client_id')).toBe('test-client-id');
  expect(redirect.searchParams.get('redirect_uri')).toBe('https://publish.example.test/auth/github/callback');
  expect(redirect.searchParams.get('state')).toMatch(/^[\w-]{43}$/);
  expect(redirect.searchParams.get('code_challenge_method')).toBe('S256');
  expect(redirect.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/);
  expect(redirect.searchParams.get('scope')).toBe('');
  expect(redirect.href).not.toContain(config.githubClientSecret);
  expect(response.headers['set-cookie']).toMatch(/; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
});

function cookiePair(header: string | string[] | undefined, name: string) {
  const cookie = [header].flat().find((value) => value?.startsWith(`${name}=`) && !value.startsWith(`${name}=;`));
  if (!cookie) throw new Error(`missing cookie ${name}`);
  return cookie.split(';')[0]!;
}

async function startLogin() {
  const start = await app.inject('/auth/github');
  const query = new URL(start.headers.location!).searchParams;
  const cookie = cookiePair(start.headers['set-cookie'], '__Host-siyuan-oauth');
  return { query, cookie, state: query.get('state')! };
}

function completeLogin(login: Awaited<ReturnType<typeof startLogin>>, code = 'fake-github-code') {
  const params = new URLSearchParams({ code, state: login.state });
  return app.inject({ url: `/auth/github/callback?${params}`, headers: { cookie: login.cookie } });
}

function mockGitHubUser(id: number, login: string) {
  githubFetch.mockResolvedValueOnce(Response.json({ access_token: 'fake-github-access-token' }));
  githubFetch.mockResolvedValueOnce(Response.json({ id, login }));
}

it('指定 GitHub 账号完成登录，并用本站 Cookie 读取作者身份', async () => {
  mockGitHubUser(42, 'alice-1');
  const login = await startLogin();
  const result = await completeLogin(login);
  expect(result.statusCode).toBe(303);
  expect(result.headers.location).toBe('/admin');
  const cookies = [result.headers['set-cookie']].flat();
  expect(cookies).toContainEqual(expect.stringMatching(/^__Host-siyuan-session=[\w-]{43}; Path=\/; Max-Age=604800; HttpOnly; SameSite=Lax; Secure$/));
  expect(cookies).toContainEqual(expect.stringMatching(/^__Host-siyuan-oauth=; Path=\/; Max-Age=0;/));
  const cookie = cookiePair(result.headers['set-cookie'], '__Host-siyuan-session');
  const session = await app.inject({ url: '/api/auth/session', headers: { cookie } });
  expect(session.statusCode).toBe(200);
  expect(session.json()).toMatchObject({ code: 0, data: { githubId: '42', login: 'alice-1' } });

  const [exchange, identity] = githubFetch.mock.calls;
  expect(exchange?.[0]).toBe('https://github.com/login/oauth/access_token');
  const form = exchange?.[1]?.body as URLSearchParams;
  expect(form.get('code')).toBe('fake-github-code');
  expect(form.get('client_secret')).toBe(config.githubClientSecret);
  expect(form.get('redirect_uri')).toBe(login.query.get('redirect_uri'));
  expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(login.query.get('code_challenge'));
  expect(identity).toEqual(['https://api.github.com/user', expect.objectContaining({
    headers: expect.objectContaining({ authorization: 'Bearer fake-github-access-token' }),
  })]);
});

it('只接受本站发起的退出请求，退出后原 Cookie 当即失效', async () => {
  mockGitHubUser(42, 'alice-1');
  const result = await completeLogin(await startLogin());
  const cookie = cookiePair(result.headers['set-cookie'], '__Host-siyuan-session');
  const admin = await app.inject({ url: '/admin', headers: { cookie } });
  expect(admin.body).toContain('退出登录');
  const logout = (origin: string) => app.inject({
    method: 'POST', url: '/api/auth/logout', headers: { cookie, origin }, payload: {},
  });
  expect((await logout('https://other.example.test')).statusCode).toBe(403);
  const verifySession = () => app.inject({ url: '/api/auth/session', headers: { cookie } });
  expect((await verifySession()).statusCode).toBe(200);
  const exited = await logout(config.siteUrl!);
  expect(exited.statusCode).toBe(200);
  expect(exited.headers['set-cookie']).toMatch(/^__Host-siyuan-session=; Path=\/; Max-Age=0;/);
  expect((await verifySession()).statusCode).toBe(401);
  expect((await app.inject({ url: '/admin', headers: { cookie } })).headers.location).toBe('/');
});

it('首次登录拒绝其他账号，绑定后按 GitHub ID 识别改名的作者', async () => {
  mockGitHubUser(43, 'mallory');
  const denied = await completeLogin(await startLogin());
  expect(denied.statusCode).toBe(403);
  expect(denied.json().code).toBe('AUTHOR_ACCOUNT_REQUIRED');
  expect([denied.headers['set-cookie']].flat().join('')).not.toContain('__Host-siyuan-session');

  mockGitHubUser(42, 'alice-1');
  expect((await completeLogin(await startLogin())).statusCode).toBe(303);
  mockGitHubUser(42, 'alice-renamed');
  expect((await completeLogin(await startLogin())).statusCode).toBe(303);
  mockGitHubUser(43, 'alice-1');
  expect((await completeLogin(await startLogin())).statusCode).toBe(403);
});

it('回调须匹配发起登录的浏览器，且同一 state 只接受一次', async () => {
  const login = await startLogin();
  const other = await startLogin();
  const response = await completeLogin({ ...login, cookie: other.cookie });
  expect(response.statusCode).toBe(400);
  expect(response.json().code).toBe('OAUTH_STATE_INVALID');
  expect(githubFetch).not.toHaveBeenCalled();

  mockGitHubUser(42, 'alice-1');
  expect((await completeLogin(login)).statusCode).toBe(303);
  const replay = await completeLogin(login);
  expect(replay.statusCode).toBe(400);
  expect(replay.json().code).toBe('OAUTH_STATE_INVALID');
  expect(githubFetch).toHaveBeenCalledTimes(2);
});

it('十分钟后拒绝回调，即使请求仍携带 Cookie', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  try {
    const login = await startLogin();
    now.mockReturnValue(1_800_000_600_000);
    expect((await completeLogin(login)).json().code).toBe('OAUTH_STATE_INVALID');
    expect(githubFetch).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
});

it('拒绝匿名、设备 Bearer 令牌及到期的作者会话', async () => {
  const url = '/api/auth/session';
  expect((await app.inject(url)).statusCode).toBe(401);
  mockGitHubUser(42, 'alice-1');
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  try {
    const result = await completeLogin(await startLogin());
    const cookie = cookiePair(result.headers['set-cookie'], '__Host-siyuan-session');
    expect((await app.inject({ url, headers: { authorization: `Bearer ${cookie.split('=')[1]}` } })).statusCode).toBe(401);
    now.mockReturnValue(1_800_604_799_999);
    expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(200);
    now.mockReturnValue(1_800_604_800_000);
    expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(401);
  } finally {
    now.mockRestore();
  }
});

it('GitHub 身份查询失败时返回可重试错误，且回调日志不记录凭据', async () => {
  const logs: string[] = [];
  await app.close();
  app = buildApp({ config, db, setupToken: 'test-setup-token', githubFetch,
    logger: { level: 'info', stream: { write: (chunk: string) => logs.push(chunk) } },
  });
  const login = await startLogin();
  githubFetch.mockResolvedValueOnce(Response.json({ access_token: 'fake-github-access-token' }));
  githubFetch.mockRejectedValueOnce(new Error('fake-github-access-token in upstream error'));
  const failed = await completeLogin(login);
  expect(failed.statusCode).toBe(502);
  expect(failed.json().code).toBe('GITHUB_OAUTH_FAILED');
  expect(logs.join('')).toContain('GitHub OAuth exchange or identity lookup failed');
  // 退订链接的 token 是邮箱签名，出现在请求日志就等于把凭据写进运维日志。
  await app.inject('/unsubscribe?token=secret-unsubscribe-token');
  for (const secret of ['fake-github-code', 'fake-github-access-token', config.githubClientSecret, login.state, login.cookie.split('=')[1], 'secret-unsubscribe-token']) {
    expect(logs.join('')).not.toContain(secret);
  }
  mockGitHubUser(42, 'alice-1');
  expect((await completeLogin(await startLogin())).statusCode).toBe(303);
});

it('会话写入失败时回滚首次作者绑定', async () => {
  db.exec(`CREATE TRIGGER reject_session BEFORE INSERT ON admin_sessions BEGIN SELECT RAISE(ABORT, 'test'); END;`);
  mockGitHubUser(42, 'alice-1');
  expect((await completeLogin(await startLogin())).statusCode).toBe(500);
  db.exec('DROP TRIGGER reject_session');
  mockGitHubUser(43, 'alice-1');
  expect((await completeLogin(await startLogin())).statusCode).toBe(303);
});

it('同一来源挂起的登录请求超限后拒绝新的登录', async () => {
  // 限额按来源计算，避免匿名请求刷满全局登录表让正常用户一直登录失败。
  for (let i = 0; i < 8; i++) expect((await app.inject('/auth/github')).statusCode).toBe(302);
  const blocked = await app.inject('/auth/github');
  expect(blocked.statusCode).toBe(503);
  expect(blocked.body).toContain('登录请求过多');
});

it('配置受信任代理后按 X-Forwarded-For 区分来源，限额不再合并整站', async () => {
  await app.close();
  app = buildApp({ config: { ...config, trustProxy: ['127.0.0.1'] }, db, setupToken: 'test-setup-token',
    logger: false, githubFetch });
  const login = (ip: string) => app.inject({ url: '/auth/github', headers: { 'x-forwarded-for': ip } });
  for (let i = 0; i < 8; i++) expect((await login('203.0.113.7')).statusCode).toBe(302);
  expect((await login('203.0.113.7')).statusCode).toBe(503);
  // 换一个来源照常可以发起登录，说明限流键取的是转发后的真实来源。
  expect((await login('203.0.113.8')).statusCode).toBe(302);
});
