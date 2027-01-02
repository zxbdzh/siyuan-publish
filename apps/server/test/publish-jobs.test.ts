import { createHash, randomUUID, scryptSync } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { load } from 'cheerio';
import { AUTO_SHARE_PROTOCOL_VERSION, publishManifestSchema, SHARE_FILE_MIB, type DynamicScope } from '@siyuan-publish/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';

const api = '/api/publish/jobs';
const html = Buffer.from('<p>合成文档</p>');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ioAAAAASUVORK5CYII=', 'base64');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const documentId = '20261203120000-g2p4zkn';
let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let config: Config;
let authorDevice: ReturnType<typeof addDevice>;

function addDevice() {
  const id = randomUUID();
  const token = randomToken();
  db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, '合成设备', 'test', hashToken(token), Date.now());
  return { id, authorization: `Bearer ${token}` };
}

function fixture(baseRevisionId: string | null = null) {
  return {
    protocol: 1, jobId: randomUUID(), deviceId: authorDevice.id, deviceEpoch: 0, kind: 'share',
    target: { documentId, notebookId: documentId, scope: 'doc', rootPath: '/' },
    baseRevisionId, sourceUpdatedAt: 1000,
    documents: [{ documentId, title: '合成文档', hpath: '/合成文档', htmlPath: 'docs/source.html',
      digest: digest(html), assets: [{ path: 'assets/pixel.png', size: png.length, hash: digest(png), mime: 'image/png' }],
      sourceUpdatedAt: 1000 }],
  };
}

const files = [
  { path: 'docs/source.html', type: 'text/html', bytes: html },
  { path: 'assets/pixel.png', type: 'image/png', bytes: png },
];

function upload(manifest: unknown, parts: readonly (typeof files)[number][] = files, options: { key?: string; authorization?: string; incomplete?: boolean } = {}) {
  const boundary = `publish-test-${randomUUID()}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${JSON.stringify(manifest)}\r\n`),
    ...parts.flatMap(({ path, type, bytes }) => [
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path}"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes, Buffer.from('\r\n'),
    ]),
    ...(options.incomplete ? [] : [Buffer.from(`--${boundary}--\r\n`)]),
  ]);
  return app.inject({ method: 'POST', url: api, headers: {
    'content-type': `multipart/form-data; boundary=${boundary}`,
    authorization: options.authorization ?? authorDevice.authorization,
    ...(options.key === undefined ? {} : { 'idempotency-key': options.key }),
  }, payload });
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-intake-'));
  db = await openDatabase(dataDir);
  config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
    siteUrl: 'https://publish.example.test', githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'fixture-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  authorDevice = addDevice();
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function finished(id: string, origin?: string) {
  let data;
  for (let attempt = 0; attempt < 150; attempt++) {
    const response = origin ? await fetch(`${origin}${api}/${id}`, { headers: { authorization: authorDevice.authorization } }) : await statusFor(id);
    expect('status' in response ? response.status : response.statusCode).toBe(200);
    data = (await response.json()).data;
    if (!['queued', 'running'].includes(data.state)) return data;
    await delay(20);
  }
  throw new Error(`任务未结束：${JSON.stringify(data)}`);
}

it('设备上传后得到分享链接，访客立即可阅读处理后的正文', async () => {
  const manifest = fixture();
  const body = Buffer.from('<h2 id="intro">合成正文</h2><script>应移除</script><a href="siyuan://blocks/20261203120000-g2p4zkn">本地引用</a><table><tr><th scope="col">日期</th></tr><tr><td>周六</td></tr></table>');
  manifest.documents[0]!.digest = digest(body);
  manifest.documents[0]!.title = '合成文档 <示例>';
  const accepted = await upload(manifest, [{ ...files[0]!, bytes: body }, files[1]!]);
  expect(accepted.json().data).toEqual({ jobId: manifest.jobId, state: 'queued' });
  const result = await finished(manifest.jobId);
  expect(result).toMatchObject({ state: 'done', revisionId: expect.any(String), publicationId: expect.any(String),
    shareUrl: expect.stringMatching(/^https:\/\/publish\.example\.test\/p\/[\w-]{22}$/) });
  const page = await app.inject(new URL(result.shareUrl).pathname);
  expect(page.statusCode).toBe(200);
  expect(page.headers).toMatchObject({ 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' });
  expect(page.body).toContain('合成文档 &lt;示例&gt;');
  expect(page.body).toContain('<h2 id="article-intro">合成正文</h2>');
  expect(page.body).toContain('<span class="ref-unavailable" data-ref-id="20261203120000-g2p4zkn">本地引用</span>');
  expect(page.body).not.toContain('应移除');
  const $ = load(page.body);
  const table = $('main [role="region"][tabindex="0"][aria-label="表格"] table');
  expect(table.find('th[scope="col"]').text()).toBe('日期');
  expect(table.find('td').text()).toBe('周六');
  // 默认的仅链接分享不输出分享卡（AC2）。
  expect($('meta[property^="og:"]').length).toBe(0);
});

it('公开分享输出分享卡，站内封面带分享短码才能匿名取到', async () => {
  const manifest = { ...fixture(), protocol: 2, access: { visibility: 'public' } };
  const body = Buffer.from('<p>公开分享正文</p><img src="assets/pixel.png">');
  manifest.documents[0]!.digest = digest(body);
  manifest.documents[0]!.summary = '公开分享摘要';
  expect((await upload(manifest, [{ ...files[0]!, bytes: body }, files[1]!])).statusCode).toBe(202);
  const result = await finished(manifest.jobId);
  const path = new URL(result.shareUrl).pathname;
  const page = await app.inject(path);
  expect(page.statusCode).toBe(200);
  const $ = load(page.body);
  expect($('meta[property="og:title"]').attr('content')).toBe('合成文档');
  expect($('meta[property="og:description"]').attr('content')).toBe('公开分享摘要');
  expect($('link[rel="canonical"]').attr('href')).toBe(`https://publish.example.test${path}`);

  const ogImage = $('meta[property="og:image"]').attr('content') ?? '';
  expect(ogImage).toBe(`https://publish.example.test/assets/${digest(png)}/pixel.png?share=${path.slice(3)}`);
  const image = new URL(ogImage);
  const served = await app.inject(image.pathname + image.search);
  expect(served.statusCode).toBe(200);
  expect(served.rawPayload).toEqual(png);

  // 正文没有插图时退回生成的标题卡，和文章页的规则一致。
  const plain = { ...fixture(), protocol: 2, access: { visibility: 'public' as const } };
  const plainBody = Buffer.from('<p>公开分享没有插图</p>');
  plain.documents[0]!.digest = digest(plainBody);
  expect((await upload(plain, [{ ...files[0]!, bytes: plainBody }, files[1]!])).statusCode).toBe(202);
  const plainResult = await finished(plain.jobId);
  const plainImage = load((await app.inject(new URL(plainResult.shareUrl).pathname)).body)
    ('meta[property="og:image"]').attr('content') ?? '';
  expect(plainImage).toMatch(/^https:\/\/publish\.example\.test\/static\/og\/[0-9a-f]{16}\.png$/);
  const card = new URL(plainImage);
  const rendered = await app.inject(card.pathname);
  expect(rendered.statusCode).toBe(200);
  expect(rendered.headers['content-type']).toBe('image/png');
});

it('一条树分享只展示清单中的文档，并校验子文档的读取地址', async () => {
  const manifest = fixture();
  const childId = '20261203120001-g2p4zkn';
  const childHtml = Buffer.from('<p>这是子文档正文</p>');
  const treePath = `/20261203120002-g2p4zkn/${documentId}`;
  const rootPath = '/未选中的上级标题/合成文档';
  const tree = { ...manifest, target: { ...manifest.target, scope: 'tree', rootPath, treePath }, documents: [
    { ...manifest.documents[0]!, hpath: rootPath, treePath, siblingOrder: 0 },
    { ...manifest.documents[0]!, documentId: childId, title: '合成子文档', hpath: `${rootPath}/合成子文档`,
      htmlPath: 'docs/child.html', digest: digest(childHtml), assets: [], treePath: `${treePath}/${childId}`, siblingOrder: 0 },
  ] };
  // 旧博客没有独立的笔记本位置，仍从共用文档读取。分享移动后的源笔记不得改变原目录。
  const originalNotebook = '20261203110000-g2p4zkn';
  const legacy = { ...fixture(), kind: 'post', target: { ...manifest.target, scope: 'tree', notebookId: originalNotebook }, documents: [
    { ...manifest.documents[0]!, documentId: childId, title: '原博客文章', hpath: '/原博客文章' },
  ] };
  expect((await upload(legacy)).statusCode).toBe(202);
  expect((await finished(legacy.jobId)).state).toBe('done');
  db.prepare('UPDATE posts SET notebook_id = NULL, hpath = NULL WHERE alias = ?').run(childId);
  const addRoot = db.prepare(`INSERT INTO blog_roots (id, notebook_id, path, nav_name, sort_order, enabled, created_at, updated_at)
    VALUES (?, ?, '/', ?, 0, 1, 0, 0)`);
  addRoot.run('original', originalNotebook, '原博客目录');
  addRoot.run('relocated', manifest.target.notebookId, '移动后的笔记本');
  const blogLink = `/blog/${childId}`;
  expect((await app.inject('/blog/roots/original')).body).toContain(blogLink);

  expect((await upload(tree, [...files, { path: 'docs/child.html', type: 'text/html', bytes: childHtml }])).statusCode).toBe(202);
  const result = await finished(tree.jobId);
  expect(result.state).toBe('done');
  expect((await app.inject('/blog/roots/original')).body).toContain(blogLink);
  expect((await app.inject('/blog/roots/relocated')).body).not.toContain(blogLink);
  const path = new URL(result.shareUrl).pathname;
  const root = await app.inject(path);
  const $ = load(root.body);
  const nav = $('main > article + .share-side nav[aria-label="分享文档"]');
  expect(nav.find('details > summary').text()).toContain('分享文档');
  expect(nav.find('a').map((_, a) => $(a).text()).get()).toEqual(['合成文档', '合成子文档']);
  expect(nav.find('a[aria-current="page"]').text()).toBe('合成文档');
  expect(root.body).not.toContain('未选中的上级标题');
  expect(nav.find('a').map((_, a) => $(a).attr('class')).get()).toEqual(['share-depth-0', 'share-depth-1']);
  const child = await app.inject(nav.find('a').last().attr('href')!);
  expect(child.body).toContain('这是子文档正文');
  expect(child.body).not.toContain('未选中的上级标题');
  expect(load(child.body)('nav[aria-label="分享文档"] a[aria-current="page"]').text()).toBe('合成子文档');
  expect((await app.inject(`${path}?doc=20261203120002-g2p4zkn`)).statusCode).toBe(404);
});

it('密码保护同时适用于正文与附件，改密和到期会使已解锁凭据失效', async () => {
  const password = '合成访问密码-一';
  const nextPassword = '合成访问密码-二';
  const manifest = { ...fixture(), protocol: 2, access: { visibility: 'password', password } };
  const body = Buffer.from('<p>受保护的合成正文</p><img src="assets/pixel.png">');
  manifest.documents[0]!.digest = digest(body);
  const parts = [{ ...files[0]!, bytes: body }, files[1]!];
  const options = { key: manifest.jobId };
  expect((await upload(manifest, parts, options)).statusCode).toBe(202);
  const retried = { ...manifest, jobId: randomUUID() };
  const replay = await upload(retried, parts, options);
  expect(replay.statusCode).toBe(202);
  expect(replay.json().data.jobId).toBe(manifest.jobId);
  const conflict = await upload({ ...retried, access: { ...manifest.access, password: nextPassword } }, parts, options);
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json().code).toBe('PUBLISH_JOB_CONFLICT');
  const result = await finished(manifest.jobId);
  const storedPassword = db.prepare('SELECT password_hash FROM shares WHERE publication_id = ?').pluck();
  expect(storedPassword.get(result.publicationId)).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
  const path = new URL(result.shareUrl).pathname;
  const unlock = (value: string) => app.inject({ method: 'POST', url: `${path}/unlock`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ password: value }).toString() });
  const locked = await app.inject(path);
  expect(locked.statusCode).toBe(401);
  expect(locked.body).not.toContain('受保护的合成正文');
  const contents = (cookie = '') => app.inject({ method: 'POST', url: path + '/contents', headers: { cookie },
    payload: { documentId: manifest.target.documentId, query: '受保护' } });
  expect((await contents()).statusCode).toBe(404);
  const lockPage = load(locked.body);
  expect(lockPage('main form').attr('action')).toBe(`${path}/unlock`);
  expect(lockPage('main form input[name="password"]').attr('type')).toBe('password');
  const wrong = await unlock('错误密码');
  expect(wrong.statusCode).toBe(401);
  expect(load(wrong.body)('main form [role="alert"]').text()).toBe('密码不正确。');
  const unlocked = await unlock(password);
  expect(unlocked.statusCode).toBe(303);
  const cookie = unlocked.cookies[0];
  expect(cookie).toMatchObject({ httpOnly: true, path: '/', secure: true });
  const headers = { cookie: `${cookie!.name}=${cookie!.value}` };
  const readable = await app.inject({ url: path, headers });
  expect(readable.body).toContain('受保护的合成正文');
  expect((await contents(headers.cookie)).statusCode).toBe(200);
  // 密码分享即使解锁也不输出分享卡（AC2）。
  expect(load(readable.body)('meta[property^="og:"]').length).toBe(0);
  const asset = load(readable.body)('article img').attr('src')!;
  expect((await app.inject(asset)).statusCode).toBe(404);
  expect((await app.inject({ url: asset, headers })).rawPayload).toEqual(png);

  const now = Date.now();
  const authorToken = randomToken();
  db.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '42', 'author', ?)").run(now);
  db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), hashToken(authorToken), now, now + 60_000, now);
  const change = await app.inject({ method: 'PATCH', url: `/api/shares/${result.publicationId}`,
    headers: { cookie: `__Host-siyuan-session=${authorToken}`, origin: config.siteUrl }, payload: { password: nextPassword } });
  expect(change.statusCode).toBe(200);
  expect(storedPassword.get(result.publicationId)).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
  expect((await unlock(password)).statusCode).toBe(401);
  expect((await contents(headers.cookie)).statusCode).toBe(404);
  expect((await app.inject({ url: path, headers })).statusCode).toBe(401);
  expect((await app.inject({ url: asset, headers })).statusCode).toBe(404);
  const fresh = (await unlock(nextPassword)).cookies[0]!;
  const freshHeaders = { cookie: `${fresh.name}=${fresh.value}` };
  expect((await app.inject({ url: path, headers: freshHeaders })).statusCode).toBe(200);

  // 模拟时间越过截止点，不让测试依赖几秒内的真实调度。
  db.prepare('UPDATE shares SET expires_at = ? WHERE publication_id = ?').run(Date.now() - 1, result.publicationId);
  expect((await app.inject({ url: path, headers: freshHeaders })).statusCode).toBe(404);
  expect((await contents(freshHeaders.cookie)).statusCode).toBe(404);
  expect((await app.inject({ url: asset, headers: freshHeaders })).statusCode).toBe(404);
});

it('再次新建不覆盖固定分享，指定版本才沿用原链接更新', async () => {
  const first = fixture();
  expect((await upload(first)).statusCode).toBe(202);
  const original = await finished(first.jobId);
  expect(original.state).toBe('done');
  const originalUrl = new URL(original.shareUrl).pathname;

  const separate = fixture();
  separate.documents[0]!.title = '另一条固定分享';
  expect((await upload(separate)).statusCode).toBe(202);
  const second = await finished(separate.jobId);
  expect(second.shareUrl).not.toBe(original.shareUrl);
  expect((await app.inject(originalUrl)).body).not.toContain('另一条固定分享');

  const listUrl = `/api/device/shares/${documentId}`;
  const list = () => app.inject({ url: listUrl, headers: { authorization: authorDevice.authorization } });
  expect((await app.inject(listUrl)).statusCode).toBe(401);
  const listed = await list();
  expect(listed.statusCode).toBe(200);
  expect(listed.headers['cache-control']).toBe('no-store');
  expect(listed.json().data.shares).toEqual(expect.arrayContaining([
    expect.objectContaining({ shareUrl: originalUrl, revisionId: original.revisionId, hasDirectory: false,
      publicationId: original.publicationId, membersComplete: true,
      members: [{ documentId, title: '合成文档', treePath: null, position: 0 }] }),
    expect.objectContaining({ shareUrl: new URL(second.shareUrl).pathname, revisionId: second.revisionId, hasDirectory: false }),
  ]));
  const update = fixture(listed.json().data.shares.find((entry: { shareUrl: string }) => entry.shareUrl === originalUrl).revisionId);
  update.documents[0]!.title = '替换第一条分享';
  expect((await upload(update)).statusCode).toBe(202);
  const updated = await finished(update.jobId);
  expect(updated).toMatchObject({ state: 'done', shareUrl: original.shareUrl, publicationId: original.publicationId });
  expect(updated.revisionId).not.toBe(original.revisionId);
  expect(await finished(first.jobId)).toEqual(original);
  expect((await app.inject(originalUrl)).body).toContain('替换第一条分享');
  expect((await app.inject(new URL(second.shareUrl).pathname)).body).toContain('另一条固定分享');

  const unchanged = { ...update, jobId: randomUUID(), baseRevisionId: updated.revisionId };
  expect((await upload(unchanged)).statusCode).toBe(202);
  expect(await finished(unchanged.jobId)).toEqual({ ...updated, jobId: unchanged.jobId });
  expect((await list()).json().data.shares).toContainEqual(expect.objectContaining({
    shareUrl: originalUrl, revisionId: updated.revisionId, hasDirectory: false,
  }));

  db.prepare('UPDATE shares SET expires_at = ? WHERE publication_id = ?').run(Date.now() - 1, second.publicationId);
  db.prepare('UPDATE shares SET revoked_at = ? WHERE publication_id = ?').run(Date.now(), original.publicationId);
  expect((await list()).json().data.shares).toEqual([]);
  const stale = { ...update, jobId: randomUUID(), baseRevisionId: updated.revisionId };
  expect((await upload(stale)).statusCode).toBe(202);
  expect(await finished(stale.jobId)).toMatchObject({ state: 'failed', errorCode: 'NOT_FOUND' });

  db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').run(Date.now(), authorDevice.id);
  const revoked = await list();
  expect(revoked.statusCode).toBe(401);
  expect(revoked.json().code).toBe('DEVICE_REVOKED');
});

it('基线之后线上已有更新版本时，旧任务返回 BASE_CONFLICT 且不覆盖', async () => {
  const first = fixture();
  expect((await upload(first)).statusCode).toBe(202);
  const v1 = await finished(first.jobId);

  const v2Body = Buffer.from('<p>第二版正文</p>');
  const v2 = fixture(v1.revisionId);
  v2.sourceUpdatedAt = 2000;
  v2.documents[0]!.sourceUpdatedAt = 2000;
  v2.documents[0]!.digest = digest(v2Body);
  expect((await upload(v2, [{ ...files[0]!, bytes: v2Body }, files[1]!])).statusCode).toBe(202);
  const v2Result = await finished(v2.jobId);
  expect(v2Result.state).toBe('done');

  // 基于第一版的在途任务晚到：线上已是第二版，旧正文不得覆盖。
  const staleBody = Buffer.from('<p>旧任务正文</p>');
  const stale = fixture(v1.revisionId);
  stale.sourceUpdatedAt = 1500;
  stale.documents[0]!.digest = digest(staleBody);
  expect((await upload(stale, [{ ...files[0]!, bytes: staleBody }, files[1]!])).statusCode).toBe(202);
  expect(await finished(stale.jobId)).toMatchObject({ state: 'failed', errorCode: 'BASE_CONFLICT' });

  const page = await app.inject(new URL(v2Result.shareUrl).pathname);
  expect(page.body).toContain('第二版正文');
  expect(page.body).not.toContain('旧任务正文');
});

it('多篇分享时间戳相同时，旧基线任务不能覆盖已更新的子文档', async () => {
  const childId = '20261203120001-g2p4zkn';
  const rootPath = '/合成笔记本';
  const treePath = `/${documentId}`;
  const rootDoc = { ...fixture().documents[0]!, hpath: rootPath, treePath, siblingOrder: 0 };
  const childHtmlV1 = Buffer.from('<p>子文档第一版</p>');
  const childDoc = { ...rootDoc, documentId: childId, title: '合成子文档', htmlPath: 'docs/child.html',
    digest: digest(childHtmlV1), assets: [], treePath: `${treePath}/${childId}`, siblingOrder: 0, sourceUpdatedAt: 1000 };
  const base = { ...fixture(), target: { ...fixture().target, scope: 'tree', rootPath, treePath },
    sourceUpdatedAt: 2000, documents: [{ ...rootDoc, sourceUpdatedAt: 2000 }, childDoc] };
  const childFile = { path: 'docs/child.html', type: 'text/html', bytes: childHtmlV1 };
  expect((await upload(base, [...files, childFile])).statusCode).toBe(202);
  const v1 = await finished(base.jobId);

  const childHtmlV2 = Buffer.from('<p>子文档第二版</p>');
  const v2 = { ...base, jobId: randomUUID(), baseRevisionId: v1.revisionId,
    documents: [base.documents[0]!, { ...childDoc, digest: digest(childHtmlV2) }] };
  expect((await upload(v2, [...files, { ...childFile, bytes: childHtmlV2 }])).statusCode).toBe(202);
  const updated = await finished(v2.jobId);
  expect(updated).toMatchObject({ state: 'done', shareUrl: v1.shareUrl });

  const staleHtml = Buffer.from('<p>旧在途任务正文</p>');
  const stale = { ...base, jobId: randomUUID(), baseRevisionId: v1.revisionId,
    documents: [base.documents[0]!, { ...childDoc, digest: digest(staleHtml) }] };
  expect((await upload(stale, [...files, { ...childFile, bytes: staleHtml }])).statusCode).toBe(202);
  expect(await finished(stale.jobId)).toMatchObject({ state: 'failed', errorCode: 'BASE_CONFLICT' });
  const page = await app.inject(new URL(v1.shareUrl).pathname);
  const childPath = load(page.body)('nav[aria-label="分享文档"] a').last().attr('href');
  expect(childPath).toBeTruthy();
  const childPage = await app.inject(childPath!);
  expect(childPage.body).toContain('子文档第二版');
  expect(childPage.body).not.toContain('旧在途任务正文');
});

it('W4 更新指定旧成员、手动增减和单篇扩展均保留原分享设置，任务篇数独立于后续版本', async () => {
  const expiresAt = Date.now() + 60_000;
  const first = { ...fixture(), protocol: 2, access: { visibility: 'password', password: '合成范围密码', expiresAt } };
  expect((await upload(first)).statusCode).toBe(202);
  const original = await finished(first.jobId);
  expect(original.documentCount).toBe(1);
  const url = new URL(original.shareUrl).pathname;
  const settings = () => db.prepare('SELECT visibility, password_hash, expires_at FROM shares WHERE publication_id = ?').get(original.publicationId);
  const originalSettings = settings();
  const list = async () => (await app.inject({ url: `/api/device/shares/${documentId}`,
    headers: { authorization: authorDevice.authorization } })).json().data.shares[0];
  // 模拟历史任务尚未持久化篇数，仍按自己的版本准确返回单篇。
  db.prepare('UPDATE publish_jobs SET result_json = NULL WHERE id = ?').run(first.jobId);
  expect((await list()).membersComplete).toBe(true);
  expect(await finished(first.jobId)).toEqual(original);

  const treePath = `/${documentId}`;
  const children = ['20261203120001-g2p4zkn', '20261203120002-g2p4zkn', '20261203120003-g2p4zkn'].map((id, index) => {
    const bytes = Buffer.from(`<p>子文档 ${index + 1}</p>`);
    const path = `docs/child-${index}.html`;
    return { file: { path, type: 'text/html', bytes }, doc: { ...fixture().documents[0]!, documentId: id,
      title: `子文档 ${index + 1}`, htmlPath: path, digest: digest(bytes), assets: [],
      treePath: `${treePath}/${id}`, siblingOrder: index, hpath: `/合成文档/子文档 ${index + 1}` } };
  });
  const target = { ...first.target, scope: 'tree', treePath, rootPath: '/合成文档' };
  const root = { ...first.documents[0]!, treePath, siblingOrder: 0 };
  const tree = { ...fixture(original.revisionId), protocol: 2, target,
    documents: [root, ...children.slice(0, 2).map(({ doc }) => doc)] };
  expect((await upload(tree, [...files, ...children.slice(0, 2).map(({ file }) => file)])).statusCode).toBe(202);
  const expanded = await finished(tree.jobId);
  expect(expanded).toMatchObject({ state: 'done', documentCount: 3, shareUrl: original.shareUrl, publicationId: original.publicationId });
  expect(await list()).toMatchObject({ publicationId: original.publicationId, revisionId: expanded.revisionId,
    hasDirectory: true, membersComplete: true, visibility: 'password', hasPassword: true, expiresAt,
    members: tree.documents.map(({ documentId, title, treePath }, position) => ({ documentId, title, treePath, position })) });

  const modifiedBody = Buffer.from('<p>已更新主文档</p>');
  const modified = { ...tree, jobId: randomUUID(), baseRevisionId: expanded.revisionId,
    documents: [{ ...root, digest: digest(modifiedBody) }, ...tree.documents.slice(1)] };
  expect((await upload(modified, [{ ...files[0]!, bytes: modifiedBody }, files[1]!, ...children.slice(0, 2).map(({ file }) => file)])).statusCode).toBe(202);
  const updated = await finished(modified.jobId);
  expect(updated).toMatchObject({ state: 'done', documentCount: 3, shareUrl: original.shareUrl });
  expect(settings()).toEqual(originalSettings);
  expect((await app.inject(url)).statusCode).toBe(401);
  const unlocked = await app.inject({ method: 'POST', url: `${url}/unlock`, headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ password: '合成范围密码' }).toString() });
  expect(unlocked.statusCode).toBe(303);
  const headers = { cookie: `${unlocked.cookies[0]!.name}=${unlocked.cookies[0]!.value}` };
  expect((await app.inject({ url, headers })).body).toContain('已更新主文档');
  const childUrl = (index: number) => `${url}?doc=${children[index]!.doc.documentId}`;
  expect((await app.inject({ url: childUrl(2), headers })).statusCode).toBe(404);

  const manual = { ...tree, jobId: randomUUID(), baseRevisionId: updated.revisionId,
    documents: [modified.documents[0]!, children[1]!.doc, children[2]!.doc] };
  expect((await upload(manual, [{ ...files[0]!, bytes: modifiedBody }, files[1]!, ...children.slice(1).map(({ file }) => file)])).statusCode).toBe(202);
  const changed = await finished(manual.jobId);
  expect(changed).toMatchObject({ state: 'done', documentCount: 3, shareUrl: original.shareUrl });
  expect(settings()).toEqual(originalSettings);
  expect((await app.inject({ url: childUrl(0), headers })).statusCode).toBe(404);
  expect((await app.inject({ url: childUrl(2), headers })).body).toContain('子文档 3');
  expect(await finished(first.jobId)).toEqual(original);
  expect(await finished(tree.jobId)).toEqual(expanded);

  // 已知目录残缺时仍显示可读成员，但不能将它当作完整的旧范围。
  db.prepare('DELETE FROM share_revision_documents WHERE revision_id = ? AND position = 2').run(changed.revisionId);
  expect(await list()).toMatchObject({ membersComplete: false, members: [expect.objectContaining({ documentId }),
    expect.objectContaining({ documentId: children[1]!.doc.documentId })] });
});

const autoFixture = (baseRevisionId: string, dynamicScope: DynamicScope = []) => {
  const base = fixture(baseRevisionId);
  return { ...base, protocol: AUTO_SHARE_PROTOCOL_VERSION,
    documents: base.documents.map((doc) => ({ ...doc, dynamicScope })) };
};

const queryScope: DynamicScope = [{ blockId: '20261203120001-query01', kind: 'query', sourceId: '20261203120001-query01',
  viewId: '', rowIds: ['row-1', 'row-2'], fieldIds: [], sourceIds: ['note-1'] }];

async function publishShare(manifest: ReturnType<typeof fixture>, parts = files) {
  expect((await upload(manifest, parts)).statusCode).toBe(202);
  const result = await finished(manifest.jobId);
  expect(result.state).toBe('done');
  return result;
}

it('固定分享自动更新只改基线指向的单篇链接，保留密码和有效期', async () => {
  const expiresAt = Date.now() + 60_000;
  const first = { ...fixture(), protocol: 2, access: { visibility: 'password', password: '合成密码', expiresAt } };
  const original = await publishShare(first);
  const second = await publishShare(fixture());
  const settings = () => db.prepare('SELECT short_id, visibility, password_hash, expires_at FROM shares WHERE publication_id = ?')
    .get(original.publicationId);
  const previousSettings = settings();
  const other = addDevice();
  // 固定分享使用普通授权，博客接管的是另一台设备。
  db.prepare('INSERT INTO publish_state (id, epoch, auto_device_id) VALUES (1, 3, ?)').run(other.id);
  const auto = { ...autoFixture(original.revisionId), deviceEpoch: 3 };
  auto.documents[0]!.title = '只更新第一条分享';
  const result = await publishShare(auto);
  expect(result).toMatchObject({ publicationId: original.publicationId, shareUrl: original.shareUrl });
  expect(result.revisionId).not.toBe(original.revisionId);
  expect(settings()).toEqual(previousSettings);
  expect((await app.inject(new URL(original.shareUrl).pathname)).statusCode).toBe(401);
  const list = await app.inject({ url: `/api/device/shares/${documentId}`, headers: { authorization: authorDevice.authorization } });
  expect(list.json().data).toMatchObject({ automaticShare: true });
  expect(list.json().data.shares).toEqual(expect.arrayContaining([
    expect.objectContaining({ revisionId: result.revisionId, expiresAt, hasPassword: true,
      members: [expect.objectContaining({ title: auto.documents[0]!.title })] }),
    expect.objectContaining({ revisionId: second.revisionId, members: [expect.objectContaining({ title: '合成文档' })] }),
  ]));
  expect(db.prepare('SELECT device_epoch FROM publish_jobs WHERE id = ?').pluck().get(auto.jobId)).toBe(3);
  const identical = { ...auto, jobId: randomUUID(), baseRevisionId: result.revisionId };
  expect(await publishShare(identical)).toMatchObject({ revisionId: result.revisionId });
});

it('旧动态分享须人工确认，相同正文可补录范围，自动缩小后允许重新出现', async () => {
  const legacy = await publishShare(fixture());
  const unchecked = await upload(autoFixture(legacy.revisionId, queryScope));
  expect(unchecked.statusCode).toBe(409);
  expect(unchecked.json().code).toBe('DYNAMIC_SCOPE_EXPANDED');
  const confirmed = await publishShare({ ...autoFixture(legacy.revisionId, queryScope), protocol: 1 });
  expect(confirmed.revisionId).toBe(legacy.revisionId);

  const reduced = autoFixture(confirmed.revisionId, [{ ...queryScope[0]!, rowIds: ['row-1'] }]);
  reduced.documents[0]!.title = '动态结果缩小';
  const updated = await publishShare(reduced);
  expect(updated.revisionId).not.toBe(confirmed.revisionId);
  const back = autoFixture(updated.revisionId, queryScope);
  back.documents[0]!.title = '原来确认的行重新出现';
  const returned = await publishShare(back);
  const expanded = autoFixture(returned.revisionId, [{ ...queryScope[0]!, sourceIds: ['未确认的新来源'] }]);
  const blocked = await upload(expanded);
  expect(blocked.statusCode).toBe(409);
  expect(blocked.json().code).toBe('DYNAMIC_SCOPE_EXPANDED');
  expect((await app.inject(new URL(returned.shareUrl).pathname)).body).toContain(back.documents[0]!.title);
});

it('固定分享恢复历史版本后，继续沿用该版人工确认的动态范围', async () => {
  const first = { ...fixture(), documents: [{ ...fixture().documents[0]!, dynamicScope: queryScope }] };
  const original = await publishShare(first);
  const next = fixture(original.revisionId);
  next.documents[0]!.title = '后续手动版本';
  await publishShare(next);

  const token = randomToken();
  const now = Date.now();
  db.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '42', 'author', ?)").run(now);
  db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), hashToken(token), now, now + 60_000, now);
  const restored = await app.inject({ method: 'POST', url: `/api/history/${original.revisionId}/restore`, payload: {},
    headers: { cookie: `__Host-siyuan-session=${token}`, origin: config.siteUrl, 'content-type': 'application/json' } });
  expect(restored.statusCode).toBe(200);
  const auto = autoFixture(restored.json().data.revisionId, queryScope);
  auto.documents[0]!.title = '恢复后自动更新';
  // 手动恢复之后，不允许后台拿新的基线立即覆盖，也不能影响同源的另一条链接。
  const sibling = await publishShare({ ...first, jobId: randomUUID() });
  expect((await upload(auto)).json().code).toBe('HISTORY_PAUSED');
  const other = autoFixture(sibling.revisionId, queryScope);
  other.documents[0]!.title = '另一条分享仍可自动更新';
  expect(await publishShare(other)).toMatchObject({ shareUrl: sibling.shareUrl });
  const headers = { cookie: `__Host-siyuan-session=${token}`, origin: config.siteUrl, 'content-type': 'application/json' };
  const id = restored.json().data.publicationId;
  const pause = (await app.inject({ url: '/api/history/' + id, headers })).json().data.pause;
  expect(pause.paused).toBe(true);
  const resume = (version: number) => app.inject({ method: 'POST', url: '/api/history/' + id + '/resume',
    headers, payload: { version } });
  expect((await resume(0)).statusCode).toBe(409);
  const resumed = await resume(pause.version);
  expect(resumed.statusCode).toBe(200);
  expect((await upload(auto)).json().code).toBe('PROTECTION_STALE');
  const fresh = { ...auto, protectionVersion: resumed.json().data.version };
  expect(await publishShare(fresh)).toMatchObject({ shareUrl: original.shareUrl });
});

it('固定分享不会接受清单动态范围未覆盖的数据库快照', async () => {
  const original = await publishShare(fixture());
  const auto = autoFixture(original.revisionId);
  const av = [{ blockId: '20261203120000-block01', avId: '20261203120000-av00001',
    viewId: '20261203120000-view001', viewType: 'table',
    columns: [{ id: 'name', name: '名称', type: 'text' }], rows: [{ id: 'extra', cells: [{ text: '未确认的值' }] }] }];
  const rejected = await upload({ ...auto, documents: [{ ...auto.documents[0]!, av }] });
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().code).toBe('DYNAMIC_SCOPE_EXPANDED');
});

const childId = '20261203120001-g2p4zkn';
function treeFixture(baseRevisionId: string | null = null, base = fixture(baseRevisionId)) {
  const treePath = `/${documentId}`;
  const root = { ...base.documents[0]!, treePath, siblingOrder: 0 };
  const childPath = 'docs/child.html';
  const child = { ...root, documentId: childId, treePath: `${treePath}/${childId}`, htmlPath: childPath, assets: [] };
  const tree = { ...base, target: { ...base.target, scope: 'tree', treePath }, documents: [root, child] };
  return { tree, parts: [...files, { ...files[0]!, path: childPath }] };
}

it('目录自动更新要求形态和成员顺序一致，范围不能借用另一篇的确认', async () => {
  const { tree, parts } = treeFixture();
  const original = await publishShare({ ...tree, documents: tree.documents.map((doc, position) => ({
    ...doc, dynamicScope: position === 0 ? queryScope : [],
  })) }, parts);
  const auto = { ...tree, protocol: AUTO_SHARE_PROTOCOL_VERSION, baseRevisionId: original.revisionId,
    documents: tree.documents.map((doc, position) => ({ ...doc, dynamicScope: position === 0 ? queryScope : [] })) };
  for (const [documents, uploadParts] of [
    [[auto.documents[0]!], files],
    [[...auto.documents].reverse(), parts],
  ] as const) {
    const rejected = await upload({ ...auto, jobId: randomUUID(), documents }, uploadParts);
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().code).toBe('BASE_CONFLICT');
  }
  const single = await upload(autoFixture(original.revisionId, queryScope));
  expect(single.json().code).toBe('BASE_CONFLICT');
  const borrowed = await upload({ ...auto, jobId: randomUUID(), documents: [auto.documents[0]!,
    { ...auto.documents[1]!, dynamicScope: queryScope }] }, parts);
  expect(borrowed.json().code).toBe('DYNAMIC_SCOPE_EXPANDED');
  const update = { ...auto, jobId: randomUUID(), documents: [auto.documents[0]!, { ...auto.documents[1]!, title: '子文档更新' }] };
  const current = await publishShare(update, parts);
  expect(current).toMatchObject({ shareUrl: original.shareUrl, documentCount: 2 });
  const child = await app.inject(`${new URL(current.shareUrl).pathname}?doc=${childId}`);
  expect(child.body).toContain('子文档更新');
  db.prepare('DELETE FROM share_revision_documents WHERE revision_id = ? AND document_id = ?').run(current.revisionId, childId);
  const missing = await upload({ ...update, jobId: randomUUID(), baseRevisionId: current.revisionId,
    documents: [update.documents[0]!] }, files);
  expect(missing.statusCode).toBe(409);
  expect(missing.json().code).toBe('BASE_CONFLICT');
});

it('固定分享入队拒绝旧轮次、有相同正文的旧基线和过期基线', async () => {
  const original = await publishShare(fixture());
  const next = fixture(original.revisionId);
  next.documents[0]!.title = '第二版本';
  const current = await publishShare(next);
  db.prepare('INSERT INTO publish_state (id, epoch) VALUES (1, 1)').run();
  const staleEpoch = await upload(autoFixture(current.revisionId));
  expect(staleEpoch.statusCode).toBe(409);
  expect(staleEpoch.json().code).toBe('EPOCH_STALE');
  const staleBase = { ...autoFixture(original.revisionId), deviceEpoch: 1 };
  staleBase.documents[0]!.title = next.documents[0]!.title;
  const rejected = await upload(staleBase);
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().code).toBe('BASE_CONFLICT');
  db.prepare('UPDATE shares SET expires_at = ? WHERE publication_id = ?').run(Date.now() - 1, current.publicationId);
  const expired = await upload({ ...autoFixture(current.revisionId), deviceEpoch: 1 });
  expect(expired.statusCode).toBe(404);
  expect(expired.json().code).toBe('NOT_FOUND');
});

it.each(['base', 'epoch', 'scope', 'revoked'] as const)('固定分享在提交时复检入队后变化：%s', async (changed) => {
  const first = { ...autoFixture(randomUUID(), queryScope), protocol: 1, baseRevisionId: null };
  const original = await publishShare(first);
  const replacement = { ...fixture(original.revisionId) };
  replacement.documents[0]!.title = '线上第二版';
  const current = await publishShare(replacement);
  const auto = autoFixture(current.revisionId);
  const pointer = () => db.prepare('SELECT current_revision_id FROM publications WHERE id = ?').pluck().get(current.publicationId);
  if (changed === 'scope') {
    await publishShare({ ...auto, protocol: 1, documents: auto.documents.map((doc) => ({ ...doc, dynamicScope: queryScope,
      title: replacement.documents[0]!.title })) });
    // no-op 人工确认随当前版本保存，随后模拟确认被同版本的人工发布收窄。
    auto.jobId = randomUUID();
    auto.documents[0]!.dynamicScope = queryScope;
  }
  const transition = changed === 'base'
    ? `UPDATE publications SET current_revision_id = '${original.revisionId}' WHERE id = '${current.publicationId}'`
    : changed === 'epoch' ? 'INSERT INTO publish_state (id, epoch) VALUES (1, 1)'
      : changed === 'scope' ? `UPDATE share_revision_dynamic_scopes SET scope_json = '[]' WHERE revision_id = '${current.revisionId}'`
        : `UPDATE shares SET revoked_at = 1 WHERE publication_id = '${current.publicationId}'`;
  // 通过真实入队接口，直到 worker 认领才改变状态，避免测试依靠调度时序。
  db.exec(`CREATE TRIGGER change_share_after_intake AFTER UPDATE OF state ON publish_jobs
    WHEN NEW.state = 'running' AND NEW.id = '${auto.jobId}' BEGIN ${transition}; END;`);
  expect((await upload(auto)).statusCode).toBe(202);
  expect(await finished(auto.jobId)).toMatchObject({ state: 'failed', errorCode: {
    base: 'BASE_CONFLICT', epoch: 'EPOCH_STALE', scope: 'DYNAMIC_SCOPE_EXPANDED', revoked: 'NOT_FOUND',
  }[changed] });
  expect(pointer()).toBe(changed === 'base' ? original.revisionId : current.revisionId);
  expect(db.prepare('SELECT COUNT(*) FROM revisions WHERE publication_id = ?').pluck().get(current.publicationId)).toBe(2);
});

it('版本提交最后一步失败时，旧正文和附件仍可读取', async () => {
  const first = fixture();
  const body = Buffer.from('<p>线上旧正文</p><img src="assets/pixel.png" alt="旧图片">');
  first.documents[0]!.digest = digest(body);
  expect((await upload(first, [{ ...files[0]!, bytes: body }, files[1]!])).statusCode).toBe(202);
  const original = await finished(first.jobId);
  expect(original.state).toBe('done');
  const path = new URL(original.shareUrl).pathname;
  const oldPage = await app.inject(path);
  const assetUrl = load(oldPage.body)('article img').attr('src')!;
  expect((await app.inject(assetUrl)).rawPayload).toEqual(png);

  // 在切换当前版本之后注入失败，确认事务能回滚整次更新。
  db.exec(`CREATE TRIGGER reject_done BEFORE UPDATE OF state ON publish_jobs
    WHEN NEW.state = 'done' BEGIN SELECT RAISE(ABORT, 'fixture commit failure'); END;`);
  const update = fixture(original.revisionId);
  update.documents[0]!.assets = [];
  expect((await upload(update, [files[0]!])).statusCode).toBe(202);
  expect(await finished(update.jobId)).toEqual({ jobId: update.jobId, state: 'failed',
    errorCode: 'INTERNAL_ERROR', errorMessage: '发布失败，请重新提交。' });
  const page = await app.inject(path);
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('线上旧正文');
  expect((await app.inject(assetUrl)).rawPayload).toEqual(png);
});

it('附件仅对有权限的当前分享可用，撤销后页面和附件立即失效', async () => {
  const manifest = fixture();
  const body = Buffer.from('<img src="assets/pixel.png" alt="合成图片"><a href="assets/notes.html">下载原始附件</a>');
  const attachment = { path: 'assets/notes.html', type: 'text/html', bytes: Buffer.from('<p>合成附件</p>') };
  manifest.documents[0]!.digest = digest(body);
  manifest.documents[0]!.assets.push({ path: attachment.path, size: attachment.bytes.length, hash: digest(attachment.bytes), mime: attachment.type });
  expect((await upload(manifest, [{ ...files[0]!, bytes: body }, files[1]!, attachment])).statusCode).toBe(202);
  const result = await finished(manifest.jobId);
  expect(result.state).toBe('done');
  const pageUrl = new URL(result.shareUrl).pathname;
  const $ = load((await app.inject(pageUrl)).body);
  const imageUrl = $('article img').attr('src')!;
  const attachmentUrl = $('article a').attr('href')!;
  const image = await app.inject(imageUrl);
  expect(image.statusCode).toBe(200);
  expect(image.headers).toMatchObject({ 'content-type': 'image/png', 'cache-control': 'private, no-store' });
  expect(image.rawPayload).toEqual(png);
  const download = await app.inject(attachmentUrl);
  expect(download.statusCode).toBe(200);
  expect(download.headers).toMatchObject({ 'content-type': 'application/octet-stream',
    'content-disposition': "attachment; filename*=UTF-8''notes.html" });
  expect(download.rawPayload).toEqual(attachment.bytes);
  expect((await app.inject(imageUrl.split('?')[0]!)).statusCode).toBe(404);

  const embedPage = fixture();
  const embedBody = Buffer.from('<div data-syp-html-block="assets%2Fnotes.html" style="height: 400px"></div><p>正文</p>');
  embedPage.documents[0]!.digest = digest(embedBody);
  embedPage.documents[0]!.assets = [{ path: attachment.path, size: attachment.bytes.length, hash: digest(attachment.bytes), mime: attachment.type }];
  expect((await upload(embedPage, [{ ...files[0]!, bytes: embedBody }, attachment])).statusCode).toBe(202);
  const embedResult = await finished(embedPage.jobId);
  expect(embedResult.state).toBe('done');
  const embedHtml = (await app.inject(new URL(embedResult.shareUrl).pathname)).body;
  const frameSrc = /<iframe[^>]*src="([^"]+)"/.exec(embedHtml)?.[1]?.replace(/&amp;/g, '&');
  expect(frameSrc).toMatch(/^\/assets\/[a-f0-9]{64}\/notes\.html\?embed=1&share=/);
  expect(embedHtml).toContain('sandbox="allow-scripts"');
  const framed = await app.inject(frameSrc!);
  expect(framed.statusCode).toBe(200);
  expect(framed.headers['content-type']).toContain('text/html');
  expect(framed.headers['content-security-policy']).toContain('sandbox allow-scripts');
  expect(framed.headers['content-security-policy']).toContain("connect-src 'none'");
  expect((await app.inject(frameSrc!.replace(/&share=.*/, ''))).statusCode).toBe(404);
  // 未带 embed=1 的 HTML 附件仍强制下载。
  expect((await app.inject(`${frameSrc!.split('?')[0]}?${frameSrc!.split('?')[1]!.replace('embed=1&', '')}`)).headers['content-disposition']).toContain('attachment');

  const other = fixture();
  other.documents[0]!.assets = [];
  expect((await upload(other, [files[0]!])).statusCode).toBe(202);
  const otherResult = await finished(other.jobId);
  const otherShortId = new URL(otherResult.shareUrl).pathname.split('/').at(-1);
  expect((await app.inject(`${imageUrl.split('?')[0]}?share=${otherShortId}`)).statusCode).toBe(404);

  const revoke = { method: 'PATCH' as const, url: `/api/shares/${result.publicationId}`, payload: { revoked: true } };
  expect((await app.inject({ ...revoke, headers: { authorization: authorDevice.authorization } })).statusCode).toBe(401);
  const token = randomToken();
  const now = Date.now();
  db.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '42', 'author', ?)").run(now);
  db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), hashToken(token), now, now + 60_000, now);
  const cookie = `__Host-siyuan-session=${token}`;
  expect((await app.inject({ ...revoke, headers: { cookie, origin: 'https://elsewhere.test' } })).statusCode).toBe(403);
  expect((await app.inject({ ...revoke, headers: { cookie, origin: 'https://publish.example.test' } })).statusCode).toBe(200);
  const removed = await app.inject(pageUrl);
  expect(removed.statusCode).toBe(404);
  expect(removed.body).toContain('分享不可用');
  expect(removed.body).not.toContain('合成文档');
  expect((await app.inject(imageUrl)).statusCode).toBe(404);
  expect((await app.inject(attachmentUrl)).statusCode).toBe(404);
  expect((await app.inject(new URL(otherResult.shareUrl).pathname)).statusCode).toBe(200);
});

it('完整的单篇分享上传获受理，设备可以轮询到发布完成', async () => {
  const manifest = fixture();
  const response = await upload(manifest);
  expect(response.statusCode).toBe(202);
  expect(response.json()).toMatchObject({ code: 0, data: { jobId: manifest.jobId, state: 'queued' } });
  expect(await finished(manifest.jobId)).toMatchObject({ jobId: manifest.jobId, state: 'done' });
  await expect.poll(pendingUploads).toEqual([]);
});

it('从真实 HTTP 连接接收标准 FormData 和中文文件路径', async () => {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const manifest = fixture();
  const asset = manifest.documents[0]!.assets[0]!;
  asset.path = 'assets/合成图片.png';
  const form = new FormData();
  form.set('manifest', JSON.stringify(manifest));
  form.append('file', new Blob([Uint8Array.from(html)], { type: 'text/html' }), manifest.documents[0]!.htmlPath);
  form.append('file', new Blob([Uint8Array.from(png)], { type: asset.mime }), asset.path);

  const headers = { authorization: authorDevice.authorization, 'idempotency-key': 'real-http' };
  const response = await fetch(origin + api, { method: 'POST', headers, body: form });
  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({ code: 0, data: { jobId: manifest.jobId, state: 'queued' } });
  const result = await finished(manifest.jobId, origin);
  expect(result.state).toBe('done');
  const page = await fetch(origin + new URL(result.shareUrl).pathname);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('合成文档');
});

async function pendingUploads() {
  const root = await readdir(dataDir);
  return root.includes('uploads') ? readdir(join(dataDir, 'uploads')) : [];
}

function statusFor(id: string, authorization = authorDevice.authorization) {
  return app.inject({ url: `${api}/${id}`, headers: { authorization } });
}

it('拒绝无效或撤销的设备凭据，并隔离其他设备的查询', async () => {
  const manifest = fixture();
  const invalid = await upload(manifest, files, { authorization: `Bearer ${randomToken()}` });
  expect(invalid.statusCode).toBe(401);
  expect(invalid.json().code).toBe('AUTH_REQUIRED');
  expect(await pendingUploads()).toEqual([]);
  expect((await upload(manifest)).statusCode).toBe(202);
  const other = addDevice();
  expect((await statusFor(manifest.jobId, other.authorization)).statusCode).toBe(404);
  const mismatch = await upload(fixture(), files, { authorization: other.authorization });
  expect(mismatch.statusCode).toBe(400);
  // 先让已入队的任务完成，避免撤销设备后任务失败而保留上传内容。
  expect((await finished(manifest.jobId)).state).toBe('done');
  db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').run(Date.now(), authorDevice.id);
  for (const response of [await upload(fixture()), await statusFor(manifest.jobId)]) {
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('DEVICE_REVOKED');
  }
  await expect.poll(pendingUploads).toEqual([]);
});

it.each([
  ['路径无效', (m: ReturnType<typeof fixture>) => { m.documents[0]!.htmlPath = '../not-an-upload.html'; }, files],
  ['摘要不符', (m: ReturnType<typeof fixture>) => { m.documents[0]!.digest = '0'.repeat(64); }, files],
  ['大小不符', (m: ReturnType<typeof fixture>) => { m.documents[0]!.assets[0]!.size += 1; }, files],
  ['缺少附件', (_m: ReturnType<typeof fixture>) => {}, files.slice(0, 1)],
  ['重复附件', (_m: ReturnType<typeof fixture>) => {}, [...files, files[1]!]],
  ['MIME 不符', (_m: ReturnType<typeof fixture>) => {}, [files[0]!, { ...files[1]!, type: 'text/plain' }]],
] as const)('拒绝%s并清理临时目录', async (_case, change, parts) => {
  const manifest = fixture();
  change(manifest);
  const response = await upload(manifest, parts);
  expect(response.statusCode).toBe(400);
  expect(response.json().code).toBe('INVALID_MANIFEST');
  expect((await statusFor(manifest.jobId)).statusCode).toBe(404);
  expect(await pendingUploads()).toEqual([]);
});

it('拒绝未完整结束的上传，不留下任务', async () => {
  const manifest = fixture();
  expect((await upload(manifest, files, { incomplete: true })).statusCode).toBe(400);
  expect((await statusFor(manifest.jobId)).statusCode).toBe(404);
  expect(await pendingUploads()).toEqual([]);
});

it('按实际接收的字节限制正文大小', async () => {
  const manifest = fixture();
  // 跟随共享常量，单文件上限调整后这条测试不会悄悄退化成"未超限"。
  const oversized = Buffer.alloc(SHARE_FILE_MIB * 1024 * 1024 + 1);
  const response = await upload(manifest, [{ ...files[0]!, bytes: oversized }, files[1]!]);
  expect(response.statusCode).toBe(413);
  expect(response.json().code).toBe('UPLOAD_TOO_LARGE');
  expect(await pendingUploads()).toEqual([]);
});

it('同设备并发重试返回原任务，幂等键不能改用其他内容', async () => {
  const manifest = fixture();
  const retried = { ...manifest, jobId: randomUUID() };
  const options = { key: 'single-share-1' };
  const use = [await upload(manifest, files.slice(0, 1), options), ...await Promise.all([
    upload(manifest, files, options), upload(retried, files, options),
  ])];
  expect(use.map((response) => response.statusCode)).toEqual([400, 202, 202]);
  const result = use[1]!.json().data;
  expect(use[2]!.json().data.jobId).toBe(result.jobId);
  expect(await finished(result.jobId)).toMatchObject({ state: 'done' });
  const conflict = await upload({ ...fixture(), sourceUpdatedAt: 2000 }, files, options);
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json().code).toBe('PUBLISH_JOB_CONFLICT');
  await expect.poll(pendingUploads).toEqual([]);
});

it('入队写入失败时清理文件，同一请求可重试', async () => {
  const manifest = fixture();
  db.exec("CREATE TRIGGER reject_job BEFORE INSERT ON publish_jobs BEGIN SELECT RAISE(ABORT, 'test'); END;");
  expect((await upload(manifest)).statusCode).toBe(500);
  expect((await statusFor(manifest.jobId)).statusCode).toBe(404);
  expect(await pendingUploads()).toEqual([]);
  db.exec('DROP TRIGGER reject_job');
  expect((await upload(manifest)).statusCode).toBe(202);
});

it('失败任务保留上传内容，可手动重试并成功', async () => {
  const jobId = randomUUID();
  await queueJob(jobId, html, 'failed');

  const retried = await app.inject({ method: 'POST', url: `${api}/${jobId}/retry`,
    headers: { authorization: authorDevice.authorization } });
  expect(retried.statusCode).toBe(202);
  expect(retried.json().data).toEqual({ jobId, state: 'queued' });
  const result = await finished(jobId);
  expect(result.state).toBe('done');
  expect((await app.inject(new URL(result.shareUrl).pathname)).body).toContain('合成文档');

  // 已完成的任务不能再次重试；未授权与未知任务分别拒绝。
  expect((await app.inject({ method: 'POST', url: `${api}/${jobId}/retry`,
    headers: { authorization: authorDevice.authorization } })).statusCode).toBe(409);
  expect((await app.inject({ method: 'POST', url: `${api}/${jobId}/retry` })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: `${api}/${randomUUID()}/retry`,
    headers: { authorization: authorDevice.authorization } })).statusCode).toBe(404);
});

it('执行失败的任务保留上传内容，供后续重试', async () => {
  // 基线版本不存在：受理通过，执行时按 NOT_FOUND 失败。
  const manifest = fixture('00000000-0000-4000-8000-000000000099');
  expect((await upload(manifest)).statusCode).toBe(202);
  expect(await finished(manifest.jobId)).toMatchObject({ state: 'failed', errorCode: 'NOT_FOUND' });
  expect(await readdir(join(dataDir, 'uploads'))).toContain(manifest.jobId);
});

/** 直接落一条“执行中”或“失败”的任务和它的上传内容，模拟进程中断或需要重放的上传。 */
async function queueJob(jobId: string, body: Buffer, state: 'running' | 'failed' = 'running', attempts = 1, passwordHash?: string) {
  const value = publishManifestSchema.parse({
    protocol: passwordHash ? 2 : 1, jobId, deviceId: authorDevice.id, deviceEpoch: 0, kind: 'share',
    ...(passwordHash ? { shareAccess: { visibility: 'password', passwordHash } } : {}),
    target: { documentId, notebookId: documentId, scope: 'doc', rootPath: '/' },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    documents: [{ documentId, title: '合成文档', hpath: '/合成文档', htmlPath: 'docs/source.html',
      digest: digest(body), assets: [], sourceUpdatedAt: 1000 }],
  });
  const contents = { ...value };
  delete (contents as { jobId?: string }).jobId;
  const payloadDigest = createHash('sha256').update(JSON.stringify(contents)).digest('hex');
  const folder = join(dataDir, 'uploads', jobId);
  await mkdir(join(folder, 'docs'), { recursive: true });
  await writeFile(join(folder, 'manifest.json'), JSON.stringify(value));
  await writeFile(join(folder, 'docs/source.html'), body);
  db.prepare(`INSERT INTO publish_jobs (id, device_id, device_epoch, base_revision_id, source_updated_at,
      digest, payload_path, state, attempts, created_at, updated_at)
    VALUES (?, ?, 0, NULL, 1000, ?, ?, ?, ?, 0, 0)`)
    .run(jobId, authorDevice.id, payloadDigest, `uploads/${jobId}`, state, attempts);
}

it('重启后自动重排中断的任务，重放只提交一次', async () => {
  const jobId = randomUUID();
  const body = Buffer.from('<h2>重放正文</h2>');
  await app.close();
  await queueJob(jobId, body);

  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  const result = await finished(jobId);
  expect(result).toMatchObject({ state: 'done', revisionId: expect.any(String), documentCount: 1 });
  // 重放是幂等的：只留下一个版本。
  expect(db.prepare(`SELECT COUNT(*) FROM revisions r JOIN publications p ON p.id = r.publication_id
    WHERE p.kind = 'share' AND p.document_id = ?`).pluck().get(documentId)).toBe(1);
  expect((await app.inject(new URL(result.shareUrl).pathname)).body).toContain('重放正文');
});

it('旧 scrypt 密码任务重启后仍可发布和解锁，改密后迁移到 Argon2id', async () => {
  const jobId = randomUUID();
  const password = '合成旧密码';
  const salt = '0123456789abcdef0123456789abcdef';
  const passwordHash = `scrypt:${salt}:${scryptSync(password, Buffer.from(salt, 'hex'), 32).toString('hex')}`;
  await app.close();
  await queueJob(jobId, html, 'running', 1, passwordHash);
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  const result = await finished(jobId);
  expect(result.state).toBe('done');
  const path = new URL(result.shareUrl).pathname;
  const unlock = (value: string) => app.inject({ method: 'POST', url: `${path}/unlock`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ password: value }).toString() });
  expect((await app.inject(path)).statusCode).toBe(401);
  expect((await unlock('错误的合成旧密码')).statusCode).toBe(401);
  const unlocked = await unlock(password);
  expect(unlocked.statusCode).toBe(303);
  const cookie = unlocked.cookies[0]!;
  const headers = { cookie: `${cookie.name}=${cookie.value}` };
  expect((await app.inject({ url: path, headers })).body).toContain('合成文档');

  const now = Date.now();
  const authorToken = randomToken();
  db.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '42', 'author', ?)").run(now);
  db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), hashToken(authorToken), now, now + 60_000, now);
  const change = await app.inject({ method: 'PATCH', url: `/api/shares/${result.publicationId}`,
    headers: { cookie: `__Host-siyuan-session=${authorToken}`, origin: config.siteUrl }, payload: { password: '合成迁移密码' } });
  expect(change.statusCode).toBe(200);
  expect(db.prepare('SELECT password_hash FROM shares WHERE publication_id = ?').pluck().get(result.publicationId))
    .toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
  expect((await unlock(password)).statusCode).toBe(401);
  expect((await app.inject({ url: path, headers })).statusCode).toBe(401);
  expect((await unlock('合成迁移密码')).statusCode).toBe(303);
});

it('反复中断的任务不自动重放，等待手动重试', async () => {
  const jobId = randomUUID();
  await app.close();
  await queueJob(jobId, Buffer.from('<p>中断</p>'), 'running', 3);

  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  await app.ready();
  expect(db.prepare('SELECT state, error_code AS errorCode FROM publish_jobs WHERE id = ?').get(jobId))
    .toMatchObject({ state: 'interrupted', errorCode: 'INTERNAL_ERROR' });
});

it('发布历史只保留配置的版本数，当前版本始终保留', async () => {
  config = { ...config, historyRetention: 2 };
  await app.close();
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });

  let base: string | null = null;
  for (const text of ['第一版', '第二版', '第三版']) {
    const manifest = fixture(base);
    const body = Buffer.from(`<p>${text}</p>`);
    manifest.documents[0]!.digest = digest(body);
    expect((await upload(manifest, [{ ...files[0]!, bytes: body }, files[1]!])).statusCode).toBe(202);
    const result = await finished(manifest.jobId);
    expect(result.state).toBe('done');
    base = result.revisionId;
  }

  // 清理发生在任务收尾，轮询等待它落地。
  const count = () => db.prepare(`SELECT COUNT(*) FROM revisions r JOIN publications p ON p.id = r.publication_id
    WHERE p.kind = 'share' AND p.document_id = ?`).pluck().get(documentId);
  await expect.poll(count).toBe(2);
  const latest = db.prepare(`SELECT r.seq, r.html FROM revisions r JOIN publications p ON p.id = r.publication_id
    WHERE p.kind = 'share' AND p.document_id = ? ORDER BY r.seq DESC LIMIT 1`).get(documentId);
  expect(latest).toMatchObject({ seq: 3, html: '<p>第三版</p>' });
});

it('数据目录空间不足时拒绝发布，线上版本不变', async () => {
  const first = fixture();
  expect((await upload(first)).statusCode).toBe(202);
  const published = await finished(first.jobId);
  expect(published.state).toBe('done');

  config = { ...config, minFreeSpace: Number.MAX_SAFE_INTEGER };
  await app.close();
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  const rejected = await upload(fixture());
  expect(rejected.statusCode).toBe(507);
  expect(rejected.json().code).toBe('SPACE_INSUFFICIENT');
  expect((await app.inject(new URL(published.shareUrl).pathname)).body).toContain('合成文档');
});

it('启动时清理超过保留期的失败上传', async () => {
  const jobId = randomUUID();
  await queueJob(jobId, html, 'failed');
  db.prepare('UPDATE publish_jobs SET updated_at = ? WHERE id = ?')
    .run(Date.now() - 8 * 24 * 60 * 60 * 1000, jobId);

  await app.close();
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  await app.ready();
  expect(db.prepare('SELECT payload_path AS payloadPath FROM publish_jobs WHERE id = ?').get(jobId))
    .toEqual({ payloadPath: null });
  expect(await readdir(join(dataDir, 'uploads'))).not.toContain(jobId);
});

it('博客文章的附件可以匿名读取，文章撤下后立即失效', async () => {
  const articleHtml = Buffer.from('<p>文章正文</p><img src="assets/pixel.png" alt="图">');
  const postManifest = {
    protocol: 1, jobId: randomUUID(), deviceId: authorDevice.id, deviceEpoch: 0, kind: 'post',
    target: { documentId, notebookId: documentId, scope: 'tree', rootPath: '/' },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    documents: [{ documentId, title: '合成文章', hpath: '/合成文章', htmlPath: 'docs/source.html',
      digest: digest(articleHtml), assets: [{ path: 'assets/pixel.png', size: png.length, hash: digest(png), mime: 'image/png' }],
      sourceUpdatedAt: 1000 }],
  };
  const parts = [
    { path: 'docs/source.html', type: 'text/html', bytes: articleHtml },
    { path: 'assets/pixel.png', type: 'image/png', bytes: png },
  ];
  expect((await upload(postManifest, parts)).statusCode).toBe(202);
  const result = await finished(postManifest.jobId);
  const alias = (result.posts as Array<{ alias: string }>)[0]!.alias;

  const page = await app.inject(`/blog/${alias}`);
  expect(page.statusCode).toBe(200);
  const imageUrl = load(page.body)('article img').attr('src')!;
  // 博客正文不带分享凭据，资源授权来自在线文章本身。
  expect(imageUrl).not.toContain('share=');
  expect((await app.inject(imageUrl)).rawPayload).toEqual(png);

  db.prepare("UPDATE posts SET status = 'withdrawn' WHERE alias = ?").run(alias);
  expect((await app.inject(imageUrl)).statusCode).toBe(404);
});

it('已发布列表按状态筛选，分享改密、撤销与恢复同步到阅读页', async () => {
  const password = '合成访问密码-旧';
  const nextPassword = '合成访问密码-新';
  const firstManifest = { ...fixture(), protocol: 2, access: { visibility: 'password', password } };
  expect((await upload(firstManifest)).statusCode).toBe(202);
  const first = await finished(firstManifest.jobId);
  const firstPath = new URL(first.shareUrl).pathname;

  const records = (filter?: string) => app.inject({ url: `/api/device/records${filter ? `?filter=${filter}` : ''}`,
    headers: { authorization: authorDevice.authorization } });
  const list = async (filter: 'active' | 'history') =>
    (await records(filter)).json().data.records as Array<Record<string, unknown>>;

  expect((await app.inject('/api/device/records')).statusCode).toBe(401);
  expect((await records('nope')).statusCode).toBe(400);
  expect(await list('active')).toContainEqual(expect.objectContaining({
    publicationId: first.publicationId, kind: 'share', documentId, notebookId: documentId,
    title: '合成文档', path: firstPath, status: 'active', visibility: 'password', hasPassword: true,
  }));

  // 从列表改密码：旧密码立即失效，新密码可解锁原链接。
  const patch = (publicationId: string, payload: object) => app.inject({ method: 'PATCH',
    url: `/api/device/shares/${publicationId}`,
    headers: { authorization: authorDevice.authorization, 'content-type': 'application/json' }, payload });
  const unlock = (value: string) => app.inject({ method: 'POST', url: `${firstPath}/unlock`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ password: value }).toString() });
  expect((await unlock(password)).statusCode).toBe(303);
  expect((await patch(first.publicationId, { visibility: 'password', password: nextPassword })).statusCode).toBe(200);
  expect((await unlock(password)).statusCode).toBe(401);
  expect((await unlock(nextPassword)).statusCode).toBe(303);

  // 改成普通链接后阅读页不再要求密码，列表同步去掉密码标记。
  expect((await patch(first.publicationId, { visibility: 'link' })).json().data)
    .toEqual({ publicationId: first.publicationId, status: 'active' });
  expect((await app.inject(firstPath)).statusCode).toBe(200);
  expect((await list('active')).find((row) => row.publicationId === first.publicationId))
    .toMatchObject({ visibility: 'link', hasPassword: false });

  // 过期记录默认不出现；历史筛选可见，延长有效期后回到可访问列表。
  const secondManifest = fixture();
  expect((await upload(secondManifest)).statusCode).toBe(202);
  const second = await finished(secondManifest.jobId);
  db.prepare('UPDATE shares SET expires_at = ? WHERE publication_id = ?').run(Date.now() - 1, second.publicationId);
  expect(await list('active')).not.toContainEqual(expect.objectContaining({ publicationId: second.publicationId }));
  expect(await list('history')).toContainEqual(expect.objectContaining({
    publicationId: second.publicationId, status: 'expired',
  }));
  const extended = await patch(second.publicationId, { visibility: 'link', expiresAt: Date.now() + 60_000 });
  expect(extended.json().data).toEqual({ publicationId: second.publicationId, status: 'active' });
  expect(await list('active')).toContainEqual(expect.objectContaining({
    publicationId: second.publicationId, status: 'active',
  }));

  // 撤销后原链接立即不可访问；撤销项只能从历史查看，改设置前须先恢复。
  const revoke = await app.inject({ method: 'POST', url: `/api/device/shares/${first.publicationId}/revoke`,
    headers: { authorization: authorDevice.authorization } });
  expect(revoke.json().data).toEqual({ publicationId: first.publicationId, status: 'revoked' });
  expect((await app.inject(firstPath)).statusCode).toBe(404);
  expect(await list('active')).not.toContainEqual(expect.objectContaining({ publicationId: first.publicationId }));
  expect(await list('history')).toContainEqual(expect.objectContaining({
    publicationId: first.publicationId, status: 'revoked',
  }));
  const rejected = await patch(first.publicationId, { visibility: 'link' });
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().code).toBe('SHARE_REVOKED');

  // 恢复沿用原地址，且不会隐式续期。
  const restored = await app.inject({ method: 'POST', url: `/api/device/shares/${first.publicationId}/restore`,
    headers: { authorization: authorDevice.authorization } });
  expect(restored.json().data).toEqual({ publicationId: first.publicationId, status: 'active' });
  // 恢复后保留恢复时间，记录才能区分「从未撤销」与「撤销后恢复」。
  expect(db.prepare('SELECT restored_at FROM shares WHERE publication_id = ?').pluck()
    .get(first.publicationId)).toEqual(expect.any(Number));
  expect((await app.inject(firstPath)).statusCode).toBe(200);
  expect(await list('active')).toContainEqual(expect.objectContaining({
    publicationId: first.publicationId, status: 'active',
  }));
  expect((await app.inject({ method: 'POST', url: `/api/device/shares/${randomUUID()}/revoke`,
    headers: { authorization: authorDevice.authorization } })).statusCode).toBe(404);
});

it('历史筛选能看到最新 200 条有效记录之前的撤销分享', async () => {
  const now = Date.now();
  const insertDocument = db.prepare(`INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at)
    VALUES (?, ?, '合成分享', ?, ?, ?)`);
  const insertPublication = db.prepare(`INSERT INTO publications (id, kind, document_id, created_at, updated_at)
    VALUES (?, 'share', ?, ?, ?)`);
  const insertShare = db.prepare(`INSERT INTO shares (publication_id, short_id, visibility, revoked_at, created_at)
    VALUES (?, ?, 'link', ?, ?)`);
  db.transaction(() => {
    for (let index = 0; index <= 200; index += 1) {
      const docId = `20261203120000-s${String(index).padStart(5, '0')}`;
      const publicationId = randomUUID();
      const at = now - 10_000 + index;
      insertDocument.run(docId, documentId, `/分享/${index}`, at, at);
      insertPublication.run(publicationId, docId, at, at);
      // 最早的一条已撤销，其余 200 条有效且更新时间更晚。
      insertShare.run(publicationId, `short${String(index).padStart(18, '0')}`, index === 0 ? at : null, at);
    }
  })();
  const records = await app.inject({ url: '/api/device/records?filter=history',
    headers: { authorization: authorDevice.authorization } });
  const shares = (records.json().data.records as Array<Record<string, unknown>>)
    .filter((row) => row.kind === 'share');
  expect(shares).toHaveLength(1);
  expect(shares[0]).toMatchObject({ status: 'revoked', title: '合成分享' });

  const search = (payload: object) => app.inject({ url: '/api/device/records/search', method: 'POST',
    headers: { authorization: authorDevice.authorization }, payload }).then(r => r.json().data);
  const seen = new Set<string>();
  for (let offset = 0; offset < 200; offset += 20) {
    const result = await search({ filter: 'active', category: 'link', offset });
    expect(result.hasMore).toBe(offset < 180);
    for (const row of result.records) seen.add(row.publicationId);
  }
  expect(seen.size).toBe(200);
  const oldest = db.prepare('SELECT publication_id AS id, short_id AS code FROM shares WHERE revoked_at IS NULL ORDER BY created_at LIMIT 1')
    .get() as { id: string; code: string };
  db.prepare("INSERT INTO share_workflows(publication_id,remark,updated_at) VALUES (?, '只给客户看的版本', ?)").run(oldest.id, now);
  for (const query of ['客户', 'https://share.example.test/p/' + oldest.code + '?doc=123#section']) {
    expect(await search({ filter: 'active', query })).toMatchObject({ hasMore: false,
      records: [{ publicationId: oldest.id, remark: '只给客户看的版本' }] });
  }
  expect((await search({ category: 'password', query: '合成' })).records).toHaveLength(0);
  expect((await app.inject({ url: '/api/device/records/search', method: 'POST', payload: {} })).statusCode).toBe(401);
});

it('配置独立分享域名时，分享链接使用分享域，阅读页返回入口指回博客主域', async () => {
  // 复用同一数据目录重建应用，只改变分享域名配置。
  await app.close();
  db.close();
  db = await openDatabase(dataDir);
  config = { ...config, shareUrl: 'https://share.example.test' };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  authorDevice = addDevice();

  const manifest = fixture();
  expect((await upload(manifest)).statusCode).toBe(202);
  const result = await finished(manifest.jobId);
  expect(result).toMatchObject({ state: 'done', shareOrigin: 'https://share.example.test' });
  expect(new URL(result.shareUrl).origin).toBe('https://share.example.test');

  // 分享页在分享域上，「返回首页」必须回到博客主域，不能落到分享域的博客首页。
  const page = await app.inject(new URL(result.shareUrl).pathname);
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('href="https://publish.example.test/"');
  // 公开分享的规范地址跟着分享域走，不能指回博客主域。
  const openManifest = { ...fixture(), protocol: 2, access: { visibility: 'public' as const } };
  expect((await upload(openManifest)).statusCode).toBe(202);
  const openPath = new URL((await finished(openManifest.jobId)).shareUrl).pathname;
  expect(load((await app.inject(openPath)).body)('link[rel="canonical"]').attr('href'))
    .toBe(`https://share.example.test${openPath}`);
  // 密码页在分享域提交同源解锁，确认 CSP 与表单仍允许当前域完成解锁。
  const passwordManifest = { ...fixture(), protocol: 2,
    access: { visibility: 'password' as const, password: '合成分享密码' } };
  expect((await upload(passwordManifest)).statusCode).toBe(202);
  const passwordResult = await finished(passwordManifest.jobId);
  const passwordPath = new URL(passwordResult.shareUrl).pathname;
  const passwordPage = await app.inject({ url: passwordPath, headers: { host: 'share.example.test' } });
  expect(passwordPage.statusCode).toBe(401);
  expect(passwordPage.headers['content-security-policy']).toContain("form-action 'self'");
  expect(passwordPage.body).toContain(`action="${passwordPath}/unlock"`);
  const unlocked = await app.inject({ method: 'POST', url: `${passwordPath}/unlock`,
    headers: { host: 'share.example.test', 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ password: '合成分享密码' }).toString() });
  expect(unlocked.statusCode).toBe(303);
  const readCookie = unlocked.headers['set-cookie']?.split(';', 1)[0];
  expect(readCookie).toMatch(/^__Host-siyuan-read-[\w-]+=\d+\.[\w-]+$/);
  const unlockedPage = await app.inject({ url: passwordPath,
    headers: { host: 'share.example.test', cookie: readCookie } });
  expect(unlockedPage.statusCode).toBe(200);

  // 分享域不是作者后台的可信来源，不能借独立访问域绕过 CSRF Origin 校验。
  const forbiddenWrite = await app.inject({ method: 'POST', url: '/api/auth/logout',
    headers: { origin: 'https://share.example.test', 'content-type': 'application/json' }, payload: '{}' });
  expect(forbiddenWrite.statusCode).toBe(403);

  // 设备分享列表保持站内相对路径，同时告知可信分享来源，由插件还原完整链接。
  const listed = await app.inject({ url: `/api/device/shares/${documentId}`,
    headers: { authorization: authorDevice.authorization } });
  expect(listed.json().data).toMatchObject({ shareOrigin: 'https://share.example.test' });
  expect(listed.json().data.shares).toContainEqual(expect.objectContaining({
    shareUrl: `/p/${new URL(result.shareUrl).pathname.split('/').at(-1)}` }));

  // 已发布列表同样用相对路径，分享来源单独提供。
  const records = await app.inject({ url: '/api/device/records',
    headers: { authorization: authorDevice.authorization } });
  expect(records.json().data.shareOrigin).toBe('https://share.example.test');
  expect(records.json().data.records[0].path).toMatch(/^\/p\//);
});
