import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createBackupKey, blockHash, decryptBlock, encryptBlock } from '../src/backup/crypto.js';
import { createBackupService, restoreSnapshot } from '../src/backup/snapshot.js';
import { createLocalTarget } from '../src/backup/targets.js';
import { assertRestoreDestination, compareRestoreAccess, verifyRestoredDataDir } from '../src/backup/verify.js';
import { loadConfig, type Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { burnSessionKeyFile } from '../src/share-session-key.js';

const origin = 'https://publish.example.test';
const backupKey = 'test-backup-key-0123456789';
const assetBody = Buffer.from('隔离恢复用的合成附件', 'utf8');
const assetHash = createHash('sha256').update(assetBody).digest('hex');
const assetStorageKey = `assets/${assetHash.slice(0, 2)}/${assetHash.slice(2, 4)}/${assetHash}`;

let dataDir: string;
let db: AppDatabase;
let config: Config;
let target: ReturnType<typeof createLocalTarget>;
let snapshotId: string;

function service() {
  return createBackupService({ db, dataDir, target, key: createBackupKey(backupKey), retention: 2 });
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-live-'));
  db = await openDatabase(dataDir);
  config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent', siteUrl: origin,
    githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret', backupKey,
  };
  const now = Date.now();
  db.prepare("INSERT INTO site_settings (key, value, updated_at) VALUES ('setup_complete', 'true', ?)").run(now);
  db.prepare('INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('20261203120000-res001', '20261203120000-note003', '恢复', '/恢复', now, now);
  const publicationId = randomUUID();
  db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, 'post', ?, ?, ?, ?)`).run(publicationId, '20261203120000-res001', 'rev-res', now, now);
  db.prepare('INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state) VALUES (?, ?, 1, ?, ?, ?, ?, ?)')
    .run('rev-res', publicationId, '恢复', '<p>恢复</p>', 'c'.repeat(64), now, 'active');
  db.prepare('INSERT INTO assets (hash, size, mime, storage_key, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(assetHash, assetBody.length, 'text/plain', assetStorageKey, now);
  db.prepare('INSERT INTO revision_assets (revision_id, asset_hash, logical_path) VALUES (?, ?, ?)')
    .run('rev-res', assetHash, 'files/res.txt');
  const assetPath = join(dataDir, assetStorageKey);
  await mkdir(join(assetPath, '..'), { recursive: true });
  await writeFile(assetPath, assetBody);
  target = createLocalTarget(join(dataDir, 'backups'));
  snapshotId = (await service().create()).id;
});

afterEach(async () => {
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('恢复到新目录后通过首页、文章、搜索、评论、权限自检', async () => {
  const restoreDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-restore-check-'));
  try {
    const result = await restoreSnapshot({ target, key: createBackupKey(backupKey), snapshotId, restoreDir });
    expect(result.assets).toBe(1);
    const checks = await verifyRestoredDataDir({ dataDir: restoreDir, config });
    expect(checks.filter((check) => !check.ok)).toEqual([]);
    expect(checks.map((check) => check.name))
      .toEqual(['初始化状态', '首页', '文章', '搜索', '评论', '权限', '插件发布关闭', '恢复模式标记']);
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }
});

it('旧备份能启动也要找出仍可用的旧分享、设备和管理授权，不输出访问凭据', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'siyuan-publish-restore-access-'));
  try {
    const now = Date.now();
    db.exec(`
      INSERT INTO devices(id,name,platform,token_hash,authorized_at) VALUES ('desktop','本机','Windows','private-token',1);
      INSERT INTO device_permissions(id,device_id,scope,token_hash,approved_at,expires_at)
        VALUES ('grant','desktop','stats','private-stats',1,2);
      INSERT INTO posts(publication_id,alias,status) SELECT id,'folder','active' FROM publications;
      UPDATE revisions SET has_body = 0;
      INSERT INTO publications(id,kind,document_id,created_at,updated_at) SELECT 'share','share',id,1,1 FROM documents;
      INSERT INTO shares(publication_id,short_id,visibility,burn_after_read,created_at) VALUES ('share','private-path','link',1,1);
    `);
    await restoreSnapshot({ target, key: createBackupKey(backupKey), snapshotId: (await service().create()).id, restoreDir: dir });
    expect((await verifyRestoredDataDir({ dataDir: dir, config })).filter(c => !c.ok)).toEqual([]);
    expect(compareRestoreAccess(dataDir, dir).ok).toBe(true);
    db.prepare("UPDATE shares SET burned_at = ? WHERE publication_id = 'share'").run(now);
    db.prepare("UPDATE devices SET revoked_at = ? WHERE id = 'desktop'").run(now);
    db.exec("INSERT INTO document_protection(document_id,paused,version,updated_at) VALUES ('draft',1,1,1)");
    const check = compareRestoreAccess(dataDir, dir);
    expect(check.ok).toBe(false);
    expect(check.detail).toMatch(/分享 1.*设备 1.*管理授权 1.*文档暂停 1/);
    expect(check.detail).not.toContain('private-');
    expect(db.prepare('SELECT burned_at FROM shares').pluck().get()).toBe(now);
    expect(compareRestoreAccess(join(dir, 'unavailable'), dir).ok).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('恢复目录必须位于在线数据目录之外', () => {
  expect(() => assertRestoreDestination(dataDir, dataDir)).toThrow('不能位于在线数据目录内');
  expect(() => assertRestoreDestination(dataDir, join(dataDir, 'restore'))).toThrow('不能位于在线数据目录内');
  expect(() => assertRestoreDestination(dataDir, join(dataDir, '..', 'restore-ok'))).not.toThrow();
});

it('篡改的备份块无法恢复', async () => {
  const blocks = await readdir(join(dataDir, 'backups', 'blocks'));
  await writeFile(join(dataDir, 'backups', 'blocks', blocks[0]!), Buffer.from('tampered'));
  const restoreDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-restore-bad-'));
  try {
    await expect(restoreSnapshot({ target, key: createBackupKey(backupKey), snapshotId, restoreDir })).rejects.toThrow();
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }
});

it('篡改的焚毁签名密钥块无法恢复', async () => {
  const key = await readFile(join(dataDir, burnSessionKeyFile));
  await writeFile(join(dataDir, 'backups', 'blocks', blockHash(key)), Buffer.from('tampered-key'));
  const restoreDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-restore-key-bad-'));
  try {
    await expect(restoreSnapshot({ target, key: createBackupKey(backupKey), snapshotId, restoreDir })).rejects.toThrow();
    // 校验失败时不能留下半份密钥文件。
    await expect(readFile(join(restoreDir, burnSessionKeyFile))).rejects.toThrow();
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }
});

it('旧备份没有焚毁签名密钥也能恢复，只是不会生成密钥文件', async () => {
  const key = createBackupKey(backupKey);
  const manifestKey = `snapshots/${snapshotId}.json`;
  // 模拟升级前的清单：没有 burnSessionKey 字段，恢复必须保持兼容。
  const manifest = JSON.parse(decryptBlock(key, await target.get(manifestKey)).toString('utf8'));
  delete manifest.burnSessionKey;
  await target.put(manifestKey, encryptBlock(key, Buffer.from(JSON.stringify(manifest))));

  const restoreDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-restore-legacy-'));
  try {
    await restoreSnapshot({ target, key, snapshotId, restoreDir });
    expect(await readdir(restoreDir)).not.toContain(burnSessionKeyFile);
    const restored = await openDatabase(restoreDir);
    try {
      expect(restored.prepare('SELECT COUNT(*) FROM publications').pluck().get()).toBe(1);
    } finally {
      restored.close();
    }
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }
});

it('恢复模式强制本机监听并关闭插件发布', async () => {
  const parsed = loadConfig({ RESTORE_MODE: 'true', HOST: '0.0.0.0' } as NodeJS.ProcessEnv);
  expect(parsed).toMatchObject({ restoreMode: true, host: '127.0.0.1' });
  expect(loadConfig({} as NodeJS.ProcessEnv).restoreMode).toBe(false);

  const restoreApp = buildApp({ config: { ...config, restoreMode: true }, db, setupToken: 'fixture-setup', logger: false });
  try {
    expect((await restoreApp.inject({ method: 'POST', url: '/api/auth/device/start', payload: {} })).statusCode).toBe(404);
    expect((await restoreApp.inject({ method: 'POST', url: '/api/publish/jobs' })).statusCode).toBe(404);
    for (const url of ['/api/publish/review', '/api/publish/review/image', '/api/publish/review/share', '/api/publish/preview']) {
      expect((await restoreApp.inject({ method: 'POST', url })).statusCode).toBe(404);
    }
    const health = await restoreApp.inject({ url: '/healthz' });
    expect(health.json()).toMatchObject({ status: 'ok', restoreMode: true });
    expect((await restoreApp.inject({ url: '/' })).headers['x-restore-mode']).toBe('1');
  } finally {
    await restoreApp.close();
  }

  const liveApp = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  try {
    // 正常实例上发布接口存在，只是缺少设备令牌。
    expect((await liveApp.inject({ method: 'POST', url: '/api/publish/jobs' })).statusCode).toBe(401);
    expect((await liveApp.inject({ url: '/healthz' })).json()).not.toHaveProperty('restoreMode');
  } finally {
    await liveApp.close();
  }
});

it('恢复出的数据库与附件内容一致', async () => {
  const restoreDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-restore-content-'));
  try {
    await restoreSnapshot({ target, key: createBackupKey(backupKey), snapshotId, restoreDir });
    expect(await readFile(join(restoreDir, assetStorageKey))).toEqual(assetBody);
    const restored = await openDatabase(restoreDir);
    try {
      expect(restored.prepare('SELECT COUNT(*) FROM publications').pluck().get()).toBe(1);
      expect(restored.prepare("SELECT value FROM site_settings WHERE key = 'setup_complete'").pluck().get()).toBe('true');
    } finally {
      restored.close();
    }
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }
});
