import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AppDatabase } from '../db.js';
import { burnSessionKeyFile, loadOrCreateBurnSessionKey } from '../share-session-key.js';
import { blockHash, decryptBlock, encryptBlock } from './crypto.js';
import type { BackupTarget } from './targets.js';

/** 数据库按 SQLite 页大小切块，未变化的页在后续备份里可直接去重。 */
const DATABASE_CHUNK = 4096;
const DEFAULT_RETENTION = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export type SnapshotRow = {
  id: string;
  createdAt: number;
  manifestKey: string;
  size: number;
  encrypted: number;
  state: 'running' | 'complete' | 'failed';
  errorMessage: string | null;
  target: string;
  blockCount: number;
};

type BackupManifest = {
  version: 1;
  id: string;
  createdAt: number;
  database: string[];
  assets: Array<{ hash: string; storageKey: string }>;
  staticManifest: string | null;
  /** 焚毁签名密钥块的哈希；旧备份没有该字段，恢复时保持缺失。 */
  burnSessionKey?: string | null;
};

export class BackupBusyError extends Error {}

export type BackupServiceOptions = {
  db: AppDatabase;
  dataDir: string;
  target: BackupTarget;
  key: Buffer;
  retention?: number | undefined;
  maxBytes?: number | undefined;
  now?: (() => number) | undefined;
};

export type BackupService = ReturnType<typeof createBackupService>;

export function createBackupService(options: BackupServiceOptions) {
  const { db, dataDir, target, key } = options;
  const retention = options.retention ?? DEFAULT_RETENTION;
  const now = options.now ?? Date.now;
  const blockKey = (hash: string) => `blocks/${hash}`;
  const manifestKey = (id: string) => `snapshots/${id}.json`;
  const columns = `id, created_at AS createdAt, manifest_key AS manifestKey, size, encrypted, state,
    error_message AS errorMessage, target, block_count AS blockCount`;
  const insert = db.prepare(`INSERT INTO backup_snapshots (id, created_at, manifest_key, size, encrypted, state, target, block_count)
    VALUES (?, ?, ?, 0, 1, 'running', ?, 0)`);
  const complete = db.prepare("UPDATE backup_snapshots SET state = 'complete', size = ?, block_count = ? WHERE id = ?");
  const failed = db.prepare("UPDATE backup_snapshots SET state = 'failed', error_message = ? WHERE id = ?");
  const byTarget = db.prepare(`SELECT ${columns} FROM backup_snapshots WHERE target = ? ORDER BY created_at DESC`);
  const completeRows = db.prepare(`SELECT ${columns} FROM backup_snapshots
    WHERE target = ? AND state = 'complete' ORDER BY created_at DESC`);
  const removeRow = db.prepare('DELETE FROM backup_snapshots WHERE id = ?');
  const assetRows = db.prepare(`SELECT DISTINCT a.hash, a.storage_key AS storageKey
    FROM revision_assets ra JOIN assets a ON a.hash = ra.asset_hash`);
  // 单实例同时只允许一个备份；并发创建会互相清理对方的块。
  let creating = false;

  async function writeBlock(data: Buffer, written: Set<string>, sizes: Map<string, number>): Promise<string> {
    const hash = blockHash(data);
    if (written.has(hash)) return hash;
    const key = blockKey(hash);
    if (!(await target.has(key))) await target.put(key, encryptBlock(options.key, data));
    written.add(hash);
    sizes.set(hash, data.length);
    return hash;
  }

  async function prune(): Promise<void> {
    const rows = completeRows.all(target.name) as SnapshotRow[];
    const kept: SnapshotRow[] = [];
    let bytes = 0;
    for (const row of rows) {
      const overCount = kept.length >= retention;
      const overBytes = options.maxBytes !== undefined && bytes + row.size > options.maxBytes;
      // 空间上限优先于份数，但至少保留最近一份。
      if (kept.length > 0 && (overCount || overBytes)) {
        await target.delete(row.manifestKey);
        removeRow.run(row.id);
        continue;
      }
      kept.push(row);
      bytes += row.size;
    }
    // 清理不再被任何恢复点引用的块；读取失败时保留块，避免误删。
    try {
      const referenced = new Set<string>();
      for (const row of kept) {
        const manifest = JSON.parse(decryptBlock(key, await target.get(row.manifestKey)).toString('utf8')) as BackupManifest;
        for (const hash of manifest.database) referenced.add(hash);
        for (const asset of manifest.assets) referenced.add(asset.hash);
        if (manifest.staticManifest) referenced.add(manifest.staticManifest);
        // 恢复点引用的签名密钥块也必须保留，否则恢复后旧焚毁会话无法校验。
        if (manifest.burnSessionKey) referenced.add(manifest.burnSessionKey);
      }
      for (const stored of await target.list('blocks/')) {
        if (!referenced.has(stored.slice('blocks/'.length))) await target.delete(stored);
      }
    } catch {
      // 清单不可读时不清理孤儿块，等下一次备份再试。
    }
  }

  async function create(): Promise<SnapshotRow> {
    if (creating) throw new BackupBusyError('已有备份正在进行。');
    creating = true;
    const id = randomUUID();
    const createdAt = now();
    await mkdir(join(dataDir, 'backups'), { recursive: true });
    const staging = await mkdtemp(join(dataDir, 'backups', '.staging-'));
    const databaseFile = join(staging, 'db.sqlite');
    insert.run(id, createdAt, manifestKey(id), target.name);
    try {
      // better-sqlite3 的 backup 在 WAL 下给出一致快照，不会读到半写的事务。
      await db.backup(databaseFile);
      const database = await readFile(databaseFile);
      const written = new Set<string>();
      const sizes = new Map<string, number>();
      const blocks: string[] = [];
      for (let offset = 0; offset < database.length; offset += DATABASE_CHUNK) {
        blocks.push(await writeBlock(database.subarray(offset, offset + DATABASE_CHUNK), written, sizes));
      }
      const assets: BackupManifest['assets'] = [];
      for (const row of assetRows.all() as Array<{ hash: string; storageKey: string }>) {
        const data = await readFile(join(dataDir, row.storageKey));
        if (blockHash(data) !== row.hash) throw new Error(`资源内容与摘要不符：${row.storageKey}`);
        assets.push({ hash: await writeBlock(data, written, sizes), storageKey: row.storageKey });
      }
      let staticManifest: string | null = null;
      const staticPath = join(dataDir, 'static', 'manifest.json');
      if (existsSync(staticPath)) staticManifest = await writeBlock(await readFile(staticPath), written, sizes);
      // 密钥按原始 32 字节入块，和其他内容一样加密；跨重启的焚毁会话靠它恢复。
      const burnSessionKey = await writeBlock(loadOrCreateBurnSessionKey(dataDir), written, sizes);
      const manifest: BackupManifest = { version: 1, id, createdAt, database: blocks, assets, staticManifest,
        burnSessionKey };
      await target.put(manifestKey(id), encryptBlock(key, Buffer.from(JSON.stringify(manifest), 'utf8')));
      const size = [...sizes.values()].reduce((total, length) => total + length, 0);
      complete.run(size, written.size, id);
      await prune();
      return { id, createdAt, manifestKey: manifestKey(id), size, encrypted: 1, state: 'complete',
        errorMessage: null, target: target.name, blockCount: written.size };
    } catch (error) {
      failed.run(error instanceof Error ? error.message : String(error), id);
      throw error;
    } finally {
      await rm(staging, { recursive: true, force: true, maxRetries: 2 });
      creating = false;
    }
  }

  function list(): SnapshotRow[] {
    return byTarget.all(target.name) as SnapshotRow[];
  }

  /** 恢复只写目标目录，不碰正在运行的数据；切换由 M5-5 的隔离实例完成。 */
  async function restore(snapshotId: string, restoreDir: string) {
    return restoreSnapshot({ target, key, snapshotId, restoreDir });
  }

  /** 启动后每小时检查一次；距上次成功备份满 24 小时才执行。 */
  async function runScheduled(intervalMs = DAY_MS, onError?: (error: unknown) => void): Promise<SnapshotRow | undefined> {
    const latest = completeRows.get(target.name) as SnapshotRow | undefined;
    if (latest && now() - latest.createdAt < intervalMs) return undefined;
    try {
      return await create();
    } catch (error) {
      onError?.(error);
      return undefined;
    }
  }

  return { create, list, restore, prune, runScheduled };
}

function databaseSize(parts: readonly Buffer[]): number {
  return parts.reduce((total, part) => total + part.length, 0);
}

/**
 * 独立恢复函数：只依赖备份目标和密钥，不打开在线数据库。
 * 供恢复 CLI 在全新目录里重建数据，再由隔离实例启动核对（M5-5）。
 */
export async function restoreSnapshot(options: { target: BackupTarget; key: Buffer; snapshotId: string; restoreDir: string }) {
  const { target, key, snapshotId, restoreDir } = options;
  const manifestKey = `snapshots/${snapshotId}.json`;
  const blockKey = (hash: string) => `blocks/${hash}`;
  const manifest = JSON.parse(decryptBlock(key, await target.get(manifestKey)).toString('utf8')) as BackupManifest;
  if (manifest.version !== 1 || manifest.id !== snapshotId) throw new Error('备份清单无效。');
  const parts: Buffer[] = [];
  for (const hash of manifest.database) {
    const data = decryptBlock(key, await target.get(blockKey(hash)));
    if (blockHash(data) !== hash) throw new Error(`备份块校验失败：${hash}`);
    parts.push(data);
  }
  await mkdir(restoreDir, { recursive: true });
  await writeFile(join(restoreDir, 'db.sqlite'), Buffer.concat(parts));
  // 恢复目录不应继承在线库的 WAL 边车文件，否则 SQLite 会读到不完整的旧状态。
  await rm(join(restoreDir, 'db.sqlite-wal'), { force: true });
  await rm(join(restoreDir, 'db.sqlite-shm'), { force: true });
  for (const asset of manifest.assets) {
    const data = decryptBlock(key, await target.get(blockKey(asset.hash)));
    if (blockHash(data) !== asset.hash) throw new Error(`备份块校验失败：${asset.hash}`);
    const destination = join(restoreDir, asset.storageKey);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, data);
  }
  if (manifest.staticManifest) {
    const data = decryptBlock(key, await target.get(blockKey(manifest.staticManifest)));
    const destination = join(restoreDir, 'static', 'manifest.json');
    await mkdir(join(restoreDir, 'static'), { recursive: true });
    await writeFile(destination, data);
  }
  // 旧备份没有密钥字段：静默跳过，恢复出的实例首次启动时会生成新密钥，旧焚毁 cookie 随之失效。
  if (manifest.burnSessionKey) {
    const data = decryptBlock(key, await target.get(blockKey(manifest.burnSessionKey)));
    if (blockHash(data) !== manifest.burnSessionKey) throw new Error(`备份块校验失败：${manifest.burnSessionKey}`);
    if (data.length !== 32) throw new Error('备份中的焚毁签名密钥无效。');
    // 目标文件名固定为白名单项，不采用清单里的路径；密钥只给当前用户读写。
    const destination = join(restoreDir, burnSessionKeyFile);
    await writeFile(destination, data, { mode: 0o600 });
    if (process.platform !== 'win32') await chmod(destination, 0o600);
  }
  return { id: snapshotId, createdAt: manifest.createdAt, databaseSize: databaseSize(parts), assets: manifest.assets.length };
}
