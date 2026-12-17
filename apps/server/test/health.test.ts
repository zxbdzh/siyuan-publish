import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';

// 发布时容易忘记改版本常量，这里直接对齐 package.json。
const packageVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version as string;

const testConfig: Config = {
  nodeEnv: 'test',
  host: '127.0.0.1',
  port: 0,
  dataDir: '',
  logLevel: 'silent',
  siteUrl: undefined,
  githubClientId: undefined,
  githubClientSecret: undefined,
};

let dataDir: string;
let db: AppDatabase;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-publish-'));
  db = await openDatabase(dataDir);
  testConfig.dataDir = dataDir;
});

afterEach(async () => {
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('GET /healthz', () => {
  it('返回服务与数据库状态，并带上请求 ID', async () => {
    const app = buildApp({ config: testConfig, db, setupToken: 'health-test-token', logger: false });
    const response = await app.inject({ method: 'GET', url: '/healthz' });
    // 发布时容易忘记改版本常量，这里直接对齐 package.json。
    expect(response.json()).toMatchObject({ version: packageVersion });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok', database: 'ok' });
    expect(response.headers['x-request-id']).toBeTruthy();

    await app.close();
  });

  it('保留调用方传入的请求 ID', async () => {
    const app = buildApp({ config: testConfig, db, setupToken: 'health-test-token', logger: false });
    const response = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'req-test-1' },
    });

    expect(response.headers['x-request-id']).toBe('req-test-1');
    expect(response.json()).toMatchObject({ requestId: 'req-test-1' });

    await app.close();
  });
});
