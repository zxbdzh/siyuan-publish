import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { backlinkIds, collectBlocks, collectRefIds, refTargets, relatedIds, removeInteractions, saveInteractions } from '../src/interactions.js';

let dataDir: string;
let db: AppDatabase;
let seq = 0;

beforeEach(async () => {
  seq = 0;
  dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-refs-'));
  db = await openDatabase(dataDir);
});

afterEach(async () => {
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

const html = (body: string) => `<div class="protyle-wysiwyg">${body}</div>`;

type Seed = { title: string; html: string; tags?: string[]; status?: 'active' | 'withdrawn' };

function seed({ title, html: body, tags = [], status = 'active' }: Seed) {
  const n = ++seq;
  const docId = `2026120400000${n}-doc${String(n).padStart(4, '0')}`;
  const publicationId = `pub-${n}`;
  const revisionId = `rev-${n}`;
  db.prepare('INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)')
    .run(docId, 'notebook', title, `/${title}`);
  db.prepare("INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at) VALUES (?, 'post', ?, ?, 0, 0)")
    .run(publicationId, docId, revisionId);
  db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, summary, plain_text, state, created_at, has_body)
    VALUES (?, ?, 1, ?, ?, ?, ?, '', 'active', 0, 1)`).run(revisionId, publicationId, title, body, `d-${n}`, title);
  db.prepare(`INSERT INTO posts (publication_id, alias, status, discoverable, indexable, first_published_at, updated_at)
    VALUES (?, ?, ?, 1, 1, ?, ?)`).run(publicationId, `alias-${n}`, status, n, n);
  for (const tag of tags) {
    db.prepare('INSERT INTO tags (name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(tag);
    db.prepare('INSERT INTO post_tags (publication_id, tag_id) SELECT ?, id FROM tags WHERE name = ?').run(publicationId, tag);
  }
  const key = String(n);
  return { documentId: docId, publicationId, revisionId, key };
}

it('从正文收集块 ID 与截断后的文本', () => {
  const blocks = collectBlocks(html('<div data-node-id="b1"><p>第一段</p></div>'
    + '<div data-node-id="b2"><p>' + '长'.repeat(300) + '</p></div><p>没有 ID</p>'));
  expect(blocks).toEqual([
    { nodeId: 'b1', text: '第一段' },
    { nodeId: 'b2', text: '长'.repeat(200) },
  ]);
});

it('收集块引用与思源文档链接的目标，去掉重复和非法 ID', () => {
  const refs = collectRefIds(html('<span data-type="block-ref" data-ref-id="b1">引用</span>'
    + '<span data-type="block-ref" data-ref-id="b1">重复</span>'
    + '<a href="siyuan://blocks/20261204000000-abcdefg">链接</a>'
    + '<span data-type="block-ref" data-ref-id="坏 id">忽略</span>'));
  expect(refs.sort()).toEqual(['20261204000000-abcdefg', 'b1']);
});

it('写入后能查询反链，撤下的文章不返回', () => {
  const target = seed({ title: '被引用', html: '<div data-node-id="target-block"><p>目标段落</p></div>' });
  saveInteractions(db, target.publicationId, html('<div data-node-id="target-block"><p>目标段落</p></div>'));
  const quoting = seed({ title: '引用者', html: '<span data-type="block-ref" data-ref-id="target-block">引用</span>' });
  saveInteractions(db, quoting.publicationId, html('<span data-type="block-ref" data-ref-id="target-block">引用</span>'));
  const gone = seed({ title: '已撤下', html: '<span data-type="block-ref" data-ref-id="target-block">引用</span>', status: 'withdrawn' });
  saveInteractions(db, gone.publicationId, html('<span data-type="block-ref" data-ref-id="target-block">引用</span>'));

  expect(backlinkIds(db, target.publicationId)).toEqual([quoting.publicationId]);
});

it('重新保存会覆盖旧索引，移除后不再算反链', () => {
  const target = seed({ title: '目标', html: '<div data-node-id="b1"></div>' });
  const quoting = seed({ title: '引用者', html: '<span data-ref-id="b1">引用</span>' });
  saveInteractions(db, target.publicationId, html('<div data-node-id="b1"></div>'));
  saveInteractions(db, quoting.publicationId, html('<span data-ref-id="b1">引用</span>'));
  expect(backlinkIds(db, target.publicationId)).toEqual([quoting.publicationId]);

  saveInteractions(db, quoting.publicationId, html('<p>不再引用</p>'));
  expect(backlinkIds(db, target.publicationId)).toEqual([]);

  saveInteractions(db, quoting.publicationId, html('<span data-ref-id="b1">引用</span>'));
  removeInteractions(db, quoting.publicationId);
  expect(backlinkIds(db, target.publicationId)).toEqual([]);
});

it('相关文章按共享标签数量排序', () => {
  const base = seed({ title: '基准', html: '<p>x</p>', tags: ['公开', '前端', '数据库'] });
  const two = seed({ title: '两标签', html: '<p>x</p>', tags: ['公开', '前端', '数据库'] });
  const one = seed({ title: '一标签', html: '<p>x</p>', tags: ['公开', '前端'] });
  seed({ title: '无标签', html: '<p>x</p>', tags: ['公开'] });

  const related = relatedIds(db, base.publicationId);
  expect([...related.keys()]).toEqual([two.publicationId, one.publicationId]);
  expect(related.get(two.publicationId)).toBe(3);
  expect(related.get(one.publicationId)).toBe(2);
});

it('按引用目标返回所属文章和块文本，撤下文章不返回', () => {
  const target = seed({ title: '目标文章', html: '<div data-node-id="b9"><p>可预览的段落</p></div>' });
  saveInteractions(db, target.publicationId, html('<div data-node-id="b9"><p>可预览的段落</p></div>'));
  const gone = seed({ title: '撤下文章', html: '<div data-node-id="b8"><p>不可见</p></div>', status: 'withdrawn' });
  saveInteractions(db, gone.publicationId, html('<div data-node-id="b8"><p>不可见</p></div>'));

  const previews = refTargets(db, ['b9', 'b8', 'unknown']);
  expect(previews.get('b9')).toEqual({ publicationId: target.publicationId, alias: 'alias-1', title: '目标文章', text: '可预览的段落' });
  expect(previews.has('b8')).toBe(false);
  expect(previews.has('unknown')).toBe(false);
});
