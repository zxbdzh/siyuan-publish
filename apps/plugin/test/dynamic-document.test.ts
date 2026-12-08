import { expect, it, vi } from 'vitest';
import { exportDynamicDocument } from '../src/dynamic-document.js';

const doc = '20261208120000-root001';
const blockId = '20261208120000-block01';
const avId = '20261208120000-av00001';
const viewId = '20261208120000-view001';
const queryId = '20261208120000-query01';
const sourceId = '20261208120000-source1';
const raw = (nodes: unknown[]) => JSON.stringify({ ID: doc, Type: 'NodeDocument', Children: nodes });
const avNode = { ID: blockId, Type: 'NodeAttributeView', AttributeViewID: avId };
const queryNode = { ID: queryId, Type: 'NodeBlockQueryEmbed', Children: [{ Type: 'NodeBlockQueryEmbedScript', Data: 'select * from blocks limit 2' }] };
const columns = [{ id: 'primary', name: '来源', type: 'block', hidden: true }, { id: 'price', name: '价格', type: 'number' }];
const row = (id: string, amount: number, source = sourceId) => ({ id, cells: [
  { value: { keyID: 'price', type: 'number', blockID: id, number: { content: amount, isNotEmpty: true, formattedContent: `${amount} 元` } } },
  { value: { keyID: 'primary', type: 'block', blockID: id, block: { id: source, content: '隐藏来源标题' } } },
] });
const dom = `<p data-node-id="20261208120000-normal1">正文</p><div data-node-id="${blockId}" data-type="NodeAttributeView" data-av-id="${avId}"></div>`;

function fixture(options: { columns?: unknown[]; rows?: unknown[]; rowCount?: number; dom?: string; group?: unknown } = {}) {
  const request = vi.fn(async (url: string, body: Record<string, unknown>) => {
    if (url === '/api/block/getBlockDOM') return { id: doc, dom: options.dom ?? dom };
    if (url === '/api/av/renderAttributeView') {
      expect(body).toMatchObject({ id: avId, blockID: blockId, createIfNotExist: false, pageSize: 50 });
      return { id: avId, viewID: viewId, viewType: 'table', view: { id: viewId, columns: options.columns ?? columns,
        rows: options.rows ?? [row('row-one', 12)], rowCount: options.rowCount ?? 1, group: options.group ?? null } };
    }
    throw new Error(`意外请求 ${url}`);
  });
  return request;
}

it('按字段ID对齐值、隐藏列不公开，但隐藏主键来源仍纳入保护', async () => {
  const request = fixture();
  const result = await exportDynamicDocument(raw([avNode]), doc, request);
  expect(result?.html).toContain('<th>价格</th>');
  expect(result?.html).toContain('<td>12 元</td>');
  expect(result?.html).not.toContain('隐藏来源标题');
  expect(result?.dynamicScope).toEqual([{ blockId, kind: 'av', sourceId: avId, viewId,
    rowIds: ['row-one'], fieldIds: ['price'], sourceIds: [sourceId] }]);
  expect(result?.av[0]?.rows[0]?.cells).toEqual([{ text: '12 元' }]);
});

it('分两页累计完整行，锁定首次视图并拒绝分页重复', async () => {
  const request = fixture();
  request.mockImplementation(async (url, body) => {
    if (url === '/api/block/getBlockDOM') return { id: doc, dom };
    const page = Number(body.page);
    expect(body.viewID).toBe(page === 1 ? '' : viewId);
    return { id: avId, viewID: viewId, viewType: 'table', view: { id: viewId, columns,
      rows: [row(page === 1 ? 'row-one' : 'row-two', page)], rowCount: 2, group: null } };
  });
  expect((await exportDynamicDocument(raw([avNode]), doc, request))?.dynamicScope[0]?.rowIds).toEqual(['row-one', 'row-two']);
  await expect(exportDynamicDocument(raw([avNode]), doc, fixture({ rowCount: 2 }))).rejects.toMatchObject({ key: 'dynamicSnapshotUnsupported' });
});

it.each([
  { columns: [{ id: 'price', name: '关联', type: 'relation' }] },
  { columns: [{ id: 'price', name: '模板', type: 'text', template: 'fetch secret' }] },
  { group: { field: 'price' } }, { rows: [], rowCount: 1 },
  { rows: [row('row-one', 12, '')] },
  { dom: '<p>缺少动态占位</p>' },
])('不完整或未支持的快照整篇失败：%j', async (options) => {
  await expect(exportDynamicDocument(raw([avNode]), doc, fixture(options))).rejects.toMatchObject({ key: 'dynamicSnapshotUnsupported' });
});

it('查询以同一次响应生成展示和来源，包含嵌入内的引用块身份', async () => {
  const childId = '20261208120000-child01';
  const refId = '20261208120000-ref0001';
  const queryDom = `<div data-node-id="${queryId}" data-type="NodeBlockQueryEmbed" data-content="select * from blocks limit 2"></div>`;
  const request = vi.fn(async (url: string) => url === '/api/block/getBlockDOM' ? { id: doc, dom: queryDom }
    : { blocks: [{ block: { id: sourceId, rootID: sourceId,
      content: `<p data-node-id="${childId}">已确认正文 <span data-type="block-ref" data-id="${refId}">引用</span></p>` } }] });
  const result = await exportDynamicDocument(raw([queryNode]), doc, request);
  expect(result?.html).toContain('已确认正文');
  expect(result?.dynamicScope[0]?.sourceIds).toEqual([sourceId, childId, refId]);
  expect(result?.dynamicScope[0]?.rowIds).toEqual([sourceId]);
});

it('嵌套动态来源不能悄悄当作普通正文公开', async () => {
  const request = vi.fn(async (url: string) => url === '/api/block/getBlockDOM' ? { id: doc,
    dom: `<div data-node-id="${queryId}" data-type="NodeBlockQueryEmbed" data-content="select * from blocks limit 2"></div>` }
    : { blocks: [{ block: { id: sourceId, rootID: sourceId, content: '<div data-type="NodeAttributeView"></div>' } }] });
  await expect(exportDynamicDocument(raw([queryNode]), doc, request)).rejects.toMatchObject({ key: 'dynamicSnapshotUnsupported' });
});
