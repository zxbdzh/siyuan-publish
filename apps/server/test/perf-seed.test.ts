import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { seedSyntheticBlog } from '../src/perf/synthetic-blog.js';

let dataDir: string;
let db: AppDatabase;
let config: Config;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-perf-seed-'));
  db = await openDatabase(dataDir);
  db.prepare("INSERT INTO site_settings (key, value, updated_at) VALUES ('setup_complete', 'true', ?)").run(Date.now());
  config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
    siteUrl: 'https://perf.example.test', githubClientId: 'bench', githubClientSecret: 'bench',
    publicTags: ['基准/*'],
  };
});

afterEach(async () => {
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('合成文章可以走真实的首页、文章、搜索、标签和归档查询', async () => {
  const seeded = seedSyntheticBlog({ db, count: 120 });
  expect(db.prepare('SELECT COUNT(*) FROM posts').pluck().get()).toBe(120);
  expect(db.prepare('SELECT COUNT(*) FROM revisions').pluck().get()).toBe(120);
  expect(db.prepare('SELECT COUNT(*) FROM post_fts').pluck().get()).toBe(120);
  expect(db.prepare('SELECT COUNT(*) FROM blog_roots').pluck().get()).toBe(1);
  expect(seeded.notebookId).toBe('20260101000000-bench01');

  const app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  try {
    const home = await app.inject({ url: '/' });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('基准文章 119');

    const article = await app.inject({ url: '/blog/bench-60' });
    expect(article.statusCode).toBe(200);
    expect(article.body).toContain('基准文章 60：');

    // 3 字以上走 FTS；1 万篇时这是最重的一条公开查询。
    const search = await app.inject({ url: `/search?q=${encodeURIComponent('合成正文')}` });
    expect(search.statusCode).toBe(200);
    expect(search.body).toContain('找到');

    expect((await app.inject({ url: '/tags' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/archive' })).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});
