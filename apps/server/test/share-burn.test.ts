import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { load } from 'cheerio';
import { afterEach, beforeEach, expect, it } from 'vitest';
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
let authorDevice: ReturnType<typeof addDevice>;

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
  const config: Config = {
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
  expect(db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?').pluck().get(publicationId))
    .toEqual(expect.any(Number));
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
  const { path } = await publishShare({ visibility: 'link', burnAfterRead: true }, 'tree');
  const cookie = await confirmBurn(path);
  const child = await app.inject({ url: `${path}?doc=${childId}`, headers: { cookie } });
  expect(child.statusCode).toBe(200);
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

it('阅读窗口结束后清掉正文与附件，旧链接仍显示已焚毁', async () => {
  const { path, publicationId } = await publishShare({ visibility: 'link', burnAfterRead: true });
  const cookie = await confirmBurn(path);
  const assetHash = digest(png);
  const storageKey = db.prepare('SELECT storage_key FROM assets WHERE hash = ?').pluck().get(assetHash) as string;
  expect((await stat(join(dataDir, storageKey))).isFile()).toBe(true);
  // 把焚毁时间推到窗口之外，模拟会话结束后再次访问。
  db.prepare('UPDATE shares SET burned_at = ? WHERE publication_id = ?')
    .run(Date.now() - BURN_SESSION_MS - 1_000, publicationId);
  cleanupExpiredBurns(db, dataDir);
  await delay(50);
  expect(db.prepare('SELECT html FROM revisions WHERE publication_id = ?').pluck().get(publicationId)).toBe('');
  await expect(stat(join(dataDir, storageKey))).rejects.toThrow();
  // 内容清掉后，已焚毁页仍然保留，而不是退化成「分享不可用」。
  const page = await app.inject({ url: path, headers: { cookie } });
  expect(page.statusCode).toBe(410);
  expect(load(page.body)('main').text()).toContain('已被查看并焚毁');
});

it('记录列表把焚毁分享标成 burned 并带时间', async () => {
  const { path } = await publishShare({ visibility: 'link', burnAfterRead: true });
  await confirmBurn(path);
  const records = await app.inject({ url: '/api/device/records?filter=all',
    headers: { authorization: authorDevice.authorization } });
  const record = records.json().data.records.find((row: { kind: string }) => row.kind === 'share');
  expect(record).toMatchObject({ status: 'burned', burnAfterRead: true, burnedAt: expect.any(Number) });
});
