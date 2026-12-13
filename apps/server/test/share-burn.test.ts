import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { load } from 'cheerio';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';
import { BURN_SESSION_MS, cleanupExpiredBurns } from '../src/publish/burn.js';

const api = '/api/publish/jobs';
const documentId = '20261203120000-burn001';
const childId = '20261203120001-burn002';
const grandId = '20261203120002-burn003';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ioAAAAASUVORK5CYII=', 'base64');
const html = Buffer.from('<p>只能看一次的合成正文</p><h2 id="route">路线</h2><p>沿河走。</p><h3 id="stop">第一站</h3><p>旧码头。</p><img src="assets/pixel.png">');
const childHtml = Buffer.from('<p>目录里的第二篇</p>');
const grandHtml = Buffer.from('<p>目录里的第三篇</p>');
const bodies: Record<string, Buffer> = {
  'docs/source.html': html, 'docs/child.html': childHtml, 'docs/grand.html': grandHtml,
};

let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let config: Config;
let authorDevice: ReturnType<typeof addDevice>;
let authorCookie: string;

function addDevice() {
  const id = randomUUID();
  const token = randomToken();
  db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, '合成设备', 'test', hashToken(token), Date.now());
  return { id, authorization: `Bearer ${token}` };
}

type ShareAccess = { visibility: 'link' | 'public' | 'password'; burnAfterRead?: boolean };

function fixture(access: ShareAccess, documents: 'doc' | 'tree' | 'deep' = 'doc') {
  const nested = documents !== 'doc';
  return {
    protocol: 2, jobId: randomUUID(), deviceId: authorDevice.id, deviceEpoch: 0, kind: 'share' as const,
    target: { documentId, notebookId: documentId, scope: nested ? 'tree' as const : 'doc' as const, rootPath: '/',
      ...(nested ? { treePath: `/${documentId}` } : {}) },
    baseRevisionId: null, sourceUpdatedAt: 1000,
    access,
    documents: [
      { documentId, title: '合成文档', hpath: '/合成文档', htmlPath: 'docs/source.html',
        digest: digest(html), assets: [{ path: 'assets/pixel.png', size: png.length, hash: digest(png), mime: 'image/png' }],
        sourceUpdatedAt: 1000, ...(nested ? { treePath: `/${documentId}`, siblingOrder: 0 } : {}) },
      ...(nested ? [{ documentId: childId, title: '合成子文档', hpath: '/合成文档/合成子文档',
        htmlPath: 'docs/child.html', digest: digest(childHtml), assets: [], sourceUpdatedAt: 1000,
        treePath: `/${documentId}/${childId}`, siblingOrder: 0 }] : []),
      // 子子文档：验证焚毁后多层目录仍能在同一会话里翻完，深度按层级累加。
      ...(documents === 'deep' ? [{ documentId: grandId, title: '合成孙文档', hpath: '/合成文档/合成子文档/合成孙文档',
        htmlPath: 'docs/grand.html', digest: digest(grandHtml), assets: [], sourceUpdatedAt: 1000,
        treePath: `/${documentId}/${childId}/${grandId}`, siblingOrder: 0 }] : []),
    ],
  };
}

function upload(manifest: ReturnType<typeof fixture>) {
  const boundary = `burn-test-${randomUUID()}`;
  const parts = manifest.documents.flatMap((doc) => [
    { path: doc.htmlPath, type: 'text/html', bytes: bodies[doc.htmlPath]! },
    ...doc.assets.map((asset) => ({ path: asset.path, type: asset.mime, bytes: png })),
  ]);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${JSON.stringify(manifest)}\r\n`),
    ...parts.flatMap(({ path, type, bytes }) => [
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path}"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes, Buffer.from('\r\n'),
    ]),
    Buffer.from(`--${boundary}--\r\n`),
  ]);
  return app.inject({ method: 'POST', url: api, headers: {
    'content-type': `multipart/form-data; boundary=${boundary}`, authorization: authorDevice.authorization,
  }, payload });
}

async function finished(jobId: string) {
  let data;
  for (let attempt = 0; attempt < 150; attempt++) {
    const response = await app.inject({ url: `${api}/${jobId}`, headers: { authorization: authorDevice.authorization } });
    data = response.json().data;
    if (!['queued', 'running'].includes(data.state)) {
      expect(data.state).toBe('done');
      return data as { shareUrl: string; publicationId: string; revisionId: string };
    }
    await delay(20);
  }
  throw new Error(`任务未结束：${JSON.stringify(data)}`);
}

/** 发布一条分享，返回阅读路径。 */
async function publishShare(access: ShareAccess, documents: 'doc' | 'tree' | 'deep' = 'doc') {
  const manifest = fixture(access, documents);
  expect((await upload(manifest)).statusCode).toBe(202);
  const result = await finished(manifest.jobId);
  if (access.burnAfterRead) expect(result).toHaveProperty('burnAfterRead', true);
  return { path: new URL(result.shareUrl).pathname, ...result };
}

/** 提交确认表单，返回 303 与下发的焚毁会话 cookie。 */
async function confirmBurn(path: string, doc?: string) {
  const response = await app.inject({ method: 'POST', url: `${path}/burn`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(doc ? { doc } : {}).toString() });
  expect(response.statusCode).toBe(303);
  const cookie = response.headers['set-cookie'];
  expect(Array.isArray(cookie) ? cookie[0] : cookie).toMatch(/siyuan-burn-/);
  return (Array.isArray(cookie) ? cookie[0] : cookie)!.split(';')[0]!;
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-burn-'));
  db = await openDatabase(dataDir);
  config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
    siteUrl: 'https://publish.example.test', githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'fixture-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  db.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '42', 'author', ?)")
    .run(Date.now());
  const authorToken = randomToken();
  db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), hashToken(authorToken), Date.now(), Date.now() + 60_000, Date.now());
  authorCookie = `__Host-siyuan-session=${authorToken}`;
  authorDevice = addDevice();
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('确认之前只给说明页，点过之后才看到正文', async () => {
  const { path, publicationId } = await publishShare({ visibility: 'link', burnAfterRead: true });
  const confirm = await app.inject(path);
  expect(confirm.statusCode).toBe(200);
  expect(confirm.body).toContain('查看并焚毁');
  // 确认页不能泄露正文，否则抓取预览就等价于读过一次。
  expect(confirm.body).not.toContain('只能看一次的合成正文');
  expect(db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?').pluck().get(publicationId)).toBeNull();

  const cookie = await confirmBurn(path);
  const page = await app.inject({ url: path, headers: { cookie } });
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('只能看一次的合成正文');
  const assetHash = digest(png);
  const assetUrl = `/assets/${assetHash}/pixel.png?share=${encodeURIComponent(path.split('/').at(-1)!)}`;
  expect((await app.inject({ url: assetUrl, headers: { cookie } })).statusCode).toBe(200);
  expect((await app.inject(assetUrl)).statusCode).toBe(404);
  expect(db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?').pluck().get(publicationId))
    .toEqual(expect.any(Number));
});

it('两人同时确认只有一人能读，站点重启保留原会话，满 12 小时立即拒绝正文、目录和图片', async () => {
  const { path, publicationId } = await publishShare({ visibility: 'link', burnAfterRead: true }, 'tree');
  const claim = () => app.inject({ method: 'POST', url: path + '/burn',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '' });
  const responses = await Promise.all([claim(), claim()]);
  expect(responses.map(r => r.statusCode).sort()).toEqual([303, 410]);
  expect(responses.find(r => r.statusCode === 410)!.headers['set-cookie']).toBeUndefined();
  const cookie = String(responses.find(r => r.statusCode === 303)!.headers['set-cookie']).split(';')[0]!;
  const burnedAt = db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?').pluck().get(publicationId) as number;
  const end = burnedAt + BURN_SESSION_MS;
  // 用原目录重启并执行启动清理，首位读者的会话和原截止时间都应保留。
  await app.close();
  db.close();
  db = await openDatabase(dataDir);
  app = buildApp({ config, db, setupToken: 'fixture-restart', logger: false, startBurnCleanupScheduler: true });
  expect((await app.inject(path)).statusCode).toBe(410);
  expect((await claim()).statusCode).toBe(410);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(end - 1);
  try {
    const read = () => app.inject({ url: path, headers: { cookie } });
    const asset = () => app.inject({ url: `/assets/${digest(png)}/pixel.png?share=${path.split('/').at(-1)}`, headers: { cookie } });
    expect((await read()).statusCode).toBe(200);
    expect((await asset()).statusCode).toBe(200);
    clock.mockReturnValue(end);
    expect((await read()).statusCode).toBe(410);
    expect((await asset()).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: path + '/contents', headers: { cookie },
      payload: { documentId: childId, query: '第二篇' } })).statusCode).toBe(404);
  } finally { clock.mockRestore(); }
});

it('首次确认后，同链接的第二个浏览器不能再次领取焚毁会话', async () => {
  const { path, publicationId } = await publishShare({ visibility: 'link', burnAfterRead: true });
  const firstCookie = await confirmBurn(path);
  const burnedAt = db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?').pluck().get(publicationId);

  // 第二个浏览器只拿到原链接；再次提交确认不能领取同一窗口的 cookie。
  const repeated = await app.inject({ method: 'POST', url: `${path}/burn`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '' });
  expect(repeated.statusCode).toBe(410);
  expect(repeated.headers['set-cookie']).toBeUndefined();
  expect(db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?').pluck().get(publicationId)).toBe(burnedAt);

  const firstReader = await app.inject({ url: path, headers: { cookie: firstCookie } });
  expect(firstReader.statusCode).toBe(200);
  expect(firstReader.body).toContain('只能看一次的合成正文');
});

it('换个浏览器再点旧链接，看到的是已焚毁页而不是通用失效页', async () => {
  const { path } = await publishShare({ visibility: 'link', burnAfterRead: true });
  await confirmBurn(path);
  const other = await app.inject(path);
  expect(other.statusCode).toBe(410);
  expect(other.body).toContain('这份分享已被查看并焚毁');
  expect(other.body).not.toContain('只能看一次的合成正文');
});

it('多篇分享烧一次，但同一会话里能把目录翻完', async () => {
  const contents = (path: string, cookie?: string) => app.inject({ method: 'POST', url: path + '/contents',
    headers: cookie ? { cookie } : {}, payload: { documentId: childId, query: '第二篇' } });
  const { path } = await publishShare({ visibility: 'link', burnAfterRead: true }, 'tree');
  const cookie = await confirmBurn(path);
  const child = await app.inject({ url: `${path}?doc=${childId}`, headers: { cookie } });
  expect((await contents(path)).statusCode).toBe(404);
  expect(child.statusCode).toBe(200);
  expect((await contents(path, cookie)).json().items[0].documentId).toEqual(childId);
  expect(child.body).toContain('目录里的第二篇');
  // 没有焚毁会话的请求连目录里的其他篇也读不到。
  const stranger = await app.inject(`${path}?doc=${childId}`);
  expect(stranger.statusCode).toBe(410);
});

it('子子文档也在同一会话里可读，目录深度按层级累加', async () => {
  const { path } = await publishShare({ visibility: 'link', burnAfterRead: true }, 'deep');
  const cookie = await confirmBurn(path);
  const grand = await app.inject({ url: `${path}?doc=${grandId}`, headers: { cookie } });
  expect(grand.statusCode).toBe(200);
  expect(grand.body).toContain('目录里的第三篇');
  const $ = load(grand.body);
  const links = $('nav[aria-label="分享文档"] a');
  expect(links.map((_, a) => $(a).text()).get()).toEqual(['合成文档', '合成子文档', '合成孙文档']);
  expect(links.map((_, a) => $(a).attr('class')).get())
    .toEqual(['share-depth-0', 'share-depth-1', 'share-depth-2']);
  expect(links.filter('[aria-current="page"]').text()).toBe('合成孙文档');
  // 焚毁后没有会话凭据的访问，连最深的孙文档也读不到。
  const stranger = await app.inject(`${path}?doc=${grandId}`);
  expect(stranger.statusCode).toBe(410);
  expect(stranger.body).not.toContain('目录里的第三篇');
});

it('清理后分享历史不可预览或恢复，正文派生数据与动态范围一并清除', async () => {
  const { path, publicationId, revisionId } = await publishShare({ visibility: 'link', burnAfterRead: true });
  await confirmBurn(path);
  const share = db.prepare('SELECT short_id AS shortId FROM shares WHERE publication_id = ?').get(publicationId) as
    { shortId: string };
  const scope = JSON.stringify([{ documentId, scope: 'doc' }]);
  db.prepare('UPDATE revisions SET plain_text = ?, auto_summary = ?, dynamic_scope_json = ?, title_image = ? WHERE id = ?')
    .run('纯文本副本', '自动摘要副本', scope, 'title-image-secret', revisionId);
  db.prepare('INSERT INTO share_revision_dynamic_scopes (revision_id, document_id, scope_json) VALUES (?, ?, ?)')
    .run(revisionId, documentId, scope);

  const restoreBeforeCleanup = await app.inject({ method: 'POST', url: `/api/history/${revisionId}/restore`,
    headers: { cookie: authorCookie, origin: 'https://publish.example.test', 'content-type': 'application/json' }, payload: {} });
  expect(restoreBeforeCleanup.statusCode).toBe(409);
  expect(restoreBeforeCleanup.json().code).toBe('SHARE_BURNED');
  const asset = db.prepare('SELECT asset_hash FROM revision_assets WHERE revision_id = ?').pluck().get(revisionId);
  expect(asset).toBeTruthy();
  expect((await app.inject({ url: `/assets/${asset}/photo.png?preview=${revisionId}`,
    headers: { cookie: authorCookie } })).statusCode).toBe(404);

  db.prepare('UPDATE shares SET burned_at = ? WHERE publication_id = ?')
    .run(Date.now() - BURN_SESSION_MS - 1_000, publicationId);
  await cleanupExpiredBurns(db, dataDir);

  const row = db.prepare(`SELECT title, html, summary, plain_text AS plainText, auto_summary AS autoSummary,
      dynamic_scope_json AS dynamicScope, title_image AS titleImage, state FROM revisions WHERE id = ?`).get(revisionId) as
    { title: string; html: string; summary: string | null; plainText: string | null; autoSummary: string | null;
      dynamicScope: string | null; titleImage: string | null; state: string };
  expect(row).toMatchObject({ title: '合成文档', html: '', summary: null, plainText: null, autoSummary: null,
    dynamicScope: null, titleImage: null, state: 'withdrawn' });
  expect(db.prepare('SELECT COUNT(*) FROM share_revision_dynamic_scopes WHERE revision_id = ?').pluck().get(revisionId)).toBe(0);
  const preview = await app.inject({ url: `/admin/history/${revisionId}/preview`, headers: { cookie: authorCookie } });
  expect(preview.statusCode).toBe(410);
  expect(preview.body).toContain('历史内容已按阅读后即焚设置清理');
  const revisions = await app.inject({ url: `/api/history/${publicationId}`, headers: { cookie: authorCookie } });
  expect(revisions.statusCode).toBe(200);
  expect(revisions.json().data.revisions).toContainEqual(expect.objectContaining({ id: revisionId, title: '合成文档' }));
  const restore = await app.inject({ method: 'POST', url: `/api/device/shares/${publicationId}/restore`,
    headers: { authorization: authorDevice.authorization } });
  expect(restore.statusCode).toBe(409);
  expect(restore.json().code).toBe('SHARE_BURNED');
  const stranger = await app.inject(path);
  expect(stranger.statusCode).toBe(410);
  expect(stranger.body).not.toContain('纯文本副本');
  expect(db.prepare('SELECT burned_at FROM shares WHERE short_id = ?').get(share.shortId))
    .toMatchObject({ burned_at: expect.any(Number) });
  expect(db.prepare('SELECT title FROM revisions WHERE id = ?').pluck().get(revisionId)).toBe('合成文档');
});

it('已焚毁的分享不能再改设置或恢复', async () => {
  const { path, publicationId } = await publishShare({ visibility: 'link', burnAfterRead: true });
  await confirmBurn(path);
  const settings = await app.inject({ method: 'PATCH', url: `/api/device/shares/${publicationId}`,
    headers: { authorization: authorDevice.authorization, 'content-type': 'application/json' },
    payload: JSON.stringify({ visibility: 'link', expiresAt: null }) });
  expect(settings.statusCode).toBe(409);
  expect(settings.json().code).toBe('SHARE_BURNED');
  const restore = await app.inject({ method: 'POST', url: `/api/device/shares/${publicationId}/restore`,
    headers: { authorization: authorDevice.authorization } });
  expect(restore.statusCode).toBe(409);
});

it('没有勾选的分享照旧直接可读', async () => {
  const { path } = await publishShare({ visibility: 'link' });
  const page = await app.inject(path);
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('只能看一次的合成正文');
  expect(page.body).not.toContain('查看并焚毁');
});

it('多篇分享在右栏同时给出本文目录', async () => {
  const multi = await app.inject((await publishShare({ visibility: 'link' }, 'tree')).path);
  const $ = load(multi.body);
  expect($('nav[aria-label="分享文档"]').length).toBe(1);
  expect($('nav.blog-toc').length).toBe(1);
  expect($('nav.blog-toc summary').text()).toContain('本文目录');
  // 标题顺序与层级来自正文锚点，和文档树互不影响。
  expect($('nav.blog-toc a').map((_, a) => $(a).text()).get()).toEqual(['路线', '第一站']);
});

it('单篇分享也给本文目录，标题不足两节时不占栏', async () => {
  const single = await app.inject((await publishShare({ visibility: 'link' })).path);
  const $ = load(single.body);
  expect($('nav.blog-toc').length).toBe(1);
  expect($('.share-side nav.blog-toc').length).toBe(1);
  expect($('nav[aria-label="分享文档"]').length).toBe(0);
  // 子文档没有标题，目录块不出现，正文仍按单列排。
  const tree = await publishShare({ visibility: 'link' }, 'tree');
  const child = await app.inject(`${tree.path}?doc=${childId}`);
  expect(load(child.body)('nav.blog-toc').length).toBe(0);
});

it('分批清理能处理第 101 条过期分享，仍被其他分享使用的图片保持可读', async () => {
  const kept = await publishShare({ visibility: 'link' });
  const last = await publishShare({ visibility: 'link', burnAfterRead: true });
  await confirmBurn(last.path);
  // 前面排满一轮清理名额。清空后仍需保留这些分享记录，供旧链接显示已焚毁。
  const entry = db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, 'share', ?, ?, 1, 1)`);
  const share = db.prepare(`INSERT INTO shares (publication_id, short_id, visibility, burn_after_read, burned_at, created_at)
    VALUES (?, ?, 'link', 1, 2, 1)`);
  const revision = db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state)
    VALUES (?, ?, 1, '合成文档', '旧正文', 'digest', 1, 'active')`);
  db.transaction(() => {
    for (let n = 0; n < 100; n++) {
      const id = randomUUID();
      entry.run(id, documentId, id);
      share.run(id, id);
      revision.run(id, id);
    }
  })();
  const sweep = () => cleanupExpiredBurns(db, dataDir, Date.now() + BURN_SESSION_MS);
  expect(await sweep()).toBe(100);
  expect(await sweep()).toBe(1);
  expect(await sweep()).toBe(0);
  expect(db.prepare('SELECT html FROM revisions WHERE id = ?').pluck().get(last.revisionId)).toBe('');
  const image = load((await app.inject(kept.path)).body)('article img').attr('src')!;
  expect((await app.inject(image)).rawPayload).toEqual(png);
});

it('阅读窗口结束后清掉正文与附件，旧链接仍显示已焚毁', async () => {
  const { path, publicationId } = await publishShare({ visibility: 'link', burnAfterRead: true });
  const cookie = await confirmBurn(path);
  // 从公开阅读接口验证重启后仍可继续，不读取或输出会话密钥。
  await app.close();
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  const beforeExpiry = await app.inject({ url: path, headers: { cookie } });
  expect(beforeExpiry.statusCode).toBe(200);
  expect(beforeExpiry.body).toContain('只能看一次的合成正文');
  const assetHash = digest(png);
  const storageKey = db.prepare('SELECT storage_key FROM assets WHERE hash = ?').pluck().get(assetHash) as string;
  expect((await stat(join(dataDir, storageKey))).isFile()).toBe(true);
  // 把焚毁时间推到窗口之外，模拟会话结束后再次访问。
  db.prepare('UPDATE shares SET burned_at = ? WHERE publication_id = ?')
    .run(Date.now() - BURN_SESSION_MS - 1_000, publicationId);
  await cleanupExpiredBurns(db, dataDir);
  expect(db.prepare('SELECT html FROM revisions WHERE publication_id = ?').pluck().get(publicationId)).toBe('');
  await expect(stat(join(dataDir, storageKey))).rejects.toThrow();
  // 内容清掉后，已焚毁页仍然保留，而不是退化成「分享不可用」。
  const page = await app.inject({ url: path, headers: { cookie } });
  expect(page.statusCode).toBe(410);
  expect(load(page.body)('main').text()).toContain('已被查看并焚毁');
});

it('确认页说明 12 小时窗口与清理范围，已焚页不再承诺可重开', async () => {
  const { path, publicationId } = await publishShare({ visibility: 'link', burnAfterRead: true });
  const confirm = await app.inject(path);
  const customer = await publishShare({ visibility: 'link' });
  const impact = async () => (await app.inject({ url: `/api/device/records/${customer.publicationId}/impact`,
    headers: { authorization: authorDevice.authorization } })).json().data;
  expect(await impact()).toMatchObject({ total: 1, others: [{ reading: false }] });
  expect(confirm.body).toContain('12 小时');
  expect(confirm.body).toContain('其他浏览器无法访问');
  expect(confirm.body).toContain('整站备份');
  await confirmBurn(path);
  const page = await app.inject(path);
  expect(page.body).toContain('阅读窗口已结束或不属于此浏览器');
  expect(await impact()).toMatchObject({ total: 1, others: [{ reading: true }] });
  db.prepare('UPDATE shares SET burned_at = ? WHERE publication_id = ?').run(Date.now() - BURN_SESSION_MS, publicationId);
  expect(await impact()).toMatchObject({ total: 0, others: [] });
});

it('记录列表把焚毁分享标成 burned 并带时间', async () => {
  const { path } = await publishShare({ visibility: 'link', burnAfterRead: true });
  await confirmBurn(path);
  const records = await app.inject({ url: '/api/device/records?filter=all',
    headers: { authorization: authorDevice.authorization } });
  const record = records.json().data.records.find((row: { kind: string }) => row.kind === 'share');
  expect(record).toMatchObject({ status: 'burned', burnAfterRead: true, burnedAt: expect.any(Number) });
});
