import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { saveSearchIndex } from '../src/search/index.js';

const notebookId = '20261203120000-search1';
let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let seq = 0;

beforeEach(async () => {
  seq = 0;
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-search-'));
  db = await openDatabase(dataDir);
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
    siteUrl: 'https://publish.example.test', githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
    publicTags: ['公开/*'],
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'fixture-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  db.prepare(`INSERT INTO blog_roots (id, notebook_id, path, nav_name, sort_order, enabled, created_at, updated_at)
    VALUES ('root', ?, '/', '技术笔记', 0, 1, 0, 0)`).run(notebookId);
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

type Seed = { alias: string; title: string; text: string; summary?: string; tags?: string[];
  status?: 'active' | 'withdrawn' | 'draft'; kind?: 'post' | 'share'; discoverable?: number };

/** 直接写库，模拟已发布文章；索引写入走与发布事务相同的函数。 */
function seed({ alias, title, text, summary, tags = [], status = 'active', kind = 'post', discoverable = 1 }: Seed) {
  const n = ++seq;
  const docId = `2026010100000${n}-abcd${String(n).padStart(3, '0')}`;
  const pubId = `pub-${n}`;
  const revId = `rev-${n}`;
  db.prepare(`INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, 0)`).run(docId, notebookId, title, `/${title}`);
  db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, 0)`).run(pubId, kind, docId, revId);
  db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, summary, plain_text, state, created_at)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'active', 0)`).run(revId, pubId, title, '<p>x</p>', `d${n}`, summary ?? null, text);
  db.prepare(`INSERT INTO posts (publication_id, alias, status, discoverable, indexable, first_published_at, updated_at)
    VALUES (?, ?, ?, ?, 1, ?, ?)`).run(pubId, alias, status, discoverable, n, n);
  for (const tag of tags) {
    db.prepare('INSERT INTO tags (name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(tag);
    db.prepare('INSERT INTO post_tags (publication_id, tag_id) SELECT ?, id FROM tags WHERE name = ?').run(pubId, tag);
  }
  saveSearchIndex(db, { publicationId: pubId, title, text, tags });
}

const search = (q: string) => app.inject(`/search?q=${encodeURIComponent(q)}`);

it('三个汉字及以上走全文索引，命中标题和正文', async () => {
  seed({ alias: 'publish-flow', title: '思源发布流程', text: '服务端清洗正文并生成阅读页。' });
  seed({ alias: 'other', title: '无关文章', text: '这里只谈天气。' });
  const res = await search('思源发布');
  expect(res.statusCode).toBe(200);
  expect(res.body).toContain('思源发布流程');
  expect(res.headers['content-security-policy']).toContain("form-action 'self'");
  expect(res.body).not.toContain('无关文章');
});

it('正文里的关键词也能搜到，并给出命中片段', async () => {
  seed({ alias: 'body-hit', title: '一篇普通的文章', text: '上线前需要检查权限过滤是否生效。' });
  const res = await search('权限过滤');
  expect(res.body).toContain('一篇普通的文章');
  expect(res.body).toContain('权限过滤');
});

it('两个字符走 LIKE 兜底', async () => {
  seed({ alias: 'short', title: '搜索', text: '两个字也要能查。' });
  const res = await search('搜索');
  expect(res.statusCode).toBe(200);
  expect(res.body).toContain('两个字也要能查');
});

it('已撤下、草稿和普通分享不进入搜索结果', async () => {
  seed({ alias: 'gone', title: '撤下的关键词文章', text: '撤下关键词内容', status: 'withdrawn' });
  seed({ alias: 'draft', title: '草稿关键词文章', text: '草稿关键词内容', status: 'draft' });
  seed({ alias: 'share', title: '分享关键词文章', text: '分享关键词内容', kind: 'share' });
  const res = await search('关键词');
  expect(res.statusCode).toBe(200);
  expect(res.body).not.toContain('撤下的关键词文章');
  expect(res.body).not.toContain('草稿关键词文章');
  expect(res.body).not.toContain('分享关键词文章');
  expect(res.body).toContain('没有找到');
});

it('未公开发现的文章不出现在搜索里', async () => {
  seed({ alias: 'hidden', title: '隐藏关键词文章', text: '隐藏关键词内容', discoverable: 0 });
  const res = await search('关键词');
  expect(res.body).not.toContain('隐藏关键词文章');
});

it('百分号、下划线等特殊字符不会当成通配符', async () => {
  seed({ alias: 'plain', title: '普通文章', text: '没有百分号的正文。' });
  seed({ alias: 'percent', title: '折扣 100% 文章', text: '含有百分号的内容。' });
  const res = await search('100%');
  expect(res.statusCode).toBe(200);
  expect(res.body).toContain('折扣 100% 文章');
  expect(res.body).not.toContain('普通文章');
});

it.each(['岸', '河岸', '漫步河岸'])('跳过前 55 篇不可发现的文档，按页返回全部可见命中 %s', async q => {
  for (let n = 0; n < 80; n++) seed({ alias: 'item-' + n, title: '文章' + n, text: '漫步河岸', discoverable: n < 25 ? 1 : 0 });
  const first = await search(q);
  const href = first.body.match(/rel="next" href="([^"]+)"/)?.[1];
  expect(href).toBeTruthy();
  const second = await app.inject(href!.replaceAll('&amp;', '&'));
  const links = (html: string) => [...html.matchAll(/href="\/blog\/item-(\d+)"/g)].map(m => Number(m[1]));
  expect(links(first.body)).toHaveLength(20);
  expect([...links(first.body), ...links(second.body)].sort((a,b) => a-b)).toEqual(Array.from({ length: 25 }, (_, i) => i));
  db.prepare('UPDATE blog_roots SET enabled = 0').run();
  expect(links((await app.inject(href!.replaceAll('&amp;', '&'))).body)).toHaveLength(0);
  expect((await app.inject('/blog/item-0')).statusCode).toBe(404);
  expect((await app.inject('/')).body).not.toContain('item-');
});

it('搜索标签只匹配允许公开的名称，查询参数重复不会触发异常', async () => {
  seed({ alias: 'public', title: '读书随笔', text: '正文', tags: ['特别机密', '公开/读后感'] });
  for (const query of ['机密', '特别机密']) expect((await search(query)).body).not.toContain('读书随笔');
  for (const query of ['读后', '读后感']) expect((await search(query)).body).toContain('读书随笔');
  expect((await app.inject('/search?q=a&q=b')).statusCode).toBeLessThan(500);
});
it('同一来源搜索过于频繁时返回 429', async () => {
  // 搜索走全文索引并逐条回查可见性，按来源限流防止匿名请求把整站拖慢。
  for (let i = 0; i < 30; i++) expect((await search('限流')).statusCode).toBe(200);
  const limited = await search('限流');
  expect(limited.statusCode).toBe(429);
  expect(limited.body).toContain('搜索请求过于频繁');
});
