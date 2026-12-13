import { expect, it } from 'vitest';
import { reviewBlogTree } from '../src/blog-scan.js';
import { fetchBlogTree } from '../src/blog-tree.js';
import type { PublishSite } from '../src/site.js';

const notebookId = '20261203000000-book001';
const device = { deviceId: crypto.randomUUID(), deviceToken: 'credential' };
function fixture(count: number) {
  const docs = Array.from({ length: count }, (_, n) => {
    const id = '20261203000000-' + String(n).padStart(7, '0');
    return { id, path: '/' + id + '.sy', title: '标题' + n, hpath: '/标题' + n, ownDraft: false, text: '静态正文' + n };
  });
  const exported: string[] = [];
  const transport: typeof fetch = async (url, init) => {
    const input = JSON.parse(String(init?.body));
    const id = input.id ?? input.path?.slice(-25, -3);
    const doc = docs[Number(id.slice(-7))]!;
    const ok = (data: unknown) => Response.json({ code: 0, data });
    switch (url) {
      case '/api/file/getFile': return Response.json({ ID: id, Type: 'NodeDocument', Children: [{ Type: 'NodeText', Data: doc.text }] });
      case '/api/filetree/getPathByID': return ok({ notebook: notebookId, path: doc.path });
      case '/api/filetree/getHPathByID': return ok(doc.hpath);
      case '/api/export/exportPreviewHTML':
        exported.push(id);
        return ok({ id, type: 'NodeDocument', attrs: { title: doc.title }, content: '<p>' + doc.text + '</p>' });
      default: throw new Error(String(url));
    }
  };
  const memory = new Map<string,string>();
  const online = new Map<string,string>();
  const site: Pick<PublishSite, 'origin' | 'previewBatch'> = {
    origin: 'https://test.invalid',
    async previewBatch(_, { documents }, options) {
      expect(options?.noWithdraw).toBe(true);
      expect(documents).toHaveLength(count);
      const modified = documents.filter(d => d.digest !== online.get(d.documentId)).map(d => ({
        documentId: d.documentId, title: d.title, currentTitle: d.title, alias: d.documentId }));
      return { firstPublish: !online.size, epoch: 1, added: [], modified, withdrawn: [] };
    },
  };
  const order = new Map(docs.map((doc, i) => [doc.id, i]));
  const scan = (format = 'test') => reviewBlogTree({ docs, order, device, epoch: 1, update: true, site, transport,
    target: { documentId: notebookId, notebookId, hpath: '/', path: '/' }, format, untitled: '无标题',
    storage: { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) }, progress() {} });
  const publish = async () => {
    const plan = await scan();
    for (const doc of plan.batch.manifest.documents) online.set(doc.documentId, doc.digest);
    plan.remember(plan.batch.manifest.documents);
    exported.length = 0;
  };
  return { docs, scan, publish, online, memory, order, exported };
}

it('500 篇改两篇，只导出两篇，预览保留完整范围，零改动不导出', async () => {
  const { docs, publish, scan, exported, memory } = fixture(500);
  await publish();
  expect([...memory.values()].join()).not.toMatch(/标题|静态正文|credential/);
  expect((await scan()).sources).toHaveLength(0);
  const changed = [docs[3]!, docs[499]!];
  for (const doc of changed) doc.text += '同秒再次修改';
  const plan = await scan();
  expect(exported).toEqual(changed.map(doc => doc.id));
  expect(plan.batch.manifest.documents.map(doc => doc.documentId)).toEqual(exported);
  docs[3]!.text += '确认时已再改';
  await expect(plan.verify(plan.sources)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
}, 15_000);

it('目录顺序、依赖、导出格式、线上版本变化和失败篇均重新查，线上冲突不会只传摘要', async () => {
  const { docs, scan, publish, order, online, exported } = fixture(5);
  docs[0]!.text += 'block-ref';
  await publish();
  online.delete(docs[1]!.id);
  order.set(docs[2]!.id, 42);
  const plan = await scan();
  expect(plan.rechecked).toBe(1);
  expect(exported.sort()).toEqual(docs.slice(0, 3).map(d => d.id));
  plan.remember([]);
  exported.length = 0;
  await scan();
  expect(exported).toContain(docs[1]!.id);
  expect((await scan('changed')).sources).toHaveLength(5);
});

it('内核返回满 500 行但未标截断时继续翻页，范围不完整时拒绝撤下', async () => {
  const { docs } = fixture(501);
  const kernel: typeof fetch = async (url, init) => {
    const { stmt, ids } = JSON.parse(String(init?.body));
    const offset = Number(stmt?.split('OFFSET ')[1]);
    return Response.json({ code: 0, data: ids ? Object.fromEntries(ids.map((id: string) => [id, {}])) :
      docs.slice(offset, offset + 500).map(d => ({ ...d, content: d.title })), truncated: false });
  };
  expect(await fetchBlogTree(notebookId, kernel, true)).toHaveLength(501);
  docs[500]!.path = '/20261203000000-missing' + docs[500]!.path;
  await expect(fetchBlogTree(notebookId, kernel, true)).rejects.toThrow();
});
