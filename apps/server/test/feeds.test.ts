import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';

const notebookId = '20261203120000-feed01';
const site = 'https://blog.example.test';
let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let seq = 0;

beforeEach(async () => {
  seq = 0;
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-feed-'));
  db = await openDatabase(dataDir);
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
    siteUrl: site, siteName: '测试站点', siteDescription: '合成站点介绍',
    githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret', publicTags: [],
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

type Seed = { alias: string; title: string; summary?: string; status?: 'active' | 'withdrawn' | 'draft';
  kind?: 'post' | 'share'; indexable?: number };

function seed({ alias, title, summary, status = 'active', kind = 'post', indexable = 1 }: Seed) {
  const n = ++seq;
  const docId = `2026010100000${n}-feed${String(n).padStart(3, '0')}`;
  db.prepare(`INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, 0)`).run(docId, notebookId, title, `/${title}`);
  db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, 0)`).run(`pub-${n}`, kind, docId, `rev-${n}`);
  db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, summary, plain_text, state, created_at)
    VALUES (?, ?, 1, ?, '<p>x</p>', ?, ?, '正文', 'active', 0)`).run(`rev-${n}`, `pub-${n}`, title, `d${n}`, summary ?? null);
  db.prepare(`INSERT INTO posts (publication_id, alias, status, discoverable, indexable, first_published_at, updated_at)
    VALUES (?, ?, ?, 1, ?, ?, ?)`).run(`pub-${n}`, alias, status, indexable, n, n);
}

it('RSS 与 Atom 只包含可收录的公开文章，输出摘要和链接而不是正文', async () => {
  seed({ alias: 'keep', title: '保留文章', summary: '一段摘要' });
  seed({ alias: 'noindex', title: '不收录文章', indexable: 0 });
  seed({ alias: 'gone', title: '撤下文章', status: 'withdrawn' });
  seed({ alias: 'share', title: '分享文章', kind: 'share' });

  const rss = await app.inject('/feed.xml');
  expect(rss.statusCode).toBe(200);
  expect(rss.headers['content-type']).toContain('application/rss+xml');
  expect(rss.body).toContain('保留文章');
  expect(rss.body).toContain(`${site}/blog/keep`);
  expect(rss.body).toContain('一段摘要');
  expect(rss.body).not.toContain('不收录文章');
  expect(rss.body).not.toContain('撤下文章');
  expect(rss.body).not.toContain('分享文章');
  // 订阅源不输出完整正文（D131）。
  expect(rss.body).not.toContain('<p>x</p>');

  const atom = await app.inject('/atom.xml');
  expect(atom.statusCode).toBe(200);
  expect(atom.headers['content-type']).toContain('application/atom+xml');
  expect(atom.body).toContain('保留文章');
  expect(atom.body).not.toContain('撤下文章');
});

it('sitemap 包含首页和可收录文章，robots 声明 sitemap 地址', async () => {
  seed({ alias: 'keep', title: '保留文章' });
  seed({ alias: 'noindex', title: '不收录文章', indexable: 0 });

  const sitemap = await app.inject('/sitemap.xml');
  expect(sitemap.statusCode).toBe(200);
  expect(sitemap.body).toContain(`<loc>${site}/</loc>`);
  expect(sitemap.body).toContain(`<loc>${site}/blog/keep</loc>`);
  expect(sitemap.body).not.toContain('/blog/noindex');

  const robots = await app.inject('/robots.txt');
  expect(robots.statusCode).toBe(200);
  expect(robots.body).toContain('Disallow: /admin');
  expect(robots.body).toContain('Disallow: /api');
  expect(robots.body).toContain(`Sitemap: ${site}/sitemap.xml`);
});

it('标题里的 XML 特殊字符会被转义', async () => {
  seed({ alias: 'escape', title: 'A & B <C>', summary: '引号 "和" 单引号 \'' });
  const rss = await app.inject('/feed.xml');
  expect(rss.body).toContain('A &amp; B &lt;C&gt;');
  expect(rss.body).not.toContain('A & B <C>');
});

it('没有文章时订阅源和 sitemap 仍是合法 XML', async () => {
  const rss = await app.inject('/feed.xml');
  expect(rss.statusCode).toBe(200);
  expect(rss.body).toContain('<channel>');
  expect(rss.body).not.toContain('<item>');

  const sitemap = await app.inject('/sitemap.xml');
  expect(sitemap.statusCode).toBe(200);
  expect(sitemap.body).toContain(`<loc>${site}/</loc>`);
});
