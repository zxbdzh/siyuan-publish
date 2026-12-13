import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import Fastify from 'fastify';
import { load } from 'cheerio';
import { expect, it, vi } from 'vitest';
import { PublishSite } from '../../plugin/src/site.js';
import { preparePostBatch, prepareShare, prepareShareBatch, selectChangedSources } from '../../plugin/src/publish.js';
import { exportDocument } from '../../plugin/src/siyuan-document.js';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';

const setupToken = 'fixture-setup-token';
const githubFetch = vi.fn<typeof fetch>();

async function availablePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法取得本机测试端口');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

function cookieFrom(response: Response, name: string) {
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  if (!cookie) throw new Error(`响应缺少 ${name} Cookie`);
  return cookie.split(';', 1)[0]!;
}

it('插件通过真实 HTTP 绑定设备并发布文档，访客可读取正文、中文图片与附件', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-plugin-publish-'));
  const kernel = Fastify({ logger: false });
  const documentId = '20261203120000-abcdefg';
  const notebookId = '20261203110000-hijklmn';
  const hpath = '/父文档/合成文档 & 示例';
  const imageName = '合成 图片.png';
  const attachmentName = '合成 附件.txt';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ioAAAAASUVORK5CYII=', 'base64');
  const attachment = Buffer.from('这是由合成思源 API 提供的中文附件。\n');
  const html = `<p>这是一份合成正文。</p><img src="assets/${encodeURIComponent(imageName)}" alt="合成图片"><a href="assets/${encodeURIComponent(attachmentName)}">下载合成附件</a>`;
  // 只向本次启动的合成内核转发相对请求，禁止落到用户真实思源或外部站点。
  kernel.post('/api/filetree/getPathByID', async (request) => {
    expect(request.body).toEqual({ id: documentId });
    return { code: 0, msg: '', data: { notebook: notebookId, path: `/${documentId}.sy` } };
  });
  kernel.post('/api/filetree/getHPathByID', async (request) => {
    expect(request.body).toEqual({ id: documentId });
    return { code: 0, msg: '', data: hpath };
  });
  kernel.post('/api/file/getFile', async () => ({ ID: documentId, Type: 'NodeDocument', Children: [] }));
  kernel.post('/api/export/exportPreviewHTML', async (request) => {
    expect(request.body).toEqual({ id: documentId, addTitle: false, merge: false, keepJSEmbed: false });
    return { code: 0, msg: '', data: { id: documentId, type: 'NodeDocument', name: '合成文档 示例',
      content: html, attrs: { title: '合成文档 & 示例', updated: '20261203123456' } } };
  });
  kernel.get<{ Params: { name: string } }>('/assets/:name', async (request, reply) => {
    if (request.params.name === imageName) return reply.type('image/png').send(png);
    if (request.params.name === attachmentName) return reply.type('text/plain; charset=utf-8').send(attachment);
    return reply.code(404).send();
  });
  let db: AppDatabase | undefined;
  let app: ReturnType<typeof buildApp> | undefined;
  try {
    const port = await availablePort();
    const origin = `http://127.0.0.1:${port}`;
    const config: Config = {
      nodeEnv: 'test', host: '127.0.0.1', port, dataDir, logLevel: 'silent', siteUrl: origin,
      githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
    };
    db = await openDatabase(dataDir);
    githubFetch.mockReset().mockImplementation(async (url) => {
      if (url === 'https://github.com/login/oauth/access_token') {
        return Response.json({ access_token: 'fixture-access-token' });
      }
      if (url === 'https://api.github.com/user') return Response.json({ id: 42, login: 'author' });
      throw new Error(`意外的 OAuth 请求：${String(url)}`);
    });
    app = buildApp({ config, db, setupToken, logger: false, githubFetch });
    // 每个测试响应关闭 keepalive，避免 Node fetch 的空闲连接拖住 Fastify teardown。
    app.addHook('onSend', async (_request, reply, payload) => {
      reply.header('connection', 'close');
      return payload;
    });
    await app.listen({ host: '127.0.0.1', port });

    const setup = await fetch(`${origin}/api/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupToken, githubLogin: 'author' }), redirect: 'manual',
    });
    expect(setup.status).toBe(303);
    await setup.arrayBuffer();

    const site = new PublishSite(origin);
    const pairing = await site.startPairing('集成测试设备', 'Windows');
    expect(new URL(pairing.verificationUrl).href).toBe(`${origin}/admin/devices`);
    expect(await site.claimPairing(pairing.deviceCode)).toBeNull();

    const loginStart = await fetch(`${origin}/auth/github`, { redirect: 'manual' });
    expect(loginStart.status).toBe(302);
    const state = new URL(loginStart.headers.get('location')!).searchParams.get('state');
    expect(state).toMatch(/^[\w-]{43}$/);
    const oauthCookie = cookieFrom(loginStart, 'siyuan-oauth');
    await loginStart.arrayBuffer();

    const callback = await fetch(`${origin}/auth/github/callback?${new URLSearchParams({ state: state!, code: 'fixture-code' })}`, {
      headers: { cookie: oauthCookie }, redirect: 'manual',
    });
    expect(callback.status).toBe(303);
    const sessionCookie = cookieFrom(callback, 'siyuan-session');
    await callback.arrayBuffer();

    const approved = await fetch(`${origin}/api/auth/device/approve`, {
      method: 'POST',
      headers: { cookie: sessionCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ userCode: pairing.userCode }),
    });
    expect(approved.status).toBe(200);
    await approved.arrayBuffer();

    const device = await site.claimPairing(pairing.deviceCode);
    expect(device).toMatchObject({ deviceId: expect.any(String), deviceToken: expect.any(String) });
    if (!device) throw new Error('已批准的设备没有领取到发布凭据');
    await expect(site.checkDevice(device)).resolves.toBeUndefined();
    expect(githubFetch).toHaveBeenCalledTimes(2);

    const kernelOrigin = await kernel.listen({ host: '127.0.0.1', port: 0 });
    const kernelTransport: typeof fetch = async (input, init) => {
      const relative = String(input);
      const url = new URL(relative, kernelOrigin);
      if (!relative.startsWith('/') || url.origin !== kernelOrigin) throw new Error('合成思源只接受站内路径');
      return fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
    };
    const source = await exportDocument(documentId, notebookId, kernelTransport);
    expect(source).toMatchObject({ documentId, notebookId, title: '合成文档 & 示例', hpath });
    const share = await prepareShare(source, device);
    await site.submitShare(device, share);
    let job = await site.getJob(device, share.jobId);
    await expect.poll(async () => {
      job = await site.getJob(device, share.jobId);
      if (job.state === 'failed') throw new Error(`发布任务失败：${job.errorCode}`);
      return job.state;
    }, { timeout: 5_000, interval: 20 }).toBe('done');
    if (job.state !== 'done') throw new Error('发布任务未返回分享链接');
    expect(new URL(job.shareUrl).origin).toBe(origin);

    // 访客只持有分享链接，后续正文和资源请求均不带作者 Cookie 或设备令牌。
    const page = await fetch(job.shareUrl, { redirect: 'error' });
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const $ = load(await page.text());
    expect($('h1').text()).toBe('合成文档 & 示例');
    expect($('article').text()).toContain('这是一份合成正文。');
    const imageAddress = $('article img').attr('src');
    const attachmentAddress = $('article a').filter((_, node) => $(node).text() === '下载合成附件').attr('href');
    if (!imageAddress || !attachmentAddress) throw new Error('访客正文缺少已发布的图片或附件地址');
    expect(imageAddress).toMatch(/^\/assets\/[a-f0-9]{64}\//);
    expect(attachmentAddress).toMatch(/^\/assets\/[a-f0-9]{64}\//);
    const imageUrl = new URL(imageAddress, origin);
    const attachmentUrl = new URL(attachmentAddress, origin);
    expect(decodeURIComponent(imageUrl.pathname.split('/').at(-1)!)).toBe(imageName);
    expect(decodeURIComponent(attachmentUrl.pathname.split('/').at(-1)!)).toBe(attachmentName);
    expect(imageUrl.searchParams.get('share')).toBe(new URL(job.shareUrl).pathname.split('/').at(-1));
    expect(attachmentUrl.searchParams.get('share')).toBe(imageUrl.searchParams.get('share'));

    const image = await fetch(imageUrl, { redirect: 'error' });
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
    const download = await fetch(attachmentUrl, { redirect: 'error' });
    expect(download.status).toBe(200);
    expect(download.headers.get('content-type')).toBe('application/octet-stream');
    expect(download.headers.get('content-disposition')).toBe(`attachment; filename*=UTF-8''${encodeURIComponent(attachmentName)}`);
    expect(Buffer.from(await download.arrayBuffer())).toEqual(attachment);

    const firstUrl = job.shareUrl;
    const singleTarget = { documentId, notebookId, scope: 'doc', rootPath: hpath } as const;
    const submit = async (batch: Awaited<ReturnType<typeof prepareShareBatch>>) => {
      await site.submitShare(device, batch);
      let result = await site.getJob(device, batch.jobId);
      await expect.poll(async () => {
        result = await site.getJob(device, batch.jobId);
        if (result.state === 'failed') throw new Error(`发布任务失败：${result.errorCode}`);
        return result.state;
      }, { timeout: 5_000, interval: 20 }).toBe('done');
      if (result.state !== 'done' || !('shareUrl' in result)) throw new Error('没有分享链接');
      return result.shareUrl;
    };
    const secondUrl = await submit(await prepareShareBatch([source], singleTarget, device, { visibility: 'link' }));
    const existing = await site.listDocumentShares(device, documentId);
    expect(existing.map(({ shareUrl }) => shareUrl).sort()).toEqual([firstUrl, secondUrl].sort());
    const selected = existing.find(({ shareUrl }) => shareUrl === firstUrl)!;
    const changed = { ...source, html: '<p>更新后的合成正文</p>', assets: [], sourceUpdatedAt: source.sourceUpdatedAt + 1 };
    expect(await submit(await prepareShareBatch([changed], singleTarget, device, undefined, undefined, selected.revisionId))).toBe(firstUrl);
    const thirdUrl = await submit(await prepareShareBatch([changed], singleTarget, device, { visibility: 'link' }));
    expect(new Set([firstUrl, secondUrl, thirdUrl]).size).toBe(3);
    for (const [url, content] of [[firstUrl, '更新后的合成正文'], [secondUrl, '这是一份合成正文。'], [thirdUrl, '更新后的合成正文']] as const) {
      const page = await fetch(url);
      expect(page.status).toBe(200);
      expect(load(await page.text())('article p').first().text()).toBe(content);
    }

    const other = [
      { id: '20261203120001-abcdefg', title: '合成子文档甲', parent: documentId },
      { id: '20261203120002-abcdefg', title: '合成子文档乙', parent: documentId },
      { id: '20261203120003-abcdefg', title: '同本的另一篇', parent: '' },
    ].map(({ id, title, parent }) => ({ ...source, documentId: id, title, html: `<p>正文：${title}</p>`, assets: [],
      hpath: `/${parent ? '合成父文档/' : ''}${title}`, treePath: `${parent ? `/${parent}` : ''}/${id}`, siblingOrder: 0 }));
    const parent = { ...source, treePath: `/${documentId}`, siblingOrder: 0 };
    const notebookParent = { ...parent, html: '<p>整本分享的当前文档</p>', assets: [] };
    const notebook = [notebookParent, ...other, ...Array.from({ length: 1_996 }, (_, index) => {
      const id = `2026120313${String(index).padStart(4, '0')}-abcdefg`;
      const title = `整本测试文档 ${index + 5}`;
      return { ...parent, documentId: id, title, html: `<p>${title}的正文</p>`, assets: [], hpath: `/${title}`, treePath: `/${id}` };
    })];
    for (const [scope, sources] of [
      ['doc', [parent]], ['tree', [parent, ...other.slice(0, 2)]], ['notebook', notebook],
    ] as const) {
      const target = { documentId, notebookId, scope, rootPath: scope === 'notebook' ? '/' : hpath,
        ...(scope === 'doc' ? {} : { treePath: scope === 'tree' ? parent.treePath : '/' }) };
      const batch = await prepareShareBatch(sources, target, device, { visibility: scope === 'notebook' ? 'public' : 'link' });
      const preview = batch.manifest.documents.map(({ title }) => title);
      await site.submitShare(device, batch);
      let status = await site.getJob(device, batch.jobId);
      await expect.poll(async () => {
        status = await site.getJob(device, batch.jobId);
        if (status.state === 'failed') throw new Error(`发布任务失败：${status.errorCode}`);
        return status.state;
      }, { timeout: 5000, interval: 20 }).toBe('done');
      if (status.state !== 'done' || !('shareUrl' in status)) throw new Error('没有分享链接');
      const entry = load(await (await fetch(status.shareUrl)).text());
      const items = entry('[aria-label="分享文档"] li a').toArray();
      const names = items.map(item => entry(item).text());
      expect(names.length).toBeLessThanOrEqual(20);
      // 每页只带一组标题。通过翻页接口核对整本顺序，再独立访问首、中、尾正文。
      if (scope === 'notebook') {
        expect(entry('main').text()).not.toContain(preview[1_000]);
        // 禁用脚本时，首屏优先读正文，主动翻目录则保持展开并留在同一篇。
        expect(entry('#documents details[open]')).toHaveLength(0);
        const second = load(await (await fetch(new URL(entry('#documents [data-offset="20"]').attr('href')!, origin))).text());
        expect(second('#documents details[open] li a').first().text()).toBe(preview[20]);
        expect(second('h1').text()).toBe(entry('h1').text());
        for (let offset = names.length; offset < preview.length;) {
          const response = await fetch(status.shareUrl + '/contents', { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ documentId, offset }) });
          expect(response.status).toBe(200);
          const page = await response.json() as { items: { title: string; documentId: string }[] };
          expect(page.items.length).toBeGreaterThan(0);
          for (const item of page.items) {
            names.push(item.title);
            items.push(entry('<a>').text(item.title).attr('href', status.shareUrl + '?doc=' + item.documentId)[0]!);
          }
          offset = names.length;
        }
      }
      expect(names.length ? names : [entry('h1').text()]).toEqual(preview);
      const linkedItems = scope === 'notebook' ? [items[0]!, items[1_000]!, items[1_999]!] : items;
      for (const item of linkedItems) {
        const linked = await fetch(new URL(entry(item).attr('href')!, origin));
        expect(linked.status).toBe(200);
        expect(load(await linked.text())('h1').text()).toBe(entry(item).text());
      }
      for (const excluded of other.filter((candidate) => !sources.some((selected) => selected.documentId === candidate.documentId))) {
        const result = await fetch(`${status.shareUrl}?doc=${excluded.documentId}`);
        expect(result.status).toBe(404);
        expect(await result.text()).not.toContain(excluded.title);
      }
      const publicHomepage = await fetch(origin);
      expect(await publicHomepage.text()).not.toContain(new URL(status.shareUrl).pathname);
    }
  } finally {
    if (app) await app.close();
    await kernel.close();
    db?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
  // 整本 2,000 篇的端到端发布接近默认 5 秒上限，避免机器负载导致偶发超时。
}, 30_000);

it('父子文档首发后仅思源块属性顺序变化时不误报，实际正文和标题修改仍能依次发布', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-blog-diff-'));
  const db = await openDatabase(dataDir);
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port, dataDir, logLevel: 'silent',
    siteUrl: origin, githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
  };
  const app = buildApp({ config, db, setupToken, logger: false });
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('connection', 'close');
    return payload;
  });
  try {
    await app.listen({ host: '127.0.0.1', port });
    expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
      setupToken, githubLogin: 'author',
    } })).statusCode).toBe(303);
    // 本用例关注导出、发布和预览，设备绑定由上方真实 HTTP 用例独立验证。
    const device = { deviceId: randomUUID(), deviceToken: randomToken() };
    db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
      .run(device.deviceId, '增量测试设备', 'test', hashToken(device.deviceToken), Date.now());
    const site = new PublishSite(origin);
    const notebookId = '20261203110000-hijklmn';
    const parentId = '20261203120000-parent1';
    const childId = '20261203120001-child01';
    const parent = { id: parentId, title: '城市散步', path: `/${parentId}.sy`, hpath: '/城市散步', text: '合成路线', reversed: false };
    const child = { id: childId, title: '路线备忘', path: `/${parentId}/${childId}.sy`, hpath: '/城市散步/路线备忘', text: '合成备忘', reversed: false };
    const kernel: typeof fetch = async (input, init) => {
      const { id, path } = JSON.parse(String(init?.body));
      if (String(input) === '/api/file/getFile') {
        const source = [parent, child].find((entry) => `/data/${notebookId}${entry.path}` === path);
        if (!source) throw new Error('请求必须指向合成笔记');
        return Response.json({ ID: source.id, Type: 'NodeDocument', Children: [] });
      }
      const doc = [parent, child].find((entry) => entry.id === id);
      if (!doc) throw new Error('请求必须指向合成笔记');
      const updated = '20261207221339';
      const block = '20261207221339-pkzazus';
      // 思源 3.8.12 对同一合成笔记的两次导出仅互换了 id 和 updated 的位置。
      const attrs = doc.reversed ? `updated="${updated}" id="${block}"` : `id="${block}" updated="${updated}"`;
      let data;
      switch (String(input)) {
        case '/api/filetree/getPathByID': data = { notebook: notebookId, path: doc.path }; break;
        case '/api/filetree/getHPathByID': data = doc.hpath; break;
        case '/api/export/exportPreviewHTML': data = { id, type: 'NodeDocument', attrs: { title: doc.title, updated },
          content: doc === parent
            ? `<div data-node-id="${block}" data-type="NodeParagraph" class="p" ${attrs}><div contenteditable="false" spellcheck="false">${doc.text}</div><div class="protyle-attr" contenteditable="false"></div></div>`
            : `<p>${doc.text}</p>` }; break;
        default: throw new Error('意外的合成内核请求');
      }
      return Response.json({ code: 0, data });
    };
    const target = { documentId: notebookId, notebookId, path: '/', hpath: '/' };
    const exportTree = () => Promise.all([parentId, childId].map(async (id) => ({
      ...await exportDocument(id, notebookId, kernel, true), siblingOrder: 0,
    })));
    const publish = async (sources: Awaited<ReturnType<typeof exportTree>>, epoch: number, noWithdraw = false) => {
      const batch = await preparePostBatch(sources, target, device);
      await site.submitShare(device, batch, { previewEpoch: epoch, noWithdraw });
      await expect.poll(async () => {
        const result = await site.getJob(device, batch.jobId);
        if (result.state === 'failed') throw new Error(`发布任务失败：${result.errorCode}`);
        return result.state === 'done' && 'posts' in result ? result.posts.map(({ documentId }) => documentId) : [];
      }, { timeout: 5_000, interval: 20 }).toEqual(sources.map(({ documentId }) => documentId));
    };
    const preview = async (sources: Awaited<ReturnType<typeof exportTree>>) =>
      site.previewBatch(device, (await preparePostBatch(sources, target, device)).manifest, { noWithdraw: true });
    const first = await exportTree();
    const before = await preview(first);
    expect(before.firstPublish).toBe(true);
    expect(before.added.map(({ documentId }) => documentId)).toEqual([parentId, childId]);
    await publish(first, before.epoch);

    parent.reversed = true;
    const reordered = await preparePostBatch([{ ...first[0]!, siblingOrder: 1 }, first[1]!], target, device);
    const diff = await site.previewBatch(device, reordered.manifest, { noWithdraw: true, metadata: true });
    expect(diff.modified.map(item => item.documentId)).toEqual([parentId]);
    expect(diff.withdrawn).toEqual([]);
    expect(await preview(await exportTree())).toMatchObject({ firstPublish: false, added: [], modified: [], withdrawn: [] });
    const read = async (id: string) => {
      const page = await fetch(`${origin}/blog/${id}`);
      expect(page.status).toBe(200);
      const $ = load(await page.text());
      return { title: $('h1').text(), text: $('article').text() };
    };
    expect(await read(parentId)).toEqual({ title: '城市散步', text: '合成路线' });
    for (const change of [{ text: '更新的路线' }, { title: '城市散步新标题', hpath: '/城市散步新标题' }]) {
      const previous = await read(parentId);
      Object.assign(parent, change);
      const sources = await exportTree();
      const changes = await preview(sources);
      expect(changes).toMatchObject({ added: [], withdrawn: [], modified: [
        { documentId: parentId, currentTitle: previous.title, title: parent.title },
      ] });
      expect(await read(parentId)).toEqual(previous);
      await publish(selectChangedSources(sources, changes.added, changes.modified), changes.epoch, true);
      expect(await read(parentId)).toEqual({ title: parent.title, text: parent.text });
      expect(await read(childId)).toEqual({ title: '路线备忘', text: '合成备忘' });
      expect(await preview(await exportTree())).toMatchObject({ added: [], modified: [], withdrawn: [] });
    }
  } finally {
    await app.close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
