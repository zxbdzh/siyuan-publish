import { expect, it, vi } from 'vitest';
import { blogRootConfirmUrl, docTreeTarget, resolveBlogRootSource } from '../src/blog-root.js';

const notebookId = '20261203000000-book001';
const docId = '20261203000000-doc0001';
const parent = '/20261203000000-parent1';
const kernel = (data: unknown) => Response.json({ code: 0, data });

it('只有单选笔记本或单选文档时才提供右键入口', () => {
  expect(docTreeTarget({ type: 'notebook', items: [{ id: '', notebookId }] }))
    .toEqual({ kind: 'notebook', id: '', notebookId });
  // 思源 3.8.11 在笔记本右键时把笔记本 ID 填进 id，而不是留空。
  expect(docTreeTarget({ type: 'notebook', items: [{ id: notebookId, notebookId }] }))
    .toEqual({ kind: 'notebook', id: '', notebookId });
  expect(docTreeTarget({ type: 'doc', items: [{ id: docId, notebookId }] }))
    .toEqual({ kind: 'doc', id: docId, notebookId });
  // 多选和混选无法确定唯一来源，不能一次误设多个根目录。
  expect(docTreeTarget({ type: 'docs', items: [{ id: docId, notebookId }] })).toBeUndefined();
  expect(docTreeTarget({ type: 'notebooks', items: [{ id: '', notebookId }] })).toBeUndefined();
  expect(docTreeTarget({ type: 'items', items: [{ id: docId, notebookId }] })).toBeUndefined();
  expect(docTreeTarget({ type: 'doc', items: [{ id: 'bad', notebookId }] })).toBeUndefined();
  expect(docTreeTarget({ type: 'doc', items: [] })).toBeUndefined();
});

it('笔记本和文档的来源都由思源内核解析，不采用菜单快照路径', async () => {
  const notebookTransport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(kernel({ notebooks: [{ id: notebookId, name: '知识库' }] }));
  expect(await resolveBlogRootSource({ kind: 'notebook', id: '', notebookId }, notebookTransport))
    .toEqual({ notebookId, path: '/', navName: '知识库', hpath: '/知识库' });
  expect(notebookTransport.mock.calls[0]?.[0]).toBe('/api/notebook/lsNotebooks');

  const docTransport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(kernel({ notebook: notebookId, path: `${parent}/${docId}.sy` }))
    .mockResolvedValueOnce(kernel('/知识库/随笔/工作记录'));
  expect(await resolveBlogRootSource({ kind: 'doc', id: docId, notebookId }, docTransport))
    .toEqual({ notebookId, path: `${parent}/${docId}`, navName: '工作记录', hpath: '/知识库/随笔/工作记录' });
  expect(docTransport.mock.calls[1]?.[0]).toBe('/api/filetree/getHPathByID');
});

it('文档与笔记本不符或路径不是内部 ID 时拒绝，避免加上错误来源', async () => {
  const mismatch = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(kernel({ notebook: '20261203000000-other01', path: `/${docId}.sy` }));
  await expect(resolveBlogRootSource({ kind: 'doc', id: docId, notebookId }, mismatch))
    .rejects.toThrow('思源未能确认该文档的内部路径');

  const humanPath = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(kernel({ notebook: notebookId, path: `/随笔/${docId}.sy` }));
  await expect(resolveBlogRootSource({ kind: 'doc', id: docId, notebookId }, humanPath))
    .rejects.toThrow('思源未能确认该文档的内部路径');
});

it('确认链接只指向已绑定站点的博客根目录页', () => {
  const url = new URL(blogRootConfirmUrl('https://share.example.test', { notebookId, path: parent, navName: '随笔' }));
  expect(url.origin).toBe('https://share.example.test');
  expect(url.pathname).toBe('/admin/blog-roots');
  expect(url.searchParams.get('notebook')).toBe(notebookId);
  expect(url.searchParams.get('path')).toBe(parent);
  expect(url.searchParams.get('name')).toBe('随笔');
});

it('发布根目录同时解析内部路径和人类路径，笔记本根用自身作为目标', async () => {
  const { resolvePublishRoot } = await import('../src/blog-root.js');
  expect(await resolvePublishRoot({ kind: 'notebook', id: '', notebookId }))
    .toEqual({ documentId: notebookId, notebookId, path: '/', hpath: '/' });
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(kernel({ notebook: notebookId, path: `${parent}/${docId}.sy` }))
    .mockResolvedValueOnce(kernel('/知识库/随笔'))
    .mockResolvedValueOnce(kernel('/知识库/随笔/工作记录'));
  expect(await resolvePublishRoot({ kind: 'doc', id: docId, notebookId }, transport))
    .toEqual({ documentId: docId, notebookId, path: `${parent}/${docId}`, hpath: '/知识库/随笔/工作记录' });
});
