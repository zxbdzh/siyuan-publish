import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../app.js';
import type { Config } from '../config.js';
import { openDatabase } from '../db.js';
import { seedSyntheticBlog } from '../perf/synthetic-blog.js';

// 用法：node dist/cli/perf.js [--posts 10000] [--data <目录>] [--keep] [--reuse] [--extended]
// 生成合成站点后按真实公开路由测量；生成物默认写临时目录，结束即删除（DESIGN 5.4）。

function value(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

const args = process.argv.slice(2);
const count = Number(value(args, '--posts') ?? 10_000);
if (!Number.isInteger(count) || count < 1) {
  console.error('--posts 必须是正整数。');
  process.exit(1);
}
const provided = value(args, '--data');
const reuse = args.includes('--reuse');
const extended = args.includes('--extended');
if (reuse && !provided) throw new Error('请用 --data 指定已有的合成数据目录。');
const bodyKb = Number(value(args, '--body-kb') ?? 2);
if (!Number.isFinite(bodyKb) || bodyKb <= 0) {
  console.error('--body-kb 必须是正数。');
  process.exit(1);
}
const dataDir = provided ? resolve(provided) : await mkdtemp(join(tmpdir(), 'siyuan-publish-perf-'));
const keep = args.includes('--keep') || provided !== undefined;
const round = (value: number) => Math.round(value * 10) / 10;

// 造数据不计入冷启动，避免把写入时间混进“重启后可浏览”。
const seedStart = performance.now();
const seedDb = await openDatabase(dataDir);
try {
  if (!reuse) seedSyntheticBlog({ db: seedDb, count, bodyBytes: Math.round(bodyKb * 1024) });
  else if (seedDb.prepare("SELECT COUNT(*) FROM posts WHERE alias LIKE 'bench-%'").pluck().get() !== count ||
    seedDb.prepare('SELECT COUNT(*) FROM posts').pluck().get() !== count) {
    throw new Error('合成站点篇数或标识不符，无法复用。');
  }
} finally {
  seedDb.close();
}
const seedMs = performance.now() - seedStart;
const databaseBytes = (await stat(join(dataDir, 'db.sqlite'))).size;

// 冷启动：重新打开数据库、构建应用，再依次访问首页、文章和搜索，模拟容器重启后的第一批请求。
const coldStartAt = performance.now();
const db = await openDatabase(dataDir);
const config: Config = {
  nodeEnv: 'test', host: '127.0.0.1', port: 0, dataDir, logLevel: 'silent',
  siteUrl: 'https://perf.example.test', githubClientId: 'bench', githubClientSecret: 'bench',
  publicTags: ['基准/*'],
};
const app = buildApp({ config, db, setupToken: 'perf-benchmark', logger: false });
const articleUrl = `/blog/bench-${Math.floor(count / 2)}`;
const searchUrl = `/search?q=${encodeURIComponent('合成正文')}`;
const coldRequests: Record<string, number> = {};
for (const [name, url] of Object.entries({ home: '/', article: articleUrl, search: searchUrl })) {
  const started = performance.now();
  const response = await app.inject({ url });
  coldRequests[name] = round(performance.now() - started);
  if (response.statusCode !== 200) throw new Error(`冷启动 ${name} 返回 HTTP ${response.statusCode}`);
}
const coldStartMs = performance.now() - coldStartAt;

async function timePage(url: string, runs = extended ? 20 : 5, visitor = 1) {
  const samples: number[] = [];
  for (let index = 0; index < runs; index += 1) {
    const started = performance.now();
    // 每种查询模拟一位独立读者，串行采样，每人少于每分钟 30 次。
    const response = await app.inject({ url, remoteAddress: '127.0.0.' + visitor });
    samples.push(performance.now() - started);
    if (response.statusCode !== 200) throw new Error(`${url} 返回 HTTP ${response.statusCode}`);
  }
  const firstFiveMaxMs = round(Math.max(...samples.slice(0, 5)));
  samples.sort((a, b) => a - b);
  return { p50Ms: round(samples[Math.floor(runs / 2)]!), p95Ms: round(samples[Math.ceil(runs * .95) - 1]!),
    firstFiveMaxMs, maxMs: round(samples[runs - 1]!), runs };
}

const pages = {
  home: await timePage('/'),
  article: await timePage(articleUrl),
  search: await timePage(searchUrl),
  ...(extended ? {
    single: await timePage('/search?q=' + encodeURIComponent('岸'), 20, 2),
    pair: await timePage('/search?q=' + encodeURIComponent('河岸'), 20, 3),
    phrase: await timePage('/search?q=' + encodeURIComponent('合成正文 5678'), 20, 4),
    absent: await timePage('/search?q=' + encodeURIComponent('玄武'), 20, 5),
  } : {}),
  tags: await timePage('/tags', 5),
  archive: await timePage('/archive', 5),
};

// 目标来自 DESIGN 17：冷启动 60 秒内可浏览，文章和搜索 2 秒内。
const targets = { coldStartMs: 60_000, articleMs: 2_000, searchMs: 2_000 };
const passed = coldStartMs <= targets.coldStartMs
  && pages.article.firstFiveMaxMs <= targets.articleMs && pages.search.firstFiveMaxMs <= targets.searchMs
  && (!extended || (pages.home.p95Ms <= 300 && pages.article.p95Ms <= 800 &&
    [pages.search, pages.single, pages.pair, pages.phrase, pages.absent].every(sample => sample && sample.p95Ms <= 1500)));

await app.close();
db.close();
if (!keep) await rm(dataDir, { recursive: true, force: true });

console.log(JSON.stringify({
  posts: count, bodyKb, seedMs: round(seedMs), databaseBytes, coldStartMs: round(coldStartMs),
  coldRequests, pages, targets, passed,
}, null, 2));
if (keep) console.error(`合成数据保留在：${dataDir}`);
if (!passed) {
  console.error('未达到 DESIGN 17 的性能目标，请记录偏差并检查索引或分页。');
  process.exit(1);
}
