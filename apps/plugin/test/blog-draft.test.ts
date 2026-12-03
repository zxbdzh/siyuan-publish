import { expect, it, vi } from 'vitest';
import { readDraft, setDraft } from '../src/blog-draft.js';

const documentId = '20261203000000-doc0001';
const kernel = (data: unknown) => Response.json({ code: 0, data });

it('从文档自定义属性读取草稿状态', async () => {
  expect(await readDraft(documentId, vi.fn<typeof fetch>()
    .mockResolvedValueOnce(kernel({ id: documentId, 'custom-blog-draft': 'true' })))).toBe(true);
  expect(await readDraft(documentId, vi.fn<typeof fetch>()
    .mockResolvedValueOnce(kernel({ id: documentId })))).toBe(false);
});

it('标记草稿写入 true，取消草稿写入空值以删除属性', async () => {
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => kernel(null));
  await setDraft(documentId, true, transport);
  expect(JSON.parse(String(transport.mock.calls[0]![1]?.body))).toEqual({
    id: documentId, attrs: { 'custom-blog-draft': 'true' },
  });
  await setDraft(documentId, false, transport);
  expect(JSON.parse(String(transport.mock.calls[1]![1]?.body))).toEqual({
    id: documentId, attrs: { 'custom-blog-draft': '' },
  });
  expect(transport.mock.calls[0]![0]).toBe('/api/attr/setBlockAttrs');
});

it('思源返回非零代码时报错，不把失败当成已保存', async () => {
  await expect(setDraft(documentId, true, vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: -1, msg: 'failed' })))).rejects.toThrow('思源未能保存草稿标记');
  await expect(readDraft(documentId, vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: -1 })))).rejects.toThrow('思源未能读取草稿状态');
});
