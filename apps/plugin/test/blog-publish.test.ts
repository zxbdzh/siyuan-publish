import { expect, it, vi } from 'vitest';
import { hasBlogBody, preparePostBatch, selectChangedSources } from '../src/publish.js';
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

it.each([
  ['<div class="p"><p>&nbsp;​</p></div>', false],
  ['<span data-type="tag">内部标签</span><script>无正文</script>', false],
  ['<img src="assets/缺失.png">', false],
  ['<img src="assets/%E5%85%B1%E4%BA%AB%E5%9B%BE%E7%89%87.png">', true],
  ['<hr>', true],
  ['<div data-content="graph TD; A-->B"></div>', true],
] as const)('判断首发时只有可读正文才作为文章：%s', (html, expected) => {
  expect(hasBlogBody(source(root, '目录', '/目录', html))).toBe(expected);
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
      { documentId: root, alias: '工作记录', url: `${origin}/blog/工作记录` },
    ] })));
  await expect(site.getJob(device, jobId)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  expect(await site.getJob(device, jobId)).toEqual({ state: 'done', posts: [
    { documentId: root, alias: '工作记录', url: `${origin}/blog/${encodeURIComponent('工作记录')}` },
  ] });
});

it('更新批次只保留站点判定为新增或修改的文档', () => {
  const all = [source(root, '根', '/根', '<p>根</p>'), source(child, '子', '/根/子', '<p>子</p>')];
  // 站点清单里缺席的文章不参与更新，也不会被当作撤下候选手动提交。
  expect(selectChangedSources(all, [{ documentId: child }], []).map(({ documentId }) => documentId)).toEqual([child]);
  expect(selectChangedSources(all, [], [{ documentId: root }]).map(({ documentId }) => documentId)).toEqual([root]);
  expect(selectChangedSources(all, [], [])).toEqual([]);
});
