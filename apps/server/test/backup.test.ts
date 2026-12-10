import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createBackupKey, decryptBlock } from '../src/backup/crypto.js';
import { createBackupService } from '../src/backup/snapshot.js';
import { createLocalTarget } from '../src/backup/targets.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';
import { burnSessionKeyFile } from '../src/share-session-key.js';

const origin = 'https://publish.example.test';
const backupKey = 'test-backup-key-0123456789';
const assetBody = Buffer.from('内容寻址附件的合成内容', 'utf8');
const assetHash = createHash('sha256').update(assetBody).digest('hex');
const assetStorageKey = `assets/${assetHash.slice(0, 2)}/${assetHash.slice(2, 4)}/${assetHash}`;

let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let session: string;

function asAuthor(url: string, method = 'GET', payload?: unknown) {
  return app.inject({ method: method as 'GET', url, headers: {
    cookie: ['__Host-siyuan-session', session].join('='),
    ...(method === 'GET' ? {} : { origin, 'content-type': 'application/json' }),
  }, ...(payload === undefined ? {} : { payload }) });
}

async function seedAsset() {
  const now = Date.now();
  const documentId = '20261203120000-back001';
  const publicationId = randomUUID();
  const revisionId = randomUUID();
  db.prepare('INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(documentId, '20261203120000-note001', '备份', '/备份', now, now);
  db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, 'post', ?, ?, ?, ?)`).run(publicationId, documentId, revisionId, now, now);
  db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state)
    VALUES (?, ?, 1, '备份', '<p>正文</p>', ?, ?, 'active')`)
    .run(revisionId, publicationId, 'a'.repeat(64), now);
  db.prepare('INSERT INTO assets (hash, size, mime, storage_key, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(assetHash, assetBody.length, 'text/plain', assetStorageKey, now);
  db.prepare('INSERT INTO revision_assets (revision_id, asset_hash, logical_path) VALUES (?, ?, ?)')
    .run(revisionId, assetHash, 'files/note.txt');
  const path = join(dataDir, assetStorageKey);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, assetBody);
  await mkdir(join(dataDir, 'static'), { recursive: true });
  await writeFile(join(dataDir, 'static', 'manifest.json'), JSON.stringify({ base: 'base/abc/base.css', themes: {}, vendor: {} }));
}

function localService() {
  return createBackupService({
    db, dataDir, key: createBackupKey(backupKey), retention: 2,
    target: createLocalTarget(join(dataDir, 'backups')),
  });
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-backup-'));
  db = await openDatabase(dataDir);
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent', siteUrl: origin,
    githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret', backupKey, backupRetention: 2,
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
  await seedAsset();
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('创建加密备份，清单和块都写入本地目录', async () => {
  const response = await asAuthor('/api/backups', 'POST', { target: 'local' });
  expect(response.statusCode).toBe(201);
  const snapshot = response.json().data;
  expect(snapshot).toMatchObject({ state: 'complete', target: 'local', encrypted: 1 });
  expect(snapshot.blockCount).toBeGreaterThan(0);
  expect(await readdir(join(dataDir, 'backups', 'blocks'))).toHaveLength(snapshot.blockCount);
  expect(await readFile(join(dataDir, 'backups', 'snapshots', `${snapshot.id}.json`))).toBeInstanceOf(Buffer);
  // 清单本身加密，不能直接读出块哈希。
  expect((await readFile(join(dataDir, 'backups', 'snapshots', `${snapshot.id}.json`))).toString('utf8'))
    .not.toContain('version');
});

it('备份加密携带焚毁签名密钥，恢复后仍是同一份', async () => {
  const snapshot = (await asAuthor('/api/backups', 'POST', { target: 'local' })).json().data;
  const key = await readFile(join(dataDir, burnSessionKeyFile));
  expect(key).toHaveLength(32);
  // 清单只记录密钥块的哈希，密钥本体和其他块一样加密存放。
  const manifest = JSON.parse(decryptBlock(createBackupKey(backupKey),
    await readFile(join(dataDir, 'backups', 'snapshots', `${snapshot.id}.json`))).toString('utf8'));
  expect(manifest.burnSessionKey).toMatch(/^[0-9a-f]{64}$/);
  expect(decryptBlock(createBackupKey(backupKey),
    await readFile(join(dataDir, 'backups', 'blocks', manifest.burnSessionKey)))).toEqual(key);

  const restoreDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-restore-key-'));
  try {
    await localService().restore(snapshot.id, restoreDir);
    expect(await readFile(join(restoreDir, burnSessionKeyFile))).toEqual(key);
    if (process.platform !== 'win32') {
      expect((await stat(join(restoreDir, burnSessionKeyFile))).mode & 0o777).toBe(0o600);
    }
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }
});

it('内容寻址去重：没有变化时再次备份只新增少量块', async () => {
  await asAuthor('/api/backups', 'POST', { target: 'local' });
  const before = (await readdir(join(dataDir, 'backups', 'blocks'))).length;
  const second = (await asAuthor('/api/backups', 'POST', { target: 'local' })).json().data;
  const after = (await readdir(join(dataDir, 'backups', 'blocks'))).length;
  // 只新增备份记录自身改动的 SQLite 页，附件和大部分页复用。
  expect(after - before).toBeLessThanOrEqual(5);
  expect(second.blockCount).toBeLessThanOrEqual(before + 5);
});

it('恢复备份得到可打开的数据库和附件', async () => {
  const snapshot = (await asAuthor('/api/backups', 'POST', { target: 'local' })).json().data;
  const restoreDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-restore-'));
  try {
    const result = await localService().restore(snapshot.id, restoreDir);
    expect(result.assets).toBe(1);
    const restored = await openDatabase(restoreDir);
    try {
      expect(restored.prepare("SELECT value FROM site_settings WHERE key = 'setup_complete'").pluck().get()).toBe('true');
      expect(restored.prepare('SELECT COUNT(*) FROM revisions').pluck().get()).toBe(1);
    } finally {
      restored.close();
    }
    expect(await readFile(join(restoreDir, assetStorageKey))).toEqual(assetBody);
    expect(JSON.parse(await readFile(join(restoreDir, 'static', 'manifest.json'), 'utf8')))
      .toMatchObject({ base: 'base/abc/base.css' });
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }
});

it('按保留份数清理最早的恢复点，剩余恢复点仍可恢复', async () => {
  const ids: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    ids.push((await asAuthor('/api/backups', 'POST', { target: 'local' })).json().data.id);
  }
  const list = (await asAuthor('/api/backups?target=local')).json().data.snapshots;
  expect(list).toHaveLength(2);
  expect(list.map((row: { id: string }) => row.id)).toEqual([ids[2], ids[1]]);
  await expect(readFile(join(dataDir, 'backups', 'snapshots', `${ids[0]}.json`))).rejects.toThrow();

  const restoreDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-restore-'));
  try {
    await localService().restore(ids[2]!, restoreDir);
    // 最新恢复点仍能拿回焚毁签名密钥，说明清理孤儿块时保留了清单引用的密钥块。
    expect(await readFile(join(restoreDir, burnSessionKeyFile))).toEqual(await readFile(join(dataDir, burnSessionKeyFile)));
    const restored = await openDatabase(restoreDir);
    try {
      expect(restored.prepare('SELECT COUNT(*) FROM comments').pluck().get()).toBe(0);
    } finally {
      restored.close();
    }
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }
});

it('备份接口要求作者登录和来源校验', async () => {
  expect((await app.inject({ method: 'POST', url: '/api/backups', payload: {} })).statusCode).toBe(401);
  const noOrigin = await app.inject({ method: 'POST', url: '/api/backups',
    headers: { cookie: ['__Host-siyuan-session', session].join('='), 'content-type': 'application/json' },
    payload: {} });
  expect(noOrigin.statusCode).toBe(403);
  expect(noOrigin.json().code).toBe('CSRF_CHECK_FAILED');
});

it('未配置备份密钥时返回 503，其他功能不受影响', async () => {
  const otherDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-nobackup-'));
  const otherDb = await openDatabase(otherDir);
  const otherApp = buildApp({ config: {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir: otherDir, logLevel: 'silent',
    siteUrl: origin, githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
  }, db: otherDb, setupToken: 'fixture-setup', logger: false });
  try {
    await otherApp.inject({ method: 'POST', url: '/api/setup', payload: { setupToken: 'fixture-setup', githubLogin: 'author' } });
    otherDb.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '1001', 'author', ?)")
      .run(Date.now());
    const token = randomToken();
    otherDb.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), hashToken(token), Date.now(), Date.now() + 60_000, Date.now());
    const response = await otherApp.inject({ method: 'POST', url: '/api/backups',
      headers: { cookie: ['__Host-siyuan-session', token].join('='), origin, 'content-type': 'application/json' },
      payload: { target: 'local' } });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe('BACKUP_DISABLED');
    expect((await otherApp.inject({ url: '/healthz' })).statusCode).toBe(200);
  } finally {
    await otherApp.close();
    otherDb.close();
    await rm(otherDir, { recursive: true, force: true });
  }
});
