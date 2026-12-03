import { expect, it, vi } from 'vitest';
import { fetchBlogTree, parseDraftAttribute, scanBlogTree, type BlogTreeRow } from '../src/blog-tree.js';

const notebookId = '20261203000000-book001';
const root = '20261203000000-root001';
const child = '20261203000000-chld001';
const grand = '20261203000000-grand01';
const other = '20261203000000-other01';

const row = (id: string, path: string, hpath: string, draft = false): BlogTreeRow => ({
  id, path, hpath, title: hpath.split('/').at(-1) ?? '',
  ial: `{: id="${id}" type="doc" title="${hpath.split('/').at(-1) ?? ''}"${draft ? ' custom-blog-draft="true"' : ''}}`,
});

const tree = [
  row(root, `/${root}.sy`, '/技术笔记'),
  row(child, `/${root}/${child}.sy`, '/技术笔记/入门'),
  row(grand, `/${root}/${child}/${grand}.sy`, '/技术笔记/入门/第一章'),
  row(other, `/${other}.sy`, '/另一个笔记本外的文档'),
];

it('只识别自定义属性里的草稿标记，其他取值都不算草稿', () => {
  expect(parseDraftAttribute('{: id="x" custom-blog-draft="true"}')).toBe(true);
  expect(parseDraftAttribute('{: custom-blog-draft="false"}')).toBe(false);
  // 空值是思源删除属性的写法，不能当成草稿。
  expect(parseDraftAttribute('{: custom-blog-draft=""}')).toBe(false);
  expect(parseDraftAttribute('{: id="x"}')).toBe(false);
  expect(parseDraftAttribute('')).toBe(false);
  expect(parseDraftAttribute(undefined)).toBe(false);
});

it('父目录草稿时整棵子树暂停发布，恢复父级后子文档自己的草稿设置仍保留', () => {
  const scanned = scanBlogTree([...tree.slice(0, 2), row(grand, `/${root}/${child}/${grand}.sy`, '/技术笔记/入门/第一章')], `/${root}`);
  expect(scanned.map((doc) => [doc.id, doc.ownDraft, doc.draft])).toEqual([
    [root, false, false],
    [child, false, false],
    [grand, false, false],
  ]);

  // 父目录被标记草稿：子树全部暂停，但子文档自身没有写草稿属性。
  const parentDraft = scanBlogTree([tree[0]!, row(child, `/${root}/${child}.sy`, '/技术笔记/入门', true), tree[2]!], `/${root}`);
  expect(parentDraft.map((doc) => [doc.id, doc.ownDraft, doc.draft])).toEqual([
    [root, false, false],
    [child, true, true],
    [grand, false, true],
  ]);

  // 恢复父级后，子文档自己的草稿设置不受影响，仍然暂停。
  const restored = scanBlogTree([tree[0]!, row(child, `/${root}/${child}.sy`, '/技术笔记/入门', true), tree[2]!], `/${root}`);
  expect(restored.find((doc) => doc.id === grand)).toMatchObject({ ownDraft: false, draft: true });
});

it('根文档自身为草稿时整棵树都不发布', () => {
  const scanned = scanBlogTree([row(root, `/${root}.sy`, '/技术笔记', true), tree[1]!, tree[2]!], `/${root}`);
  expect(scanned.every((doc) => doc.draft)).toBe(true);
  expect(scanned.map((doc) => doc.ownDraft)).toEqual([true, false, false]);
});

it('只扫描根目录子树，根外文档不进入批次', () => {
  const scanned = scanBlogTree(tree, `/${root}`);
  expect(scanned.map((doc) => doc.id)).toEqual([root, child, grand]);
  // 整本笔记本作为根时包含全部文档，顺序沿用查询结果（后续前后篇依赖思源树顺序）。
  expect(scanBlogTree(tree, '/').map((doc) => doc.id)).toEqual([root, child, grand, other]);
});

it('路径前缀必须按段匹配，不能把同前缀的另一篇文档算进子树', () => {
  const sibling = row('20261203000000-sibli01', `/${root}1.sy`, '/技术笔记续');
  const scanned = scanBlogTree([tree[0]!, sibling], `/${root}`);
  expect(scanned.map((doc) => doc.id)).toEqual([root]);
});

it('分页读取整棵文档树，遇到截断继续取下一页', async () => {
  const page = (rows: unknown[], truncated: boolean) => Response.json({ code: 0, data: rows, truncated });
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(page([{ id: root, path: `/${root}.sy`, hpath: '/技术笔记', content: '技术笔记', ial: '{}' }], true))
    .mockResolvedValueOnce(page([{ id: child, path: `/${root}/${child}.sy`, hpath: '/技术笔记/入门', content: '入门', ial: '{}' }], false));
  const rows = await fetchBlogTree(notebookId, transport);
  expect(rows.map((entry) => entry.id)).toEqual([root, child]);
  expect(transport).toHaveBeenCalledTimes(2);
  const [url, init] = transport.mock.calls[1]!;
  expect(url).toBe('/api/query/sql');
  expect(JSON.parse(String(init?.body)).stmt).toContain('OFFSET 1');
});

it('拒绝来自其他笔记本或字段异常的文档行', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ code: 0, data: [
    { id: root, path: `/${root}.sy`, hpath: '/技术笔记', content: '技术笔记', ial: '{}' },
    { id: 'bad', path: '/x.sy', hpath: '/x', content: 'x', ial: '{}' },
  ], truncated: false }));
  expect((await fetchBlogTree(notebookId, transport)).map((entry) => entry.id)).toEqual([root]);
});
