import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';

const SETUP_TOKEN = 'setup-test-token';
const testConfig: Config = {
  nodeEnv: 'test',
  host: '127.0.0.1',
  port: 0,
  dataDir: '',
  logLevel: 'silent',
  siteUrl: 'https://publish.example.test',
  githubClientId: 'client-id',
  githubClientSecret: 'client-secret-never-log',
};

let dataDir: string;
let db: AppDatabase;
let app: ReturnType<typeof buildApp>;

async function startApp(config = testConfig) {
  // it.each 的用例参数在 beforeEach 之前求值，展开出来的 dataDir 是空串；启动时统一补上本次临时目录。
  app = buildApp({ config: { ...config, dataDir: config.dataDir || dataDir }, db, setupToken: SETUP_TOKEN, logger: false });
  await app.ready();
}

function settings() {
  return db.prepare('SELECT key, value FROM site_settings ORDER BY key').all();
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-publish-'));
  db = await openDatabase(dataDir);
  testConfig.dataDir = dataDir;
  await startApp();
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('两个域名都能取得站点图标，初始化完成后阅读页明确引用它', async () => {
  const blog = 'blog.example.test';
  const share = 'share.example.test';
  await app.close();
  await startApp({ ...testConfig, siteUrl: `https://${blog}`, shareUrl: `https://${share}` });

  for (const host of [blog, share]) {
    const icon = await app.inject({ method: 'GET', url: '/favicon.ico', headers: { host } });
    expect(icon.statusCode).toBe(200);
    expect(icon.headers['content-type']).toBe('image/x-icon');
    expect(icon.rawPayload.subarray(0, 4)).toEqual(Buffer.from([0, 0, 1, 0]));
  }

  const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { setupToken: SETUP_TOKEN, githubLogin: 'alice' } });
  expect(setup.statusCode).toBe(303);
  for (const [host, url, status] of [[blog, '/tags', 200], [share, '/p/invalid', 404]] as const) {
    const page = await app.inject({ method: 'GET', url, headers: { host } });
    expect(page.statusCode).toBe(status);
    const href = /<link rel="icon" href="([^\"]+)"/.exec(page.body)?.[1];
    expect(href).toMatch(/^\/favicon\.ico\?v=.+/);
    const icon = await app.inject({ method: 'GET', url: href!, headers: { host } });
    expect(icon.statusCode).toBe(200);
    expect(icon.headers['content-type']).toBe('image/x-icon');
  }
});

describe('setup 初始化', () => {
  it('未初始化时提供不含令牌的表单并将首页引导到 setup', async () => {
    const page = await app.inject({ method: 'GET', url: '/setup' });
    const home = await app.inject({ method: 'GET', url: '/' });

    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).not.toContain(SETUP_TOKEN);
    expect(page.body).toContain('githubLogin');
    expect(home.statusCode).toBe(302);
    expect(home.headers.location).toBe('/setup');
    expect((await app.inject({ method: 'GET', url: '/private' })).headers.location).toBe('/setup');
  });

  it.each([
    ['wrong token', { setupToken: 'wrong' }],
    ['expired token', { setupToken: 'expired' }],
    ['non-string token', { setupToken: ['bad'] }],
  ])('%s is rejected without changing settings', async (_name, body) => {
    const response = await app.inject({ method: 'POST', url: '/api/setup', payload: { ...body, githubLogin: 'alice' } });

    expect(response.statusCode).toBe(403);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json()).toMatchObject({ code: 'SETUP_TOKEN_INVALID', message: 'Setup 令牌无效或已过期' });
    expect(settings()).toEqual([]);
  });

  it.each([
    ['invalid login', { githubLogin: '../alice' }, testConfig],
    ['missing OAuth environment', { githubLogin: 'alice' }, { ...testConfig, githubClientSecret: undefined }],
    ['missing site URL', { githubLogin: 'alice' }, { ...testConfig, siteUrl: undefined }],
  ])('%s returns a diagnostic error without writing settings', async (_name, fields, config) => {
    await app.close();
    await startApp(config);
    const response = await app.inject({ method: 'POST', url: '/api/setup', payload: { setupToken: SETUP_TOKEN, ...fields } });

    expect(response.statusCode).toBe(400);
    expect(response.json().message).toBeTruthy();
    expect(settings()).toEqual([]);
  });

  it('requires HTTPS for the production site URL', async () => {
    await app.close();
    await startApp({ ...testConfig, nodeEnv: 'production', siteUrl: 'http://publish.example.test' });
    const response = await app.inject({
      method: 'POST', url: '/api/setup', payload: { setupToken: SETUP_TOKEN, githubLogin: 'alice' },
    });

    expect(response.statusCode).toBe(400);
    expect(settings()).toEqual([]);
  });

  it('atomically stores setup completion and the allowed GitHub login, then closes setup', async () => {
    const response = await app.inject({
      method: 'POST', url: '/api/setup', payload: { setupToken: SETUP_TOKEN, githubLogin: 'Alice-1' },
    });

    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe('/setup/complete');
    expect(settings()).toEqual([
      { key: 'author_github_login', value: 'Alice-1' },
      { key: 'setup_complete', value: 'true' },
    ]);

    const repeated = await app.inject({
      method: 'POST', url: '/api/setup', payload: { setupToken: SETUP_TOKEN, githubLogin: 'mallory' },
    });
    expect(repeated.statusCode).toBe(409);
    expect(settings()).toEqual([
      { key: 'author_github_login', value: 'Alice-1' },
      { key: 'setup_complete', value: 'true' },
    ]);
    expect((await app.inject({ method: 'GET', url: '/setup' })).statusCode).toBe(303);
    expect((await app.inject({ method: 'GET', url: '/setup' })).headers.location).toBe('/setup/complete');
    expect((await app.inject({ method: 'GET', url: '/' })).body).toContain('还没有发布文章');
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
  });

  it('rolls back both settings if the second insert fails', async () => {
    db.exec(`CREATE TRIGGER fail_setup_complete BEFORE INSERT ON site_settings WHEN NEW.key = 'setup_complete' BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);

    const response = await app.inject({
      method: 'POST', url: '/api/setup', payload: { setupToken: SETUP_TOKEN, githubLogin: 'alice' },
    });
    expect(response.statusCode).toBe(500);
    expect(settings()).toEqual([]);
  });

  it('remains initialized after rebuilding the app and keeps health available before setup', async () => {
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: '/api/setup', payload: { setupToken: SETUP_TOKEN, githubLogin: 'alice' } });
    await app.close();
    await startApp();

    expect((await app.inject({ method: 'GET', url: '/setup' })).statusCode).toBe(303);
    expect((await app.inject({ method: 'GET', url: '/setup' })).headers.location).toBe('/setup/complete');
    expect((await app.inject({ method: 'GET', url: '/' })).body).toContain('还没有发布文章');
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
  });

  it('does not persist or log the OAuth client secret', async () => {
    const logs: string[] = [];
    const loggedApp = buildApp({
      config: testConfig,
      db,
      setupToken: SETUP_TOKEN,
      logger: { level: 'info', stream: { write: (chunk: string) => logs.push(chunk) } },
    });
    await loggedApp.inject({
      method: 'POST', url: '/api/setup', payload: { setupToken: SETUP_TOKEN, githubLogin: 'alice' },
    });
    await loggedApp.close();

    expect(JSON.stringify(settings())).not.toContain(testConfig.githubClientSecret);
    expect(logs.join('')).not.toContain(testConfig.githubClientSecret);
  });
});
