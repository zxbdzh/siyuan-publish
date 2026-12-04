import { expect, it, vi } from 'vitest';
import { preparePostBatch } from '../src/publish.js';
import { PublishSite } from '../src/site.js';

const jobId = '00000000-0000-4000-8000-000000000002';
const device = { deviceId: '00000000-0000-4000-8000-000000000001', deviceToken: 'A'.repeat(43) };
const notebookId = '20261203110000-g2p4zkn';
const root = '20261203120000-root001';
const child = '20261203120000-chld001';

const source = (documentId: string, title: string, hpath: string, html: string) => ({
  documentId, notebookId, title, hpath, sourceUpdatedAt: 1760000000000, html,
  assets: [{ path: 'assets/共享图片.png', blob: new Blob(['abc'], { type: 'image/png' }) }],
});

it('把整棵子树的文档合成一个博客批次，共用附件只上传一份', async () => {
  const batch = await preparePostBatch([
    source(root, '技术笔记', '/技术笔记', '<p>根</p><img src="assets/共享图片.png">'),
    source(child, '第一章', '/技术笔记/第一章', '<p>子</p><img src="assets/共享图片.png">'),
  ], { documentId: root, notebookId, hpath: '/技术笔记' }, device, jobId);

  const form = batch.form;
  expect([...form.keys()]).toEqual(['manifest', 'file', 'file', 'file']);
  expect(form.getAll('file').map((file) => (file as File).name))
    .toEqual([`docs/${root}.html`, `docs/${child}.html`, 'assets/共享图片.png']);
  const manifest = JSON.parse(form.get('manifest') as string);
  expect(batch.manifest).toEqual(manifest);
  expect(batch.manifest.documents[0]).toMatchObject({ av: [], tags: [] });
  expect(manifest).toMatchObject({
    jobId, deviceId: device.deviceId, kind: 'post', baseRevisionId: null,
    target: { documentId: root, notebookId, scope: 'tree', rootPath: '/技术笔记' },
  });
  expect(manifest.documents.map((doc: { documentId: string; htmlPath: string; title: string }) =>
    [doc.documentId, doc.htmlPath, doc.title])).toEqual([
    [root, `docs/${root}.html`, '技术笔记'],
    [child, `docs/${child}.html`, '第一章'],
  ]);
  expect(manifest.documents[0].assets).toEqual(manifest.documents[1].assets);
});

it('整本笔记本作为根时使用 notebook 作用域，空批次拒绝提交', async () => {
  const batch = await preparePostBatch([source(root, '技术笔记', '/技术笔记', '<p>根</p>')],
    { documentId: root, notebookId, hpath: '/' }, device, jobId);
  expect(JSON.parse(batch.form.get('manifest') as string).target.scope).toBe('notebook');
  await expect(preparePostBatch([], { documentId: root, notebookId, hpath: '/' }, device)).rejects.toThrow();
});

it('轮询博客批次结果时校验每篇文章地址的同源与格式', async () => {
  const origin = 'https://share.example.test';
  const response = (data: object) => Response.json({ code: 0, data });
  const site = new PublishSite(origin, vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response({ jobId, state: 'done', posts: [
      { documentId: root, alias: root, url: `${origin}/blog/${root}` },
      { documentId: child, alias: child, url: 'https://other.example.test/blog/x' },
    ] }))
    .mockResolvedValueOnce(response({ jobId, state: 'done', posts: [
      { documentId: root, alias: root, url: `${origin}/blog/${root}` },
    ] })));
  await expect(site.getJob(device, jobId)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  expect(await site.getJob(device, jobId)).toEqual({ state: 'done', posts: [
    { documentId: root, alias: root, url: `${origin}/blog/${root}` },
  ] });
});
