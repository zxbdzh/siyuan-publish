import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { checkDynamicScope, saveDynamicScope } from '../src/publish/dynamic-scope.js';

let dir: string;
let db: AppDatabase;
const scope = [{ blockId: '20261208120000-block01', kind: 'av' as const, sourceId: '20261208120000-av00001',
  viewId: '20261208120000-view001', rowIds: ['row-one', 'row-two'], fieldIds: ['name', 'price'],
  sourceIds: ['20261208120000-source1'] }];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'siyuan-dynamic-scope-'));
  db = await openDatabase(dir);
  db.prepare("INSERT INTO documents (id, notebook_id, title, hpath, source_updated_at, created_at, updated_at) VALUES ('doc', 'box', '动态文章', '/动态文章', 0, 0, 0)").run();
  db.prepare("INSERT INTO publications (id, kind, document_id, created_at, updated_at) VALUES ('pub', 'post', 'doc', 0, 0)").run();
  db.prepare("INSERT INTO revisions (id, publication_id, seq, title, html, digest, source_updated_at, created_at, state) VALUES ('rev', 'pub', 1, '动态文章', '<p>旧版</p>', 'digest', 0, 0, 'active')").run();
});
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });

it('没有人工确认的范围时，动态内容必须等待确认', () => {
  expect(checkDynamicScope(db, null, scope)).toBe('DYNAMIC_SCOPE_EXPANDED');
  expect(checkDynamicScope(db, 'rev', scope)).toBe('DYNAMIC_SCOPE_EXPANDED');
  expect(checkDynamicScope(db, null, [])).toBeUndefined();
});

it('值变化与行删除沿用人工确认范围，已确认行恢复后仍可更新', () => {
  saveDynamicScope(db, 'rev', scope);
  expect(checkDynamicScope(db, 'rev', scope)).toBeUndefined();
  const reduced = [{ ...scope[0]!, rowIds: ['row-one'], sourceIds: [] }];
  expect(checkDynamicScope(db, 'rev', reduced)).toBeUndefined();
  // 自动版本复制原确认范围，不能把一次筛选后的子集当成新的人工确认。
  db.prepare("INSERT INTO revisions (id, publication_id, seq, title, html, digest, source_updated_at, created_at, state) VALUES ('next', 'pub', 2, '动态文章', '<p>新版</p>', 'digest2', 0, 1, 'active')").run();
  saveDynamicScope(db, 'next', reduced, 'rev');
  expect(checkDynamicScope(db, 'next', scope)).toBeUndefined();
});

it.each([
  { rowIds: ['row-one', 'row-two', 'new-row'] },
  { fieldIds: ['name', 'price', 'new-field'] },
  { sourceIds: ['20261208120000-source2'] },
  { sourceId: '20261208120000-av00002' },
  { viewId: '20261208120000-view002' },
  { blockId: '20261208120000-block02' },
])('新行、字段、来源或视图扩大范围时阻止整篇：%j', (change) => {
  saveDynamicScope(db, 'rev', scope);
  expect(checkDynamicScope(db, 'rev', [{ ...scope[0]!, ...change }])).toBe('DYNAMIC_SCOPE_EXPANDED');
});

it('多个区域只要一个新增来源就整篇等待确认；重新手动确认可放行', () => {
  saveDynamicScope(db, 'rev', scope);
  const expanded = [...scope, { ...scope[0]!, kind: 'query' as const, blockId: '20261208120000-query01' }];
  expect(checkDynamicScope(db, 'rev', expanded)).toBe('DYNAMIC_SCOPE_EXPANDED');
  saveDynamicScope(db, 'rev', expanded);
  expect(checkDynamicScope(db, 'rev', expanded)).toBeUndefined();
});
