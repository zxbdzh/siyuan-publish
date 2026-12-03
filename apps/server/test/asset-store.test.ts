import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { createAssetStore } from '../src/asset-store.js';

const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ioAAAAASUVORK5CYII=', 'base64');
const hash = createHash('sha256').update(bytes).digest('hex');
const asset = { path: 'assets/a.png', hash, size: bytes.length, mime: 'image/png' };
let dataDir: string;
let source: string;
let db: AppDatabase;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-assets-'));
  db = await openDatabase(dataDir);
  source = join(dataDir, 'source.png');
  await writeFile(source, bytes);
});

afterEach(async () => {
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('两个发布版本引用同一资源，只保存一份内容', async () => {
  const store = createAssetStore(db, dataDir);
  const record = await store.put(source, asset);
  const second = await store.put(source, { ...asset, path: 'assets/another.png' });
  expect(second).toEqual(record);
  expect(record.storageKey).toBe(`assets/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`);
  expect(await readFile(join(dataDir, record.storageKey))).toEqual(bytes);
  expect(await readdir(join(dataDir, 'assets', hash.slice(0, 2), hash.slice(2, 4)))).toEqual([hash]);
  expect(db.prepare('SELECT COUNT(*) FROM assets').pluck().get()).toBe(1);

  const doc = '20261203120000-abcdefg';
  const publication = randomUUID();
  db.prepare('INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)').run(doc, doc, '合成', '/合成');
  db.prepare("INSERT INTO publications (id, kind, document_id, created_at, updated_at) VALUES (?, 'share', ?, 1, 1)").run(publication, doc);
  const revisions = [randomUUID(), randomUUID()];
  db.transaction(() => {
    for (const [i, revision] of revisions.entries()) {
      db.prepare("INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state) VALUES (?, ?, ?, '合成', '<p>合成</p>', ?, 1, 'active')").run(revision, publication, i + 1, hash);
      store.addReferences(revision, [{ ...asset, path: i === 0 ? asset.path : 'assets/another.png' }]);
    }
  })();
  const references = db.prepare('SELECT asset_hash AS hash, logical_path AS path FROM revision_assets ORDER BY logical_path');
  const expected = [{ hash, path: 'assets/a.png' }, { hash, path: 'assets/another.png' }];
  expect(references.all()).toEqual(expected);

  // 一组引用中有未入库资源时，之前插入的引用也必须回滚。
  expect(() => store.addReferences(revisions[0]!, [
    { ...asset, path: 'assets/extra.png' },
    { ...asset, path: 'assets/missing.png', hash: '0'.repeat(64) },
  ])).toThrow();
  expect(references.all()).toEqual(expected);
});

it('内容或大小不符时不登记资源，原始文件仍保留', async () => {
  const store = createAssetStore(db, dataDir);
  await expect(store.put(source, { ...asset, hash: '0'.repeat(64) })).rejects.toThrow();
  await expect(store.put(source, { ...asset, size: 1 })).rejects.toThrow();
  expect(db.prepare('SELECT COUNT(*) FROM assets').pluck().get()).toBe(0);
  expect(await readFile(source)).toEqual(bytes);
});

it('并发保存同一图片时只登记一份资源', async () => {
  const store = createAssetStore(db, dataDir);
  const results = await Promise.all([store.put(source, asset), store.put(source, asset)]);
  expect(results[0]).toEqual(results[1]);
  expect(db.prepare('SELECT COUNT(*) FROM assets').pluck().get()).toBe(1);
  expect(await readdir(join(dataDir, 'assets', hash.slice(0, 2), hash.slice(2, 4)))).toEqual([hash]);
});

it('元数据写入失败后能够重新登记已完整保存的文件', async () => {
  const store = createAssetStore(db, dataDir);
  db.exec("CREATE TRIGGER reject_asset BEFORE INSERT ON assets BEGIN SELECT RAISE(ABORT, 'test'); END;");
  await expect(store.put(source, asset)).rejects.toThrow();
  expect(db.prepare('SELECT COUNT(*) FROM assets').pluck().get()).toBe(0);
  db.exec('DROP TRIGGER reject_asset');
  expect(await store.put(source, asset)).toMatchObject({ hash, size: bytes.length });
  expect(db.prepare('SELECT COUNT(*) FROM assets').pluck().get()).toBe(1);
});
