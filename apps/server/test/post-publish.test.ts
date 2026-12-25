import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { load } from 'cheerio';
import { AUTO_POST_PROTOCOL_VERSION, publishManifestSchema, type PublishManifest } from '@siyuan-publish/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';

const api = '/api/publish/jobs';
const notebookId = '20261203120000-book001';
const rootId = '20261203120000-root001';
const childId = '20261203120000-chld001';
const grandId = '20261203120000-grand01';
const outsideId = '20261203120000-other01';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const html = (text: string) => Buffer.from(`<p>${text}</p>`);

let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let device: ReturnType<typeof addDevice>;

function addDevice() {
  const id = randomUUID();
  const token = randomToken();
  db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, '合成设备', 'test', hashToken(token), Date.now());
  return { id, authorization: `Bearer ${token}` };
}

type Doc = { id: string; title: string; hpath: string; text: string; treePath?: string;
  siblingOrder?: number; summary?: string; tags?: string[]; alias?: string; body?: string; sourceUpdatedAt?: number;
  assets?: { path: string; hash: string; size: number; mime: string }[]; titleImage?: string };

function manifest(docs: readonly Doc[], overrides: Partial<{ jobId: string; rootPath: string; treePath: string;
  documentId: string; baseRevisionId: string | null; scope: 'doc' }> = {}) {
  return {
    protocol: 1, jobId: overrides.jobId ?? randomUUID(), deviceId: device.id, deviceEpoch: 0, kind: 'post',
    target: { documentId: overrides.documentId ?? rootId, notebookId, scope: overrides.scope ?? (overrides.treePath === '/' ? 'notebook' : 'tree'),
      rootPath: overrides.rootPath ?? '/技术笔记', treePath: overrides.treePath },
    baseRevisionId: overrides.baseRevisionId ?? null, sourceUpdatedAt: 1000,
    documents: docs.map((doc) => {
      const body = bodyById.get(doc.id) ?? html(doc.text);
      return { documentId: doc.id, title: doc.title, hpath: doc.hpath, htmlPath: `docs/${doc.id}.html`,
        treePath: doc.treePath, siblingOrder: doc.siblingOrder, summary: doc.summary, tags: doc.tags, alias: doc.alias,
        titleImage: doc.titleImage,
        digest: digest(body), assets: doc.assets ?? [], sourceUpdatedAt: doc.sourceUpdatedAt ?? 1000 };
    }),
  };
}

function upload(manifestValue: ReturnType<typeof manifest> | PublishManifest, previewEpoch?: number, noWithdraw = false,
  extraFiles: readonly { path: string; body: Buffer; type?: string }[] = []) {
  const boundary = `publish-test-${randomUUID()}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${JSON.stringify(manifestValue)}\r\n`),
    ...manifestValue.documents.flatMap((doc) => [
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${doc.htmlPath}"\r\nContent-Type: text/html\r\n\r\n`),
      bodyById.get(doc.documentId) ?? html(textById.get(doc.documentId) ?? '正文'), Buffer.from('\r\n'),
    ]),
    ...extraFiles.flatMap((file) => [
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.path}"\r\n`
        + `Content-Type: ${file.type ?? 'application/octet-stream'}\r\n\r\n`),
      file.body, Buffer.from('\r\n'),
    ]),
    Buffer.from(`--${boundary}--\r\n`),
  ]);
  const query = new URLSearchParams();
  if (previewEpoch !== undefined) query.set('previewEpoch', String(previewEpoch));
  if (noWithdraw) query.set('withdraw', '0');
  const search = query.toString();
  return app.inject({ method: 'POST', url: search ? `${api}?${search}` : api, headers: {
    'content-type': `multipart/form-data; boundary=${boundary}`, authorization: device.authorization,
  }, payload });
}

const textById = new Map<string, string>();
const bodyById = new Map<string, Buffer>();

/** 阅读页外壳需要主题清单；这里直接写入最小的导入结果。 */
async function seedStatic() {
  await mkdir(join(dataDir, 'static/base/abc12345'), { recursive: true });
  await writeFile(join(dataDir, 'static/base/abc12345/base.css'), 'body{}');
  for (const name of ['daylight', 'midnight']) {
    await mkdir(join(dataDir, `static/themes/${name}/abc12345`), { recursive: true });
    await writeFile(join(dataDir, `static/themes/${name}/abc12345/theme.css`), ':root{}');
  }
  await writeFile(join(dataDir, 'static/manifest.json'), JSON.stringify({
    base: 'base/abc12345/base.css',
    themes: {
      daylight: { url: 'themes/daylight/abc12345/theme.css', modes: ['light'] },
      midnight: { url: 'themes/midnight/abc12345/theme.css', modes: ['dark'] },
    },
    vendor: {
      katex: 'vendor/katex/abc12345/katex.min.css',
      highlight: 'vendor/highlight/abc12345/highlight.min.js',
      mermaid: 'vendor/mermaid/abc12345/mermaid.min.js',
    },
  }));
}

beforeEach(async () => {
  textById.clear();
  bodyById.clear();
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-post-'));
  await seedStatic();
  db = await openDatabase(dataDir);
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
    siteUrl: 'https://publish.example.test', githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
    siteDescription: '合成 <站点> 介绍', authorName: '署名作者', homeDocumentId: grandId, publicTags: ['公开', '笔记/*'],
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'fixture-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  device = addDevice();
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function finished(id: string) {
  let data;
  for (let attempt = 0; attempt < 200; attempt++) {
    const response = await app.inject({ url: `${api}/${id}`, headers: { authorization: device.authorization } });
    expect(response.statusCode).toBe(200);
    data = response.json().data;
    if (!['queued', 'running'].includes(data.state)) return data;
    await delay(20);
  }
  throw new Error(`任务未结束：${JSON.stringify(data)}`);
}

const docs: Doc[] = [
  { id: rootId, title: '技术笔记', hpath: '/技术笔记', text: '根文档' },
  { id: childId, title: '第一章', hpath: '/技术笔记/第一章', text: '第一章正文' },
  { id: grandId, title: '小节', hpath: '/技术笔记/第一章/小节', text: '小节正文' },
];

function posts() {
  return db.prepare(`SELECT d.id AS documentId, p.alias, p.status, p.withdrawn_at AS withdrawnAt,
      r.title, r.state AS revisionState
    FROM posts p JOIN publications pub ON pub.id = p.publication_id
    JOIN documents d ON d.id = pub.document_id
    LEFT JOIN revisions r ON r.id = pub.current_revision_id
    ORDER BY d.hpath`).all() as Array<{ documentId: string; alias: string; status: string; withdrawnAt: number | null;
      title: string | null; revisionState: string | null }>;
}

async function publish(docs: readonly Doc[], treePath = `/${rootId}`, documentId = rootId) {
  for (const doc of docs) {
    textById.set(doc.id, doc.text);
    if (doc.body) bodyById.set(doc.id, Buffer.from(doc.body));
  }
  const batch = manifest(docs, { treePath, documentId, ...(treePath === '/' ? { rootPath: '/' } : {}) });
  expect((await upload(batch)).statusCode).toBe(202);
  const result = await finished(batch.jobId);
  expect(result.state).toBe('done');
  return result;
}

/** 按提交顺序取某篇文章的全部版本 ID。 */
function revisionIds(documentId: string) {
  return db.prepare(`SELECT r.id FROM revisions r JOIN publications p ON p.id = r.publication_id
    WHERE p.kind = 'post' AND p.document_id = ? ORDER BY r.seq`).pluck().all(documentId) as string[];
}

function root(id: string, path: string, name: string, sort: number, enabled = 1) {
  db.prepare(`INSERT INTO blog_roots (id, notebook_id, path, nav_name, sort_order, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0)`).run(id, notebookId, path, name, sort, enabled);
}

it('专题草稿、连读与分享推荐按当前可见文章解析，失效时不泄漏原题', async () => {
  root('all', '/', '所有文章', 0);
  root('chapter', '/' + rootId + '/' + childId, '重叠目录', 1);
  const entries = docs.map((doc, i) => ({ ...doc, siblingOrder: 0, treePath: '/' + docs.slice(0, i + 1).map(item => item.id).join('/') }));
  await publish(entries);
  const token = randomToken();
  db.prepare("INSERT INTO device_permissions VALUES (?,?,'topics',?,0,1)").run(randomUUID(),device.id,hashToken(token));
  const headers = { authorization: 'Bearer ' + token };
  const get = (path = '') => app.inject({ url: '/api/topics' + path, headers });
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: '/api/topics' + path, headers, payload });
  expect((await app.inject({ url: '/api/topics', headers: { authorization: device.authorization } })).statusCode).toBe(401);
  const catalog = (await get('/articles')).json().data.articles;
  expect(catalog.map((row: { title: string }) => row.title)).toEqual(docs.map(doc => doc.title));
  const [a,b,c] = catalog.map((row: { id: string }) => row.id);
  const draft = { title: '交付 <专题>', order: 1, members: [b, a, c], start: a };
  expect((await post('/save', { id: null, version: 0, draft: { ...draft, members: [a,a] } })).statusCode).toBe(400);
  const { id, version } = (await post('/save', { id: null, version: 0, draft })).json().data;
  expect((await app.inject('/')).body).not.toContain('交付');
  expect((await app.inject('/topics/' + id)).statusCode).toBe(404);
  const preview = (await get('/' + id + '/preview')).json().data;
  expect(preview.home).toContain('交付 &lt;专题&gt;');
  expect(preview.page).not.toContain('/api/visits');
  expect((await app.inject('/')).body).not.toContain('交付 &lt;专题&gt;');
  db.prepare("UPDATE posts SET discoverable=0 WHERE publication_id=?").run(a);
  expect((await post('/' + id + '/publish', { version, proof: preview.proof })).statusCode).toBe(409);
  db.prepare("UPDATE posts SET discoverable=1 WHERE publication_id=?").run(a);
  db.prepare("UPDATE devices SET platform='mobile' WHERE id=?").run(device.id);
  expect((await get()).statusCode).toBe(200);
  expect((await post('/' + id + '/publish', { version, proof: preview.proof })).statusCode).toBe(401);
  db.prepare("UPDATE devices SET platform='desktop' WHERE id=?").run(device.id);
  expect((await post('/' + id + '/publish', { version, proof: preview.proof })).statusCode).toBe(200);
  expect((await post('/save', { id, version, draft })).statusCode).toBe(409);
  const home = load((await app.inject('/')).body);
  expect(home('.topic-start').attr('href')).toBe('/blog/' + rootId + '?topic=' + id);
  const reader = async (alias: string) => load((await app.inject('/blog/' + alias + '?topic=' + id)).body);
  const page = await reader(rootId);
  expect(page('[rel=next]').attr('href')).toBe('/blog/' + grandId + '?topic=' + id);
  expect(page('[rel=prev]').attr('href')).toBe('/blog/' + childId + '?topic=' + id);
  expect(load((await app.inject('/blog/' + rootId)).body)('[rel=next]').attr('href')).toBe('/blog/' + childId);
  const share = randomUUID(), revision = randomUUID(), code = 'Q'.repeat(22);
  db.prepare("INSERT INTO publications(id,kind,document_id,created_at,updated_at) VALUES (?,'share',?,0,0)").run(share,rootId);
  db.prepare("INSERT INTO revisions(id,publication_id,seq,title,html,digest,created_at,state) VALUES (?,?,1,'资料','正文','x',0,'active')")
    .run(revision,share);
  db.prepare('UPDATE publications SET current_revision_id=? WHERE id=?').run(revision,share);
  db.prepare("INSERT INTO shares(publication_id,short_id,visibility,created_at) VALUES (?,?,'link',0)").run(share,code);
  const recommend = (kind: string, target: string, previous: object | null = null) =>
    post('/recommend', { id: share, target: { kind, id: target }, previous });
  const link = async () => load((await app.inject('/p/' + code)).body)('.share-recommend a');
  expect((await recommend('post',share)).statusCode).toBe(409);
  expect((await recommend('post',a)).statusCode).toBe(200);
  db.prepare("UPDATE posts SET alias='renamed' WHERE publication_id=?").run(a);
  expect((await link()).attr('href')).toBe('https://publish.example.test/blog/renamed');
  expect((await link()).attr('rel')).toContain('noreferrer');
  db.prepare("UPDATE shares SET burn_after_read=1 WHERE publication_id=?").run(share);
  expect((await link()).length).toBe(0);
  expect((await recommend('topic',id,{ kind: 'post', id: a })).statusCode).toBe(409);
  db.prepare("UPDATE shares SET burn_after_read=0,visibility='password',password_hash='protected' WHERE publication_id=?").run(share);
  expect((await app.inject('/p/' + code)).body).not.toContain('renamed');
  db.prepare("UPDATE shares SET visibility='link',password_hash=NULL WHERE publication_id=?").run(share);
  expect((await recommend('topic',id)).statusCode).toBe(409);
  expect((await recommend('topic',id,{ kind: 'post', id: a })).statusCode).toBe(200);
  expect((await link()).attr('href')).toBe('https://publish.example.test/topics/' + id);
  expect((await post('/links',{})).body).not.toContain(code);
  db.prepare("UPDATE blog_roots SET enabled=0 WHERE id='all'").run();
  const changed = load((await app.inject('/')).body);
  expect(changed('.topic-start').attr('href')).toBe('/blog/' + grandId + '?topic=' + id);
  expect((await reader(childId))('[rel=next]').attr('href')).toBe('/blog/' + grandId + '?topic=' + id);
  db.prepare("UPDATE posts SET status='withdrawn' WHERE publication_id=?").run(c);
  expect((await reader(childId))('[rel=next]')).toHaveLength(0);
  db.prepare("UPDATE blog_roots SET enabled=0 WHERE id='chapter'").run();
  expect((await app.inject('/')).body).not.toContain('交付');
  expect((await app.inject('/topics/' + id)).statusCode).toBe(404);
  expect((await link()).length).toBe(0);
  expect((await get()).json().data.invalidLinks).toBe(1);
  expect((await get('/' + id)).json().data.articles).toEqual([]);
  expect((await post('/links', { invalid: true })).json().data.shares).toMatchObject([{ id: share, name: null }]);
  db.prepare('DELETE FROM device_permissions').run();
  expect((await post('/' + id + '/hide', { version: version + 1 })).statusCode).toBe(401);
});
it('核对博客本篇后改别名会拦截旧确认，重新预览只更新本篇并保留其余文章', async () => {
  const initial = docs.map((doc, i) => ({ ...doc, tags: ['笔记/旅行', '内部'], treePath: '/' + docs.slice(0, i + 1).map(item => item.id).join('/'), siblingOrder: 0 }));
  await publish(initial);
  const original = revisionIds(rootId);
  const draft = { ...docs[1]!, text: '核对后的内容', tags: ['公开', '不展示'] };
  textById.set(childId, draft.text);
  const job = publishManifestSchema.parse({ ...manifest([draft], { documentId: childId, scope: 'doc',
    baseRevisionId: revisionIds(childId)[0]! }), protectionVersion: 0 });
  job.documents[0]!.dynamicScope = [];
  const preview = async () => {
    const result = await app.inject({ method: 'POST', url: '/api/publish/review', headers: { authorization: device.authorization },
      payload: { manifest: job, html: html(draft.text).toString() } });
    expect(result.statusCode).toBe(200);
    const { signature, expiresAt, tags } = result.json().data;
    const { html: next, previousHtml, previousTags, previousSummary, summary } = result.json().data;
    expect(previousTags).toEqual(['笔记/旅行']);
    expect(previousSummary).toBe('第一章正文');
    expect(summary).toBe(draft.text);
    expect(next).toContain('class="blog-article-body"');
    expect(previousHtml).toContain('第一章正文');
    expect(next + previousHtml).not.toMatch(/<script|data-progress=|\/api\/visits|内部/);
    expect(tags).toEqual(['公开']);
    return { ...job, protocol: 7 as const, review: { signature, expiresAt, confirmedScope: false } };
  };
  const old = await preview();
  db.prepare("UPDATE posts SET alias = 'updated-address' WHERE alias = ?").run(childId);
  expect((await upload(old)).json().code).toBe('BASE_CONFLICT');
  expect((await upload(await preview())).statusCode).toBe(202);
  expect(await finished(job.jobId)).toMatchObject({ state: 'done', posts: [{ documentId: childId, alias: 'updated-address' }] });
  expect(revisionIds(rootId)).toEqual(original);
  expect(posts().map(item => item.status)).toEqual(['active', 'active', 'active']);
  expect((await app.inject('/blog/updated-address')).body).toContain('核对后的内容');
});
it('没有配置导航时单篇重发父文仍可直达，且不撤下或纳入子文', async () => {
  const parent = { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 };
  const child = { ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0 };
  await publish([parent, child]);
  const changed = { ...parent, text: '单篇更新后的正文' };
  textById.set(rootId, changed.text);
  const target = { scope: 'doc' as const, treePath: parent.treePath };
  const single = manifest([changed], target);
  const result = await previewManifest(single);
  expect(result.statusCode).toBe(200);
  expect(result.json().data.withdrawn).toEqual([]);
  expect((await upload(single)).statusCode).toBe(202);
  expect((await finished(single.jobId)).state).toBe('done');
  expect((await app.inject(`/blog/${rootId}`)).body).toContain(changed.text);
  expect((await app.inject(`/blog/${childId}`)).statusCode).toBe(200);
  expect((await upload(manifest([changed, child], target))).statusCode).toBe(400);
});

it('设备查询能区分有正文的在线文章、目录和未发布文档', async () => {
  await publish([
    { ...docs[0]!, text: '&nbsp;', treePath: `/${rootId}`, siblingOrder: 0 },
    { ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0 },
  ]);
  const state = (id: string) => app.inject({ url: `/api/device/posts/${id}`, headers: { authorization: device.authorization } });
  const child = (await state(childId)).json().data;
  expect(child).toMatchObject({ alias: childId, title: docs[1]!.title, readable: true });
  expect((await state(rootId)).json().data).toMatchObject({ readable: false });
  expect((await state(grandId)).statusCode).toBe(404);
  expect((await app.inject(`/blog/${childId}`)).statusCode).toBe(200);
  const withdrawn = await app.inject({ method: 'POST', url: `/api/device/posts/${child.publicationId}/withdraw`,
    headers: { authorization: device.authorization } });
  expect(withdrawn.statusCode).toBe(200);
  expect((await state(childId)).json().data).toMatchObject({ readable: false, status: 'withdrawn' });
  expect((await app.inject(`/blog/${childId}`)).statusCode).toBe(410);
});

it('同一地址只在可读正文变化后进入近期修订，改序与撤下会立即刷新导航', async () => {
  root('one', '/', '技术笔记', 0);
  const rows = docs.slice(0, 2).map((d, i) => ({ ...d, treePath: '/' + d.id, siblingOrder: i }));
  await publish(rows, '/', notebookId);
  const nav = async () => load((await app.inject('/blog/' + rootId)).body);
  expect((await nav())('[rel="next"]').text()).toContain(rows[1]!.title);
  const latest = async () => load((await app.inject('/')).body)('section:has(> h2:contains("近期修订")) a').map((_, a) => a.attribs.href).get();
  expect(await latest()).toEqual([]);
  rows[0]!.siblingOrder = 3;
  await publish(rows, '/', notebookId);
  expect((await nav())('[rel="prev"]').text()).toContain(rows[1]!.title);
  expect(await latest()).toEqual([]);
  rows[1]!.text += '补充读者可见的正文';
  await publish(rows, '/', notebookId);
  expect(await latest()).toEqual(['/blog/' + childId]);
  db.prepare('UPDATE posts SET discoverable = 0 WHERE alias = ?').run(childId);
  expect(await latest()).toEqual([]);
  expect((await nav())('[rel="prev"]')).toHaveLength(0);
  root('other', '/' + rootId, '另一条来源', 1);
  db.prepare("UPDATE blog_roots SET enabled = 0 WHERE id = 'one'").run();
  expect((await app.inject('/blog/' + rootId)).statusCode).toBe(200);
  db.prepare('UPDATE blog_roots SET enabled = 0').run();
  expect((await app.inject('/blog/' + rootId)).statusCode).toBe(404);
});
it('博客首页空状态和没有内容的根目录均可打开', async () => {
  expect((await app.inject('/')).body).toContain('还没有发布文章');
  root('one', '/', '技术笔记', 0);
  const home = load((await app.inject('/')).body);
  const rootLink = home('nav a[href^="/blog/roots/"]').first();
  const href = rootLink.attr('href')!;
  expect(rootLink.text()).toBe('技术笔记');
  const directory = await app.inject(href);
  expect(directory.statusCode).toBe(200);
  expect(directory.body).toContain('这个目录还没有文章');
});

it('仅有一个启用的笔记本根目录时，首页直达可读的一级分类', async () => {
  const maintenanceId = '20261203120000-ops0001';
  const maintenancePostId = '20261203120000-ops0002';
  const emptyId = '20261203120000-empty01';
  root('one', '/', '技术笔记', 0);
  root('disabled', `/${emptyId}`, '已关闭目录', 1, 0);
  await publish([
    { ...docs[0]!, title: '后端', text: '&nbsp;', treePath: `/${rootId}`, siblingOrder: 1 },
    { ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0 },
    { id: maintenanceId, title: '运维', hpath: '/运维', text: '&nbsp;', treePath: `/${maintenanceId}`, siblingOrder: 0 },
    { id: maintenancePostId, title: '备份指南', hpath: '/运维/备份指南', text: '备份正文',
      treePath: `/${maintenanceId}/${maintenancePostId}`, siblingOrder: 0 },
    { id: emptyId, title: '空分类', hpath: '/空分类', text: '&nbsp;', treePath: `/${emptyId}`, siblingOrder: 2 },
    { id: outsideId, title: '独立文章', hpath: '/独立文章', text: '独立正文', treePath: `/${outsideId}`, siblingOrder: 3 },
  ], '/', notebookId);

  const home = load((await app.inject('/')).body);
  const links = home('nav[aria-labelledby="blog-roots-heading"] a');
  expect(links.map((_, link) => home(link).text()).get()).toEqual(['运维', '后端']);
  const categoryUrl = links.first().attr('href')!;
  const response = await app.inject(categoryUrl);
  expect(response.statusCode).toBe(200);
  const category = load(response.body);
  expect(category('main h1').text()).toBe('运维');
  expect(category('main ul.blog-tree a').map((_, link) => category(link).text()).get()).toEqual(['备份指南']);
  expect((await app.inject(`/blog/roots/one?category=${outsideId}`)).statusCode).toBe(404);
  expect((await app.inject('/blog/roots/one')).body).toContain('独立文章');

  root('two', `/${rootId}`, '后端目录', 1);
  const multi = load((await app.inject('/')).body);
  expect(multi('nav[aria-labelledby="blog-roots-heading"] a').map((_, link) => multi(link).text()).get())
    .toEqual(['技术笔记', '后端目录']);
});

it('目录沿用同级次序，空父文档只作目录，文章展示子文档与前后篇', async () => {
  root('one', `/${rootId}`, '阅读目录', 0);
  const result = await publish([
    { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 },
    { ...docs[1]!, text: '&nbsp;', treePath: `/${rootId}/${childId}`, siblingOrder: 1 },
    { ...docs[2]!, treePath: `/${rootId}/${childId}/${grandId}`, siblingOrder: 0 },
    { id: outsideId, title: '从这里开始', hpath: '/技术笔记/从这里开始', text: '导读',
      treePath: `/${rootId}/${outsideId}`, siblingOrder: 0 },
  ]);
  expect(result.posts).toEqual([
    expect.objectContaining({ documentId: rootId, hasBody: true }),
    expect.objectContaining({ documentId: childId, hasBody: false }),
    expect.objectContaining({ documentId: grandId, hasBody: true }),
    expect.objectContaining({ documentId: outsideId, hasBody: true }),
  ]);
  const directory = load((await app.inject('/blog/roots/one')).body);
  expect(directory('main li a').map((_, a) => directory(a).attr('href')).get()).toEqual([
    `/blog/${rootId}`, `/blog/${outsideId}`, `/blog/${grandId}`,
  ]);
  expect(directory('main li ul li ul').text()).toContain('小节');
  expect((await app.inject(`/blog/${childId}`)).statusCode).toBe(404);
  const home = load((await app.inject('/')).body);
  expect(home(`.blog-recent a[href="/blog/${childId}"]`).length).toBe(0);
  const parent = load((await app.inject(`/blog/${rootId}`)).body);
  expect(parent('nav[aria-label="子文档"]').text()).toContain('第一章');
  const next = load((await app.inject(`/blog/${outsideId}`)).body);
  expect(next('a[rel="prev"]').attr('href')).toBe(`/blog/${rootId}`);
  expect(next('a[rel="next"]').attr('href')).toBe(`/blog/${grandId}`);
});

it('整棵树变成草稿时，确认过的空批次撤下旧文章', async () => {
  root('one', `/${rootId}`, '阅读目录', 0);
  await publish([{ ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 }]);
  await publish([]);
  expect((await app.inject('/')).body).not.toContain(`/blog/${rootId}`);
  // 文章被明确撤下，按 M2-5 返回 410；未知地址才返回 404。
  expect((await app.inject(`/blog/${rootId}`)).statusCode).toBe(410);
});

it('整棵子树发布后逐篇生成文章，地址暂用文档 ID', async () => {
  for (const doc of docs) textById.set(doc.id, doc.text);
  const batch = manifest(docs);
  expect((await upload(batch)).statusCode).toBe(202);
  const result = await finished(batch.jobId);
  expect(result.state).toBe('done');
  expect(result.posts).toEqual(docs.map((doc) => ({
    documentId: doc.id, alias: doc.id, hasBody: true, revisionId: expect.any(String), url: expect.stringMatching(new RegExp(`/blog/${doc.id}$`)),
  })));
  expect(posts()).toEqual([
    { documentId: rootId, alias: rootId, status: 'active', withdrawnAt: null, title: '技术笔记', revisionState: 'active' },
    { documentId: childId, alias: childId, status: 'active', withdrawnAt: null, title: '第一章', revisionState: 'active' },
    { documentId: grandId, alias: grandId, status: 'active', withdrawnAt: null, title: '小节', revisionState: 'active' },
  ]);
});

it('父目录草稿后再次发布，子树文章撤下，根文档自己的文章保留', async () => {
  for (const doc of docs) textById.set(doc.id, doc.text);
  const first = manifest(docs);
  expect((await upload(first)).statusCode).toBe(202);
  expect((await finished(first.jobId)).state).toBe('done');

  // 插件在父目录标记草稿后会过滤掉整棵子树，只提交仍然可发布的根文档。
  const second = manifest([docs[0]!]);
  expect((await upload(second)).statusCode).toBe(202);
  const result = await finished(second.jobId);
  expect(result.state).toBe('done');
  expect(result.posts).toEqual([{ documentId: rootId, alias: rootId, hasBody: true, revisionId: expect.any(String), url: expect.any(String) }]);
  const rows = posts();
  expect(rows.find((row) => row.documentId === childId)).toMatchObject({ status: 'withdrawn', revisionState: 'withdrawn' });
  expect(rows.find((row) => row.documentId === grandId)).toMatchObject({ status: 'withdrawn' });
  expect(rows.find((row) => row.documentId === rootId)).toMatchObject({ status: 'active', withdrawnAt: null });
});

it('自动更新只上线新增和修改，清单外文章保留待确认', async () => {
  const tree = [
    { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 },
    { ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0 },
    { ...docs[2]!, treePath: `/${rootId}/${childId}/${grandId}`, siblingOrder: 0 },
  ];
  await publish(tree);
  const changed = { ...tree[1]!, text: '第一章正文（已修改）' };
  textById.set(changed.id, changed.text);
  const update = manifest([tree[0]!, changed], { treePath: `/${rootId}`, documentId: rootId });
  expect((await upload(update, undefined, true)).statusCode).toBe(202);
  const result = await finished(update.jobId);
  expect(result.state).toBe('done');
  expect(result.posts).toEqual([
    expect.objectContaining({ documentId: rootId }),
    expect.objectContaining({ documentId: childId }),
  ]);
  const rows = posts();
  // 自动更新不撤下缺席文章：小节仍在线，等作者确认后再撤。
  expect(rows.find((row) => row.documentId === grandId)).toMatchObject({ status: 'active', withdrawnAt: null });
  expect(revisionIds(childId)).toHaveLength(2);
});

it('恢复父目录后重新发布，撤下的文章恢复且保留原地址', async () => {
  for (const doc of docs) textById.set(doc.id, doc.text);
  const first = manifest(docs);
  expect((await upload(first)).statusCode).toBe(202);
  expect((await finished(first.jobId)).state).toBe('done');
  const second = manifest([docs[0]!]);
  expect((await upload(second)).statusCode).toBe(202);
  expect((await finished(second.jobId)).state).toBe('done');

  const third = manifest(docs);
  expect((await upload(third)).statusCode).toBe(202);
  const result = await finished(third.jobId);
  expect(result.posts).toHaveLength(3);
  const rows = posts();
  expect(rows.every((row) => row.status === 'active' && row.withdrawnAt === null)).toBe(true);
});

it('正文未变化时不新增版本', async () => {
  for (const doc of docs) textById.set(doc.id, doc.text);
  const first = manifest([docs[0]!]);
  expect((await upload(first)).statusCode).toBe(202);
  expect((await finished(first.jobId)).state).toBe('done');
  const before = db.prepare('SELECT COUNT(*) AS count FROM revisions').get() as { count: number };

  const second = manifest([docs[0]!]);
  expect((await upload(second)).statusCode).toBe(202);
  expect((await finished(second.jobId)).state).toBe('done');
  expect((db.prepare('SELECT COUNT(*) AS count FROM revisions').get() as { count: number }).count).toBe(before.count);
});

it('根目录之外的历史文章不会被这批发布撤下', async () => {
  for (const doc of [...docs, { id: outsideId, title: '外部文档', hpath: '/技术笔记续/外部文档', text: '外部' }]) {
    textById.set(doc.id, doc.text);
  }
  const whole = manifest([docs[0]!, { id: outsideId, title: '外部文档', hpath: '/技术笔记续/外部文档', text: '外部' }], { rootPath: '/' });
  expect((await upload(whole)).statusCode).toBe(202);
  expect((await finished(whole.jobId)).state).toBe('done');

  const subtree = manifest([docs[0]!]);
  expect((await upload(subtree)).statusCode).toBe(202);
  expect((await finished(subtree.jobId)).state).toBe('done');
  expect(posts().find((row) => row.documentId === outsideId)).toMatchObject({ status: 'active' });
});

it('单篇失败只保留该篇旧版，其余文章照常更新', async () => {
  for (const doc of docs) textById.set(doc.id, doc.text);
  const first = manifest(docs);
  expect((await upload(first)).statusCode).toBe(202);
  expect((await finished(first.jobId)).state).toBe('done');

  // 让第二篇在提交事务内失败，模拟单篇异常。
  db.exec(`CREATE TRIGGER reject_child BEFORE INSERT ON revisions
    WHEN NEW.title = '第一章（新）' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
  const updated: Doc[] = [
    { ...docs[0]!, text: '根文档新正文' },
    { ...docs[1]!, title: '第一章（新）', text: '第一章新正文' },
  ];
  for (const doc of updated) textById.set(doc.id, doc.text);
  const batch = manifest(updated);
  expect((await upload(batch)).statusCode).toBe(202);
  const result = await finished(batch.jobId);
  expect(result.state).toBe('done');
  expect(result.posts.map((post: { documentId: string }) => post.documentId)).toEqual([rootId]);
  const rows = posts();
  expect(rows.find((row) => row.documentId === rootId)?.title).toBe('技术笔记');
  // 失败篇保留旧版正文与标题。
  expect(rows.find((row) => row.documentId === childId)?.title).toBe('第一章');
  const oldHtml = db.prepare(`SELECT r.html FROM posts p JOIN publications pub ON pub.id = p.publication_id
    JOIN revisions r ON r.id = pub.current_revision_id JOIN documents d ON d.id = pub.document_id
    WHERE d.id = ?`).get(childId) as { html: string };
  expect(oldHtml.html).toContain('第一章正文');
});

it('非 post 批次仍按普通分享校验', async () => {
  const manifestValue = manifest(docs) as unknown as { kind: string };
  manifestValue.kind = 'share';
  expect((await upload(manifestValue as ReturnType<typeof manifest>)).statusCode).toBe(400);
  await expect.poll(async () => {
    const root = await readdir(dataDir);
    return root.includes('uploads') ? readdir(join(dataDir, 'uploads')) : [];
  }).toEqual([]);
});

it('文章页套用思源主题外壳并渲染正文', async () => {
  const batch = manifest([docs[1]!]);
  textById.set(childId, '第一章正文');
  expect((await upload(batch)).statusCode).toBe(202);
  const done = await finished(batch.jobId);
  const alias = (done.posts as Array<{ alias: string }>)[0]!.alias;

  const page = await app.inject(`/blog/${alias}`);
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('第一章正文');
  expect(page.body).toContain('/static/base/abc12345/base.css');
  expect(page.body).toContain('themes/daylight/abc12345/theme.css');
  expect(page.body).toContain('themes/midnight/abc12345/theme.css');
  expect(page.body).toContain('data-theme-mode');
  // 主题样式来自 /static，内联样式与脚本必须带 nonce 才允许执行。
  expect(page.headers['content-security-policy']).toContain("style-src 'self'");
  expect(page.headers['content-security-policy']).toContain('script-src');
});

it('公开文章页 head 输出分享卡、canonical 与结构化数据', async () => {
  const batch = manifest([docs[1]!]);
  textById.set(childId, '第一章正文');
  expect((await upload(batch)).statusCode).toBe(202);
  const done = await finished(batch.jobId);
  const alias = (done.posts as Array<{ alias: string }>)[0]!.alias;

  const page = await app.inject(`/blog/${alias}`);
  expect(page.statusCode).toBe(200);
  const $ = load(page.body);
  const url = `https://publish.example.test/blog/${alias}`;
  expect($('meta[property="og:title"]').attr('content')).toBe(docs[1]!.title);
  expect($('meta[property="og:url"]').attr('content')).toBe(url);
  expect($('link[rel="canonical"]').attr('href')).toBe(url);
  const ld = JSON.parse($('script[type="application/ld+json"]').text()) as Record<string, unknown>;
  expect(ld['@type']).toBe('BlogPosting');
  // 作者名来自 AUTHOR_NAME 配置，不退回站点名。
  expect(ld.author).toEqual({ '@type': 'Person', name: '署名作者' });
  // 正文没有插图时退回生成的标题分享卡，地址落在 /static/og 的内容哈希文件上。
  const ogImage = $('meta[property="og:image"]').attr('content') ?? '';
  expect(ogImage).toMatch(/^https:\/\/publish\.example\.test\/static\/og\/[0-9a-f]{16}\.png$/);
  const image = await app.inject(new URL(ogImage).pathname);
  expect(image.statusCode).toBe(200);
  expect(image.headers['content-type']).toBe('image/png');
});

it('题头图排在正文首图之前作为分享卡封面', async () => {
  const image = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, 7)]);
  const hash = digest(image);
  const doc = { ...docs[1]!, titleImage: 'assets/cover.png',
    assets: [{ path: 'assets/cover.png', hash, size: image.length, mime: 'image/png' }] };
  const batch = manifest([doc]);
  textById.set(childId, doc.text);
  const uploaded = await upload(batch, undefined, false, [{ path: 'assets/cover.png', body: image, type: 'image/png' }]);
  expect(uploaded.statusCode).toBe(202);
  const done = await finished(batch.jobId);
  const alias = (done.posts as Array<{ alias: string }>)[0]!.alias;

  const $ = load((await app.inject(`/blog/${alias}`)).body);
  expect($('meta[property="og:image"]').attr('content'))
    .toBe(`https://publish.example.test/assets/${hash}/cover.png`);
  const served = await app.inject(`/assets/${hash}/cover.png`);
  expect(served.statusCode).toBe(200);
  expect(served.headers['content-type']).toBe('image/png');
});

it('正文与附件都没变、只换题头图时更新封面，不新建版本', async () => {
  const cover = (name: string, byte: number) => {
    const image = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, byte)]);
    return { image, asset: { path: `assets/${name}`, hash: digest(image), size: image.length, mime: 'image/png' } };
  };
  const a = cover('a.png', 1);
  const b = cover('b.png', 2);
  const doc = { ...docs[1]!, text: '<p>正文</p><img src="assets/a.png"><img src="assets/b.png">',
    titleImage: 'assets/a.png', assets: [a.asset, b.asset] };
  const batch = manifest([doc]);
  textById.set(childId, doc.text);
  expect((await upload(batch, undefined, false, [
    { path: 'assets/a.png', body: a.image, type: 'image/png' },
    { path: 'assets/b.png', body: b.image, type: 'image/png' },
  ])).statusCode).toBe(202);
  const alias = ((await finished(batch.jobId)).posts as Array<{ alias: string }>)[0]!.alias;

  // 附件集合不变时摘要是相同的，此时换封面只改当前版本的字段。
  const next = manifest([{ ...doc, titleImage: 'assets/b.png' }]);
  expect((await upload(next, undefined, false, [
    { path: 'assets/a.png', body: a.image, type: 'image/png' },
    { path: 'assets/b.png', body: b.image, type: 'image/png' },
  ])).statusCode).toBe(202);
  expect((await finished(next.jobId)).state).toBe('done');
  expect(revisionIds(childId)).toHaveLength(1);
  const $ = load((await app.inject(`/blog/${alias}`)).body);
  expect($('meta[property="og:image"]').attr('content'))
    .toBe(`https://publish.example.test/assets/${b.asset.hash}/b.png`);
});

it('公式、代码与图表按需加载思源渲染资源', async () => {
  const rich = '<p>公式<span data-type="inline-math" data-subtype="math" data-content="x^2" class="render-node"></span></p>'
    + '<div data-type="NodeCodeBlock" class="code-block"><div class="protyle-action">'
    + '<span class="protyle-action__language">javascript</span></div>'
    + '<div class="hljs"><div></div><div contenteditable="false">const a = 1;</div></div></div>'
    + '<div data-type="NodeCodeBlock" data-subtype="mermaid" data-content="graph TD;A-->B" class="render-node"><div spin="1"></div></div>';
  const batch = manifest([{ ...docs[1]!, text: rich }]);
  textById.set(childId, rich);
  expect((await upload(batch)).statusCode).toBe(202);
  const done = await finished(batch.jobId);
  const alias = (done.posts as Array<{ alias: string }>)[0]!.alias;

  const page = await app.inject(`/blog/${alias}`);
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('class="katex');
  expect(page.body).toContain('/static/vendor/katex/abc12345/katex.min.css');
  expect(page.body).toContain('/static/vendor/highlight/abc12345/styles/github.min.css');
  expect(page.body).toContain('/static/vendor/highlight/abc12345/styles/base16/dracula.min.css');
  expect(page.body).toContain('src="/static/vendor/highlight/abc12345/highlight.min.js"');
  expect(page.body).toContain('src="/static/vendor/mermaid/abc12345/mermaid.min.js"');
  // 公式与图表输出内联样式，CSP 必须放行；脚本仍只认 nonce 与同源地址。
  expect(page.headers['content-security-policy']).toContain("style-src 'self' 'unsafe-inline'");
  expect(page.headers['content-security-policy']).toContain("script-src 'self' 'nonce-");
});

it('未知文章地址返回可读的 404 页面', async () => {
  const page = await app.inject('/blog/20261203120000-unknown');
  expect(page.statusCode).toBe(404);
  expect(page.body).toContain('文章不可用');
  expect(page.body).toContain('data-theme-mode');
});

it('已撤下的文章地址返回 410 页面，但页面上不展示状态码', async () => {
  const batch = manifest([docs[1]!]);
  textById.set(childId, '第一章正文');
  expect((await upload(batch)).statusCode).toBe(202);
  const done = await finished(batch.jobId);
  const alias = (done.posts as Array<{ alias: string }>)[0]!.alias;
  db.prepare("UPDATE posts SET status = 'withdrawn' WHERE alias = ?").run(alias);

  const page = await app.inject(`/blog/${alias}`);
  expect(page.statusCode).toBe(410);
  expect(page.body).toContain('文章已撤下');
  // 状态码只体现在 HTTP 响应里，阅读页给访客看的是文案。
  expect(page.body).not.toContain('unavailable-code');
  expect(page.body).toContain('返回首页');
});

it('手动设置的别名成为文章地址，原地址 301 跳到新地址', async () => {
  const first = manifest([docs[1]!]);
  textById.set(childId, '第一章正文');
  expect((await upload(first)).statusCode).toBe(202);
  await finished(first.jobId);

  const renamed = manifest([{ ...docs[1]!, alias: 'my-first-post' }]);
  expect((await upload(renamed)).statusCode).toBe(202);
  await finished(renamed.jobId);

  const current = await app.inject('/blog/my-first-post');
  expect(current.statusCode).toBe(200);
  expect(current.body).toContain('第一章');

  // 原文档地址保留为历史别名，永久 301 到当前地址（D26）。
  const old = await app.inject(`/blog/${childId}`);
  expect(old.statusCode).toBe(301);
  expect(old.headers.location).toBe('/blog/my-first-post');
});

it('中文别名按 URL 编码访问，旧地址跳转到编码后的地址', async () => {
  const first = manifest([docs[1]!]);
  textById.set(childId, '第一章正文');
  expect((await upload(first)).statusCode).toBe(202);
  await finished(first.jobId);

  const renamed = manifest([{ ...docs[1]!, alias: '我的第一篇文章' }]);
  expect((await upload(renamed)).statusCode).toBe(202);
  await finished(renamed.jobId);

  expect((await app.inject(`/blog/${encodeURIComponent('我的第一篇文章')}`)).statusCode).toBe(200);
  const old = await app.inject(`/blog/${childId}`);
  expect(old.statusCode).toBe(301);
  expect(old.headers.location).toBe(`/blog/${encodeURIComponent('我的第一篇文章')}`);
  for (const link of [old.headers.location, '/blog/' + childId]) {
    const search = await app.inject({ method: 'POST', url: '/api/device/records/search',
      headers: { authorization: device.authorization }, payload: { query: 'https://blog.example' + link + '#section' } });
    expect(search.json().data.records).toMatchObject([{ alias: '我的第一篇文章' }]);
  }
});

it('撤下后当前地址和旧别名都返回 410 页面', async () => {
  const first = manifest([docs[1]!]);
  textById.set(childId, '第一章正文');
  expect((await upload(first)).statusCode).toBe(202);
  await finished(first.jobId);
  const renamed = manifest([{ ...docs[1]!, alias: 'my-first-post' }]);
  expect((await upload(renamed)).statusCode).toBe(202);
  await finished(renamed.jobId);
  db.prepare("UPDATE posts SET status = 'withdrawn' WHERE alias = 'my-first-post'").run();

  for (const path of ['/blog/my-first-post', `/blog/${childId}`]) {
    const page = await app.inject(path);
    expect(page.statusCode).toBe(410);
    expect(page.body).toContain('文章已撤下');
  }
});

it('别名与其他文章冲突时该篇发布失败，原地址不受影响', async () => {  const batch = manifest([docs[1]!, docs[2]!]);
  textById.set(childId, '第一章正文');
  textById.set(grandId, '小节正文');
  expect((await upload(batch)).statusCode).toBe(202);
  await finished(batch.jobId);

  // 小节想占用第一章的当前地址：整批只有这一篇，失败后旧版保留。
  const conflict = manifest([{ ...docs[2]!, alias: childId }]);
  expect((await upload(conflict)).statusCode).toBe(202);
  const job = await finished(conflict.jobId);
  expect(job.state).toBe('failed');

  expect((await app.inject(`/blog/${childId}`)).statusCode).toBe(200);
  expect((await app.inject(`/blog/${grandId}`)).statusCode).toBe(200);
});

it('标签索引只列出公开标签，未公开标签地址不可访问', async () => {
  root('one', `/${rootId}`, '技术笔记', 0);
  await publish([
    { ...docs[1]!, tags: ['公开', '私密'], treePath: `/${rootId}/${childId}`, siblingOrder: 0 },
    { ...docs[2]!, tags: ['公开', '笔记/子类'], treePath: `/${rootId}/${childId}/${grandId}`, siblingOrder: 0 },
  ]);

  const index = await app.inject('/tags');
  expect(index.statusCode).toBe(200);
  expect(index.body).toContain(`/tags/${encodeURIComponent('公开')}`);
  expect(index.body).toContain(`/tags/${encodeURIComponent('笔记/子类')}`);
  // 未公开标签既不进索引，也不能通过地址访问（D40）。
  expect(index.body).not.toContain('私密');

  const publicTag = await app.inject('/tags/公开');
  expect(publicTag.statusCode).toBe(200);
  expect(publicTag.body).toContain('第一章');
  expect(publicTag.body).toContain('小节');

  expect((await app.inject('/tags/私密')).statusCode).toBe(404);
  // 嵌套标签名带斜杠，URL 里编码成 %2F 后仍按单个标签解析。
  expect((await app.inject(`/tags/${encodeURIComponent('笔记/子类')}`)).statusCode).toBe(200);
});

it('年份归档按首次发布时间分组，没有文章的年份返回 404', async () => {
  root('one', `/${rootId}`, '技术笔记', 0);
  await publish([{ ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0 }]);

  const year = String(new Date().getFullYear());
  const index = await app.inject('/archive');
  expect(index.statusCode).toBe(200);
  expect(index.body).toContain(year);

  const listing = await app.inject(`/archive/${year}`);
  expect(listing.statusCode).toBe(200);
  expect(listing.body).toContain('第一章');

  expect((await app.inject('/archive/1999')).statusCode).toBe(404);
});

it('首页提供标签和归档入口', async () => {
  const home = await app.inject('/');
  expect(home.statusCode).toBe(200);
  expect(home.body).toContain('href="/tags"');
  expect(home.body).toContain('href="/archive"');
});

it('发布后可按正文和短词搜索，撤下后从结果消失', async () => {
  root('one', `/${rootId}`, '技术笔记', 0);
  await publish([{ ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0 }]);

  const byBody = await app.inject(`/search?q=${encodeURIComponent('第一章正文')}`);
  expect(byBody.statusCode).toBe(200);
  expect(byBody.body).toContain('第一章');
  expect(byBody.body).toContain(`/blog/${childId}`);

  // 两个字走 LIKE 兜底（D44）。
  const byShort = await app.inject(`/search?q=${encodeURIComponent('正文')}`);
  expect(byShort.statusCode).toBe(200);
  expect(byShort.body).toContain('第一章');

  await publish([]);
  const withdrawn = await app.inject(`/search?q=${encodeURIComponent('第一章正文')}`);
  expect(withdrawn.statusCode).toBe(200);
  expect(withdrawn.body).toContain('没有找到');
});

const targetBlock = '20261203120000-ref0001';

it('引用已发布文章后，双方出现反链、相关文章与块引用预览', async () => {
  root('one', `/${rootId}`, '技术笔记', 0);
  await publish([
    { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 },
    { ...docs[1]!, tags: ['公开', '主题'], treePath: `/${rootId}/${childId}`, siblingOrder: 1,
      body: `<p>参见 <span data-type="block-ref" data-ref-id="${targetBlock}">目标块文字</span></p>` },
    { ...docs[2]!, tags: ['公开', '主题'], treePath: `/${rootId}/${childId}/${grandId}`, siblingOrder: 0,
      body: `<div data-node-id="${targetBlock}" data-type="NodeParagraph"><p>目标块文字</p></div>` },
  ]);

  // 引用者页面：预览数据带着目标文章和块文本，由脚本挂到 block-ref 上。
  const quoting = await app.inject(`/blog/${childId}`);
  expect(quoting.statusCode).toBe(200);
  expect(quoting.body).toContain('id="ref-preview-data"');
  expect(quoting.body).toContain(targetBlock);
  expect(quoting.body).toContain('目标块文字');
  expect(quoting.body).toContain(`/blog/${grandId}`);
  expect(quoting.body).toContain('ref-previewable');

  // 目标页面：反链和相关文章都只链到公开文章。
  const target = await app.inject(`/blog/${grandId}`);
  expect(target.statusCode).toBe(200);
  expect(target.body).toContain('引用这篇文章');
  expect(target.body).toContain('相关文章');
  expect(target.body).toContain('<details class="blog-explore"><summary>关联阅读与关系图</summary>');
  expect(target.body).toContain(`href="/blog/${childId}"`);

  // 撤下引用者后，反链随之消失。
  await publish([{ ...docs[2]!, tags: ['公开', '主题'], treePath: `/${rootId}/${childId}/${grandId}`, siblingOrder: 0,
    body: `<div data-node-id="${targetBlock}" data-type="NodeParagraph"><p>目标块文字</p></div>` }]);
  const afterWithdraw = await app.inject(`/blog/${grandId}`);
  expect(afterWithdraw.body).not.toContain('引用这篇文章');
});

const newDocId = '20261203120000-new0001';

function preview(docs: readonly Doc[], treePath = `/${rootId}`) {
  return previewManifest(manifest(docs, { treePath }));
}

function previewManifest({ target, documents }: ReturnType<typeof manifest>) {
  return app.inject({ method: 'POST', url: '/api/publish/preview', headers: {
    authorization: device.authorization, 'content-type': 'application/json',
  }, payload: JSON.stringify({ target, documents }) });
}

it('自动博客更新沿用预览版本，保留同目录其余文章，并尊重暂停状态', async () => {
  root('one', `/${rootId}`, '阅读目录', 0);
  const parent = { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 };
  const child = { ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0 };
  db.prepare('UPDATE devices SET auto_publish = 1 WHERE id = ?').run(device.id);
  db.prepare('INSERT INTO publish_state (id, epoch, auto_device_id) VALUES (1, 1, ?)').run(device.id);
  await publish([parent, child]);
  const changed = { ...parent, text: '自动更新正文' };
  textById.set(rootId, changed.text);
  const batch = manifest([changed], { treePath: parent.treePath });
  const response = await app.inject({ method: 'POST', url: '/api/publish/preview?automatic=1',
    headers: { authorization: device.authorization }, payload: { target: batch.target, documents: batch.documents } });
  expect(response.statusCode).toBe(200);
  const baseline = response.json().data.baselines[0];
  expect(baseline).toEqual({ documentId: rootId, expectedRevisionId: revisionIds(rootId)[0],
    expectedMetadataDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  for (const metadata of [{ siblingOrder: 1 }, { hpath: '/重命名的路径' }, { titleImage: 'assets/cover.png' }]) {
    const metadataOnly = manifest([{ ...parent, ...metadata }], { treePath: parent.treePath });
    const metadataPreview = await app.inject({ method: 'POST', url: '/api/publish/preview?automatic=1',
      headers: { authorization: device.authorization }, payload: { target: metadataOnly.target, documents: metadataOnly.documents } });
    expect(metadataPreview.json().data.modified).toEqual([expect.objectContaining({ documentId: rootId })]);
    expect((await previewManifest(metadataOnly)).json().data.modified).toEqual([]);
  }
  const automatic = publishManifestSchema.parse({ ...batch, protocol: AUTO_POST_PROTOCOL_VERSION, deviceEpoch: 1,
    documents: [{ ...batch.documents[0], dynamicScope: [], expectedRevisionId: baseline.expectedRevisionId, expectedMetadataDigest: baseline.expectedMetadataDigest }] });
  expect((await upload(automatic)).statusCode).toBe(202);
  expect((await finished(automatic.jobId)).state).toBe('done');
  expect((await app.inject(`/blog/${rootId}`)).body).toContain(changed.text);
  expect((await app.inject(`/blog/${childId}`)).statusCode).toBe(200);
  db.prepare('UPDATE posts SET auto_update_paused = 1 WHERE alias = ?').run(rootId);
  const paused = await app.inject({ method: 'POST', url: '/api/publish/preview?automatic=1',
    headers: { authorization: device.authorization }, payload: { target: batch.target, documents: batch.documents } });
  expect(paused.json().data.baselines).toEqual([]);
  const next = { ...automatic, jobId: randomUUID(), documents: [{ ...automatic.documents[0]!, expectedRevisionId: revisionIds(rootId).at(-1)! }] };
  expect((await upload(next)).statusCode).toBe(403);
  db.prepare('UPDATE posts SET auto_update_paused = 0 WHERE alias = ?').run(rootId);
  expect((await upload({ ...automatic, jobId: randomUUID() })).json().code).toBe('BASE_CONFLICT');
  db.prepare('UPDATE blog_roots SET enabled = 0 WHERE id = ?').run('one');
  expect((await upload(next)).statusCode).toBe(403);
  db.prepare('UPDATE blog_roots SET enabled = 1 WHERE id = ?').run('one');
  db.prepare('UPDATE publish_state SET epoch = 2 WHERE id = 1').run();
  expect((await upload(next)).json().code).toBe('EPOCH_STALE');
  const unconfirmed = { ...next, deviceEpoch: 2 };
  expect((await upload(unconfirmed)).statusCode).toBe(403);
});

it('预览只读，目录首发成功后保留范围记录，整本笔记本仍需首发确认', async () => {
  root('one', `/${rootId}`, '阅读目录', 0);
  const articles = [
    { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 },
    { ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0 },
  ];
  const staged = await preview(articles);
  expect(staged.statusCode).toBe(200);
  expect(staged.json().data).toMatchObject({ firstPublish: true, added: [
    expect.objectContaining({ documentId: rootId }), expect.objectContaining({ documentId: childId }),
  ] });
  expect((await app.inject('/')).body).toContain('还没有发布文章');
  expect((await app.inject(`/blog/${rootId}`)).statusCode).toBe(404);
  expect((await preview(articles)).json().data.firstPublish).toBe(true);

  await publish(articles);
  for (const { id, text } of articles) {
    expect((await app.inject('/')).body).toContain(`/blog/${id}`);
    const reader = await app.inject(`/blog/${id}`);
    expect(reader.statusCode).toBe(200);
    expect(reader.body).toContain(text);
  }
  expect((await app.inject(`/blog/${grandId}`)).statusCode).toBe(404);
  expect((await preview(articles)).json().data.firstPublish).toBe(false);
  expect((await preview(articles, '/')).json().data.firstPublish).toBe(true);
  await publish([]);
  expect((await preview(articles)).json().data.firstPublish).toBe(false);
});

it('首发只有目录节点或部分文章写入时，重试仍需确认', async () => {
  const folder = { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0, body: '<p>&nbsp;</p>' };
  const child = { ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0 };
  await publish([folder]);
  expect((await preview([folder])).json().data.firstPublish).toBe(true);

  // 同批第二篇占用其他文章的别名时，仍保留正常写入的第一篇。
  await publish([{ id: outsideId, title: '范围外文章', hpath: '/范围外文章', text: '正文',
    treePath: `/${outsideId}`, siblingOrder: 0, alias: 'occupied' }], `/${outsideId}`, outsideId);
  const article = { ...docs[2]!, treePath: `/${rootId}/${childId}/${grandId}`, siblingOrder: 0 };
  await publish([child, { ...article, alias: 'occupied' }]);
  expect((await app.inject(`/blog/${childId}`)).statusCode).toBe(200);
  expect((await app.inject(`/blog/${grandId}`)).statusCode).toBe(404);
  expect((await preview([child, article])).json().data.firstPublish).toBe(true);
});

it('预览后切换设备时拒绝旧轮次，当前轮次和旧客户端仍可发布', async () => {
  const article = { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 };
  textById.set(rootId, article.text);
  const before = (await preview([article])).json().data.epoch as number;
  // 模拟上传被受理前发生设备切换，原设备仍有手动发布权限。
  db.prepare('INSERT INTO publish_state (id, epoch, auto_device_id) VALUES (1, ?, ?)').run(before + 1, addDevice().id);
  const rejected = await upload(manifest([article], { treePath: article.treePath }), before);
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().code).toBe('EPOCH_STALE');
  expect((await app.inject(`/blog/${rootId}`)).statusCode).toBe(404);

  const current = manifest([article], { treePath: article.treePath });
  expect((await upload(current, before + 1)).statusCode).toBe(202);
  expect((await finished(current.jobId)).state).toBe('done');
  expect((await app.inject(`/blog/${rootId}`)).statusCode).toBe(200);
  await publish([article]);
});

it('接管预览按当前版本列出新增、修改与撤下，未授权不可读取', async () => {
  const tree: Doc[] = [
    { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 },
    { ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 1, alias: 'chapter' },
    { ...docs[2]!, treePath: `/${rootId}/${childId}/${grandId}`, siblingOrder: 0 },
  ];
  await publish(tree, '/');

  // 与线上完全一致时三组都为空，插件据此可以直接继续。
  expect((await preview(tree, '/')).json().data).toMatchObject({ added: [], modified: [], withdrawn: [] });
  expect((await app.inject({ method: 'POST', url: '/api/publish/preview', payload: {} })).statusCode).toBe(401);

  // 正文变化记为修改，新文档记为新增；地址变化同样需要作者确认。
  bodyById.set(childId, html('改过的正文'));
  const changed = await preview([
    tree[0]!,
    { ...tree[1]!, alias: 'renamed' },
    tree[2]!,
    { id: newDocId, title: '新文章', hpath: '/技术笔记/新文章', text: '新正文',
      treePath: `/${rootId}/${newDocId}`, siblingOrder: 2 },
  ], '/');
  expect(changed.statusCode).toBe(200);
  expect(changed.json().data).toMatchObject({
    added: [{ documentId: newDocId, title: '新文章', alias: newDocId }],
    modified: [{ documentId: childId, title: '第一章', alias: 'renamed', currentTitle: '第一章' }],
    withdrawn: [],
  });

  // 清单里没有的旧文章按批次提交规则会撤下，预览必须提前列出。
  const reduced = await preview([tree[0]!], '/');
  expect(reduced.json().data.withdrawn.map((item: { documentId: string }) => item.documentId))
    .toEqual([childId, grandId]);

  // 不在目标树范围内的文档会让撤下清单失真，直接拒绝。
  const outOfScope = await preview([tree[0]!], `/${rootId}/${childId}`);
  expect(outOfScope.statusCode).toBe(400);
  expect(outOfScope.json().code).toBe('INVALID_MANIFEST');
});

/** 直接落一个“已受理但还没执行”的任务，用来模拟接管前排队、接管后才提交的在途任务。 */
async function queueStale(parsed: PublishManifest, bodies: ReadonlyMap<string, Buffer>) {
  const { jobId, ...contents } = parsed;
  const digest = createHash('sha256').update(JSON.stringify(contents)).digest('hex');
  const folder = join(dataDir, 'uploads', jobId);
  await mkdir(join(folder, 'docs'), { recursive: true });
  await writeFile(join(folder, 'manifest.json'), JSON.stringify(parsed));
  for (const doc of parsed.documents) {
    await writeFile(join(folder, `docs/${doc.documentId}.html`),
      bodies.get(doc.documentId) ?? bodyById.get(doc.documentId) ?? html('正文'));
  }
  db.prepare(`INSERT INTO publish_jobs (id, device_id, device_epoch, base_revision_id, source_updated_at,
      digest, payload_path, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0)`)
    .run(jobId, device.id, parsed.deviceEpoch, parsed.baseRevisionId, parsed.sourceUpdatedAt, digest, `uploads/${jobId}`);
}

it.each(['paused', 'withdrawn', 'changed', 'reordered'] as const)('自动任务排队后文章状态变为 %s 时保留线上状态', async (transition) => {
  const parent = { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 };
  root('one', parent.treePath, '阅读目录', 0);
  db.prepare('UPDATE devices SET auto_publish = 1 WHERE id = ?').run(device.id);
  db.prepare('INSERT INTO publish_state (id, epoch, auto_device_id) VALUES (1, 1, ?)').run(device.id);
  await publish([parent]);
  const candidate = { ...parent, text: '排队中的旧版本' };
  const batch = manifest([candidate], { treePath: parent.treePath });
  const preview = await app.inject({ method: 'POST', url: '/api/publish/preview?automatic=1',
    headers: { authorization: device.authorization }, payload: { target: batch.target, documents: batch.documents } });
  expect(preview.statusCode).toBe(200);
  const { expectedRevisionId, expectedMetadataDigest } = preview.json().data.baselines[0];
  const automatic = publishManifestSchema.parse({ ...batch, protocol: AUTO_POST_PROTOCOL_VERSION, deviceEpoch: 1,
    documents: [{ ...batch.documents[0], dynamicScope: [], expectedRevisionId, expectedMetadataDigest }] });

  if (transition === 'paused') db.prepare('UPDATE posts SET auto_update_paused = 1 WHERE alias = ?').run(rootId);
  if (transition === 'withdrawn') db.prepare("UPDATE posts SET status = 'withdrawn' WHERE alias = ?").run(rootId);
  if (transition === 'changed') await publish([{ ...parent, text: '已经成功发布的新版' }]);
  if (transition === 'reordered') {
    await publish([{ ...parent, siblingOrder: 5 }]);
    expect(revisionIds(rootId)).toEqual([expectedRevisionId]);
    textById.set(rootId, candidate.text);
    const conflict = await upload({ ...automatic, jobId: randomUUID() });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().code).toBe('BASE_CONFLICT');
  }
  const expected = revisionIds(rootId);
  // 直接布置已受理任务，确定性覆盖执行阶段的检查，不依赖异步队列抢占时序。
  await queueStale(automatic, new Map([[rootId, html(candidate.text)]]));
  await publish([{ id: outsideId, title: '队列触发文档', hpath: '/队列触发文档', text: '单独发布',
    treePath: `/${outsideId}`, siblingOrder: 0 }], `/${outsideId}`, outsideId);
  expect(await finished(automatic.jobId)).toMatchObject({ state: 'failed',
    errorCode: transition === 'changed' || transition === 'reordered' ? 'BASE_CONFLICT' : 'FORBIDDEN' });
  expect(revisionIds(rootId)).toEqual(expected);
  expect(db.prepare('SELECT sibling_order FROM posts WHERE alias = ?').pluck().get(rootId)).toBe(transition === 'reordered' ? 5 : 0);
  expect(posts().find((post) => post.documentId === rootId)?.status).toBe(transition === 'withdrawn' ? 'withdrawn' : 'active');
});

it('接管后旧 epoch 的在途任务返回 EPOCH_STALE，不覆盖线上版本', async () => {
  // 模拟已经切换到新设备：站点 epoch 变为 1，两个旧任务仍是 0。
  db.prepare('INSERT INTO publish_state (id, epoch, auto_device_id) VALUES (1, 1, ?)').run(device.id);
  const staleBody = Buffer.from('<p>旧任务的正文</p>');
  const stalePost = publishManifestSchema.parse(manifest([
    { ...docs[2]!, text: '旧任务的正文', treePath: `/${rootId}/${childId}/${grandId}`, siblingOrder: 0 },
  ], { treePath: `/${rootId}` }));
  const shareBody = Buffer.from('<p>旧分享的正文</p>');
  const staleShare = publishManifestSchema.parse({
    protocol: 1, jobId: randomUUID(), deviceId: device.id, deviceEpoch: 0, kind: 'share',
    target: { documentId: rootId, notebookId, scope: 'doc', rootPath: '/技术笔记' },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    documents: [{ documentId: rootId, title: '技术笔记', hpath: '/技术笔记', htmlPath: `docs/${rootId}.html`,
      digest: digest(shareBody), assets: [], sourceUpdatedAt: 1000 }],
  });
  const bodies = new Map([[grandId, staleBody], [rootId, shareBody]]);
  await queueStale(stalePost, bodies);
  await queueStale(staleShare, bodies);

  // 新任务在受理时由服务端盖上当前 epoch，应正常完成，并顺带触发队列处理。
  await publish([{ ...docs[1]!, text: '接管后的正文', treePath: `/${rootId}/${childId}`, siblingOrder: 0 }]);
  expect((await app.inject(`/blog/${childId}`)).body).toContain('接管后的正文');

  const states = db.prepare('SELECT id, state, error_code AS errorCode FROM publish_jobs WHERE id IN (?, ?)')
    .all(stalePost.jobId, staleShare.jobId) as Array<{ id: string; state: string; errorCode: string | null }>;
  expect(states.find((row) => row.id === stalePost.jobId)).toMatchObject({ state: 'failed', errorCode: 'EPOCH_STALE' });
  expect(states.find((row) => row.id === staleShare.jobId)).toMatchObject({ state: 'failed', errorCode: 'EPOCH_STALE' });
  // 旧任务没有留下文章或分享，也没有撤下任何现有内容。
  expect(db.prepare("SELECT COUNT(*) FROM publications WHERE kind = 'post' AND document_id = ?").pluck().get(grandId)).toBe(0);
  expect(db.prepare("SELECT COUNT(*) FROM publications WHERE kind = 'share' AND document_id = ?").pluck().get(rootId)).toBe(0);
});

it('基线之后线上已更新时返回 BASE_CONFLICT，未更新的基线可继续发布', async () => {
  // 两篇文章各发两版：根文档 v1→v2 变新，子文档 v1→v2 反而变旧。
  await publish([
    { ...docs[0]!, text: '根文档第一版', treePath: `/${rootId}`, siblingOrder: 0, sourceUpdatedAt: 1000 },
    { ...docs[1]!, text: '子文档第一版', treePath: `/${rootId}/${childId}`, siblingOrder: 0, sourceUpdatedAt: 2000 },
  ]);
  await publish([
    { ...docs[0]!, text: '根文档第二版', treePath: `/${rootId}`, siblingOrder: 0, sourceUpdatedAt: 2000 },
    { ...docs[1]!, text: '子文档第二版', treePath: `/${rootId}/${childId}`, siblingOrder: 0, sourceUpdatedAt: 1000 },
  ]);
  const rootBase = revisionIds(rootId)[0]!;
  const childBase = revisionIds(childId)[0]!;

  // 两个在途任务都基于第一版，线上已各自换过版本。
  const conflictPost = publishManifestSchema.parse(manifest([
    { ...docs[0]!, text: '旧内容', treePath: `/${rootId}`, siblingOrder: 0, sourceUpdatedAt: 1500 },
  ], { treePath: `/${rootId}`, baseRevisionId: rootBase }));
  const allowedPost = publishManifestSchema.parse(manifest([
    { ...docs[1]!, text: '子文档新内容', treePath: `/${rootId}/${childId}`, siblingOrder: 0, sourceUpdatedAt: 1500 },
  ], { documentId: childId, treePath: `/${rootId}/${childId}`, baseRevisionId: childBase }));
  const bodies = new Map([[rootId, html('旧内容')], [childId, html('子文档新内容')]]);
  await queueStale(conflictPost, bodies);
  await queueStale(allowedPost, bodies);

  // 用另一个根的范围发布触发队列，不会撤下这两篇文章。
  await publish([{ id: outsideId, title: '站外', hpath: '/站外', text: '触发器', treePath: `/${outsideId}`, siblingOrder: 0 }],
    `/${outsideId}`, outsideId);

  // 根文档保留较新的第二版；子文档的基线比当前新，允许继续发布。
  expect((await app.inject(`/blog/${rootId}`)).body).toContain('根文档第二版');
  expect((await app.inject(`/blog/${childId}`)).body).toContain('子文档新内容');
  const states = db.prepare('SELECT id, state, error_code AS errorCode FROM publish_jobs WHERE id IN (?, ?)')
    .all(conflictPost.jobId, allowedPost.jobId) as Array<{ id: string; state: string; errorCode: string | null }>;
  expect(states.find((row) => row.id === conflictPost.jobId)).toMatchObject({ state: 'failed', errorCode: 'BASE_CONFLICT' });
  expect(states.find((row) => row.id === allowedPost.jobId)).toMatchObject({ state: 'done' });
});

it('设备下线文章后阅读页返回 410，已发布列表在历史筛选中标记已下线', async () => {
  const batch = [
    { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 },
    { ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0 },
  ];
  const result = await publish(batch, `/${rootId}`, rootId);
  const alias = result.posts.find((entry) => entry.documentId === childId)!.alias;

  const records = (filter: 'active' | 'history') => app.inject({ url: `/api/device/records?filter=${filter}`,
    headers: { authorization: device.authorization } });
  const list = async (filter: 'active' | 'history') =>
    (await records(filter)).json().data.records as Array<Record<string, unknown>>;

  const record = (await list('active')).find((row) => row.kind === 'post' && row.documentId === childId)!;
  expect(record).toMatchObject({ status: 'active', alias, path: `/blog/${alias}`, title: '第一章' });

  expect((await app.inject({ method: 'POST', url: `/api/device/posts/${record.publicationId}/withdraw` })).statusCode).toBe(401);
  const withdraw = await app.inject({ method: 'POST', url: `/api/device/posts/${record.publicationId}/withdraw`,
    headers: { authorization: device.authorization } });
  expect(withdraw.statusCode).toBe(200);
  expect(withdraw.json().data).toEqual({ publicationId: record.publicationId, status: 'withdrawn' });
  expect((await app.inject(`/blog/${alias}`)).statusCode).toBe(410);
  expect(await list('active')).not.toContainEqual(expect.objectContaining({ documentId: childId }));
  expect(await list('history')).toContainEqual(expect.objectContaining({
    publicationId: record.publicationId, documentId: childId, alias, status: 'withdrawn',
  }));

  // 自动更新与「仅更新」都带 no-withdraw：后台扫描不得把作者下线的文章重新公开。
  for (const doc of batch) textById.set(doc.id, doc.text);
  const silent = manifest(batch, { treePath: `/${rootId}` });
  // 预览与提交同源：带 withdraw=0 时不能把已下线文章算作将要新增。
  const previewOf = (query = '') => app.inject({ method: 'POST', url: `/api/publish/preview${query}`,
    headers: { authorization: device.authorization }, payload: { target: silent.target, documents: silent.documents } });
  const addedIds = async (query?: string) => ((await previewOf(query)).json().data.added as { documentId: string }[])
    .map((item) => item.documentId);
  expect(await addedIds()).toContain(childId);
  expect(await addedIds('?withdraw=0')).not.toContain(childId);
  expect((await upload(silent, undefined, true)).statusCode).toBe(202);
  expect((await finished(silent.jobId)).state).toBe('done');
  expect((await app.inject(`/blog/${alias}`)).statusCode).toBe(410);
  expect(await list('active')).not.toContainEqual(expect.objectContaining({ documentId: childId }));

  // 下线只撤下线上版本；作者确认的完整发布仍会恢复原地址。
  await publish(batch, `/${rootId}`, rootId);
  expect((await app.inject(`/blog/${alias}`)).statusCode).toBe(200);
  expect(await list('active')).toContainEqual(expect.objectContaining({
    publicationId: record.publicationId, documentId: childId, status: 'active',
  }));
});

it('已发布列表不把没有正文的父文档算作可访问记录', async () => {
  // 父文档正文为空时只作目录节点，阅读页按 has_body 返回 404。
  const result = await publish([
    { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0 },
    { ...docs[1]!, text: '&nbsp;', treePath: `/${rootId}/${childId}`, siblingOrder: 0 },
  ], `/${rootId}`, rootId);
  const alias = result.posts.find((entry) => entry.documentId === childId)!.alias;
  expect((await app.inject(`/blog/${alias}`)).statusCode).toBe(404);

  const list = async (filter: 'active' | 'history') => (await app.inject({ url: `/api/device/records?filter=${filter}`,
    headers: { authorization: device.authorization } })).json().data.records as Array<Record<string, unknown>>;
  expect(await list('active')).not.toContainEqual(expect.objectContaining({ documentId: childId }));
  expect(await list('history')).toContainEqual(expect.objectContaining({ documentId: childId, status: 'withdrawn' }));
});

it('关系图只输出公开文章之间的引用，未发布的一端整体消失', async () => {
  root('graph', `/${rootId}`, '技术笔记', 0);
  const blockB = '20261203130000-graphb1';
  const blockC = '20261203130001-graphc1';
  await publish([
    // 首篇同时引用 B 和 C 的块。
    { ...docs[0]!, treePath: `/${rootId}`, siblingOrder: 0,
      body: `<p>参见 <span data-type="block-ref" data-ref-id="${blockB}">B</span>`
        + `<span data-type="block-ref" data-ref-id="${blockC}">C</span></p>` },
    { ...docs[1]!, treePath: `/${rootId}/${childId}`, siblingOrder: 0,
      body: `<div data-node-id="${blockB}"><p>B 的块</p></div>` },
    { ...docs[2]!, treePath: `/${rootId}/${childId}/${grandId}`, siblingOrder: 0,
      body: `<div data-node-id="${blockC}"><p>C 的块</p></div>` },
  ]);
  // C 回到草稿：它的节点和指向它的边都必须一起消失。
  db.prepare("UPDATE posts SET status = 'draft' WHERE alias = ?").run(grandId);
  const publicationOf = (alias: string) =>
    db.prepare('SELECT publication_id FROM posts WHERE alias = ?').pluck().get(alias) as string;
  const [a, b, c] = [publicationOf(rootId), publicationOf(childId), publicationOf(grandId)];

  const response = await app.inject('/api/graph?recent=10');
  expect(response.statusCode).toBe(200);
  const graph = response.json() as { nodes: Array<{ id: string; title: string; url: string }>;
    links: Array<{ source: string; target: string }> };
  expect(graph.nodes.map((node) => node.id).sort()).toEqual([a, b].sort());
  expect(graph.links).toEqual([{ source: a, target: b }]);
  expect(graph.nodes.find((node) => node.id === b)?.url).toBe(`/blog/${childId}`);
  // C 的版本 ID、标题和别名都不能出现在响应的任何字段里。
  expect(response.body).not.toContain(c);
  expect(response.body).not.toContain(docs[2]!.title);

  // 局部请求从任意一端出发都得到同一张子图。
  for (const alias of [rootId, childId]) {
    const local = await app.inject(`/api/graph/${alias}`);
    expect(local.statusCode).toBe(200);
    expect((local.json() as typeof graph).nodes.map((node) => node.id).sort()).toEqual([a, b].sort());
  }
  // 草稿自身和未知地址都不提供局部关系。
  expect((await app.inject(`/api/graph/${grandId}`)).statusCode).toBe(404);
  expect((await app.inject('/api/graph/no-such-post')).statusCode).toBe(404);

  // 关系图页的文字列表由服务端渲染：脚本不执行时它就是全部内容，画布保持收起。
  const page = await app.inject('/graph');
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('aria-current="page">关系图</a>');
  expect(page.body).toMatch(/<div class="graph-stage" data-graph-stage hidden>/);
  expect(page.body).toContain(`/blog/${rootId}`);
  expect(page.body).toContain(`/blog/${childId}`);
  expect(page.body).not.toContain(`/blog/${grandId}`);

  // 文章页局部图：只画本篇及其一跳邻居，且挂在原来的「引用这篇文章」列表之上（AC8）。
  const article = await app.inject(`/blog/${childId}`);
  expect(article.statusCode).toBe(200);
  expect(article.body).toContain(`data-graph-src="/api/graph/${childId}"`);
  expect(article.body).toContain('graph-stage graph-stage-compact');
  expect(article.body).toContain('<h2 class="graph-heading">关系图</h2>');
  // 紧凑变体不渲染文字列表和「加载更多」，降级内容就是下面的引用列表。
  expect(article.body).not.toContain('class="graph-list"');
  expect(article.body).not.toContain('class="graph-more"');
  expect(article.body.indexOf('data-graph-stage')).toBeLessThan(article.body.indexOf('id="backlinks-heading"'));
  // 没有反链的文章不显示这张图，避免留一个空区块。
  const lonely = await app.inject(`/blog/${rootId}`);
  expect(lonely.body).not.toContain('data-graph-stage');
});


