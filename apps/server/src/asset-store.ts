import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { assetRefSchema, type AssetRef } from '@siyuan-publish/shared';
import type { AppDatabase } from './db.js';

export type StoredAsset = { hash: string; size: number; mime: string; storageKey: string };

/** 历史恢复和上传去重都要核对磁盘上的实际文件，不能只凭文件名或大小认定可用。 */
export async function validAsset(path: string, hash: string, size: number) {
  const digest = createHash('sha256');
  let received = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      received += chunk.length;
      if (received > size) return false;
      digest.update(chunk);
    }
    return received === size && digest.digest('hex') === hash;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** 按内容保存不可变资源；版本引用由调用方在版本提交事务内写入。 */
export function createAssetStore(db: AppDatabase, dataDir: string) {
  const find = db.prepare('SELECT hash, size, mime, storage_key AS storageKey FROM assets WHERE hash = ?');
  const insert = db.prepare(`INSERT INTO assets (hash, size, mime, storage_key, created_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(hash) DO NOTHING`);
  const reference = db.prepare('INSERT INTO revision_assets (revision_id, asset_hash, logical_path) VALUES (?, ?, ?)');

  async function put(source: string, declaration: AssetRef): Promise<StoredAsset> {
    const asset = assetRefSchema.parse(declaration);
    const { hash, size } = asset;
    const storageKey = `assets/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`;
    const destination = join(dataDir, storageKey);
    const folder = dirname(destination);
    await mkdir(folder, { recursive: true });
    const staging = await mkdtemp(join(folder, '.writing-'));
    const temporary = join(staging, 'content');
    try {
      const digest = createHash('sha256');
      let received = 0;
      await pipeline(createReadStream(source), new Transform({ transform(chunk: Buffer, _encoding, cb) {
        received += chunk.length;
        if (received > size) return cb(new Error('资源大小与清单不符。'));
        digest.update(chunk);
        cb(null, chunk);
      } }), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      if (received !== size || digest.digest('hex') !== hash) throw new Error('资源大小或摘要与清单不符。');

      // 同一文件系统内原子创建目标；并发写入不会覆盖其他已经完整保存的资源。
      try {
        await link(temporary, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!await validAsset(destination, hash, size)) throw new Error('资源库已有文件内容异常。');
      }

      insert.run(hash, size, asset.mime.toLowerCase(), storageKey, Date.now());
      const record = find.get(hash) as StoredAsset;
      if (record.size !== size || record.storageKey !== storageKey) throw new Error('资源库元数据不一致。');
      return record;
    } finally {
      // 即使数据库暂时写入失败，也不删除可能被并发任务引用的完整内容；后续可重试登记。
      await rm(staging, { recursive: true, force: true, maxRetries: 2 });
    }
  }

  function addReferences(revisionId: string, assets: readonly AssetRef[]): void {
    // 与外层事务兼容；单独调用也不会留下只写了一部分的引用。
    db.transaction(() => {
      const paths = new Set<string>();
      for (const declaration of assets) {
        const asset = assetRefSchema.parse(declaration);
        if (paths.has(asset.path)) throw new Error('版本资源路径重复。');
        paths.add(asset.path);
        const stored = find.get(asset.hash) as StoredAsset | undefined;
        if (!stored || stored.size !== asset.size) throw new Error('资源尚未正确入库。');
        reference.run(revisionId, asset.hash, asset.path);
      }
    })();
  }

  return { put, addReferences };
}
