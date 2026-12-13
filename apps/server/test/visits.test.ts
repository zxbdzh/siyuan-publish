import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';
import { pruneVisits } from '../src/http/visits.js';

const origin = 'https://publish.example.test';
const today = new Date().toISOString().slice(0, 10);

let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let session: string;

function visit(payload: Record<string, unknown>, headers: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url: '/api/visits', payload, headers });
}

function asAuthor(url: string) {
  return app.inject({ url, headers: { cookie: ['__Host-siyuan-session', session].join('=') } });
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-visits-'));
  db = await openDatabase(dataDir);
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent', siteUrl: origin,
    githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'fixture-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  db.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '1001', 'author', ?)")
    .run(Date.now());
  session = randomToken();
  db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), hashToken(session), Date.now(), Date.now() + 60_000, Date.now());
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('同一访客同一天同一路径只记一次，不同路径分别累计', async () => {
  expect((await visit({ path: '/blog/hello' })).statusCode).toBe(204);
  expect((await visit({ path: '/blog/hello' })).statusCode).toBe(204);
  expect((await visit({ path: '/' })).statusCode).toBe(204);

  const stats = (await asAuthor('/api/stats')).json().data;
  expect(stats.total).toBe(2);
  expect(stats.series).toEqual([{ day: today, count: 2 }]);
  expect(stats.paths).toEqual(expect.arrayContaining([
    { path: '/blog/hello', count: 1 },
    { path: '/', count: 1 },
  ]));
});

it('只保存来源域名和设备类别，站内来源不记录', async () => {
  await visit({ path: '/blog/hello', referrer: 'https://news.example.org/posts/1?from=rss' }, {
    'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148',
  });
  await visit({ path: '/blog/other', referrer: `${origin}/blog/hello` });

  const stats = (await asAuthor('/api/stats')).json().data;
  expect(stats.referrers).toEqual([{ host: 'news.example.org', count: 1 }]);
  expect(stats.devices).toEqual(expect.arrayContaining([
    { deviceClass: 'mobile', count: 1 },
    { deviceClass: 'desktop', count: 1 },
  ]));
});

it('博客改名与资料集切篇按同一去向去重，统计中不保留分享凭据或私有备注', async () => {
  const post = randomUUID(), share = randomUUID(), key = 'a'.repeat(22);
  db.exec(`INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at) VALUES ('d','n','手册','/',1,1);
    INSERT INTO publications (id,kind,document_id,current_revision_id,created_at,updated_at)
      VALUES ('${post}','post','d','r',1,1), ('${share}','share','d','s',1,1);
    INSERT INTO revisions (id,publication_id,seq,title,html,digest,created_at,state)
      VALUES ('r','${post}',1,'公开版','正文','a',1,'active'),('s','${share}',1,'团队版','正文','b',1,'active');
    INSERT INTO posts (publication_id,alias,status) VALUES ('${post}','山野','active');
    INSERT INTO shares (publication_id,short_id,visibility,created_at) VALUES ('${share}','${key}','link',1);
    INSERT INTO share_workflows(publication_id,remark,updated_at) VALUES ('${share}','私有备注',1);`);
  await visit({ path: '/blog/' + encodeURIComponent('山野') });
  db.prepare('INSERT INTO post_aliases(alias,publication_id,created_at) VALUES (?,?,1)').run('山野',post);
  db.prepare("UPDATE posts SET alias = 'guide'").run();
  await visit({ path: '/blog/guide' });
  await visit({ path: '/blog/山野' });
  await visit({ path: '/p/' + key + '?doc=other' });
  await visit({ path: '/p/' + key });
  await visit({ path: '/p/' + 'x'.repeat(22) });
  const stats = await asAuthor('/api/stats');
  expect(stats.json().data.total).toBe(2);
  expect(stats.json().data.destinations).toEqual(expect.arrayContaining([
    { publicationId: post, title: '公开版', kind: 'post', count: 1 }, { publicationId: share, title: '团队版', kind: 'share', count: 1 },
  ]));
  expect(stats.body).not.toContain(key);
  expect(stats.body).not.toContain('私有备注');
  expect(db.prepare('SELECT path FROM visits_daily').pluck().all()).toEqual(expect.arrayContaining(['@' + post, '@' + share]));
  const selected = (await asAuthor('/api/stats?publicationId=' + share)).json().data;
  expect(selected.total).toBe(1);
  expect(selected.destinations).toHaveLength(1);
  expect(selected.devices).toEqual([{ deviceClass: 'desktop', count: 1 }]);
  expect((await asAuthor('/api/stats?publicationId=bad')).statusCode).toBe(400);
});
it('机器人、预取、作者会话和已授权设备都不计入统计', async () => {
  expect((await visit({ path: '/blog/hello' }, { 'user-agent': 'Googlebot/2.1' })).statusCode).toBe(204);
  expect((await visit({ path: '/blog/hello' }, { 'sec-purpose': 'prefetch' })).statusCode).toBe(204);
  expect((await visit({ path: '/blog/hello' }, {
    cookie: ['__Host-siyuan-session', session].join('='),
  })).statusCode).toBe(204);
  const token = randomToken();
  db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), '合成设备', 'test', hashToken(token), Date.now());
  expect((await visit({ path: '/blog/hello' }, { authorization: `Bearer ${token}` })).statusCode).toBe(204);

  expect((await asAuthor('/api/stats')).json().data.total).toBe(0);
});

it('拒绝非法路径，统计接口要求作者登录', async () => {
  expect((await visit({ path: 'https://evil.example/x' })).statusCode).toBe(400);
  expect((await visit({ path: '/blog/../secret' })).statusCode).toBe(400);
  expect((await visit({ path: '/blog//double' })).statusCode).toBe(400);
  expect((await app.inject({ url: '/api/stats' })).statusCode).toBe(401);

  const stats = (await asAuthor('/api/stats?days=7')).json().data;
  expect(stats).toMatchObject({ days: 7, total: 0, series: [] });
});

it('清理超过保留期的聚合行，保留期内的数据不受影响', async () => {
  await visit({ path: '/blog/hello' });
  db.prepare('INSERT INTO visits_daily (day, path, referrer_host, device_class, count) VALUES (?, ?, ?, ?, ?)')
    .run('2000-01-01', '/blog/old', '', 'desktop', 5);

  expect(pruneVisits(db, 90)).toBe(1);
  expect((await asAuthor('/api/stats')).json().data.total).toBe(1);
});
