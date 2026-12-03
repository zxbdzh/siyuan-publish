import { expect, it } from 'vitest';
import { isCoveredByBlogRoots, blogRootsOverlap, normalizeBlogPath } from '../src/publish/blog-coverage.js';

const notebookId = '20261203000000-book001';
const parent = '/20261203000000-parent1';
const child = `${parent}/20261203000000-child01`;
const root = { notebookId, path: parent, enabled: true };
const nestedRoot = { notebookId, path: child, enabled: true };

it('按笔记本与路径段识别覆盖，重叠根只产生一个资格判断', () => {
  const document = { notebookId, path: child };
  expect(blogRootsOverlap(root, nestedRoot)).toBe(true);
  expect(blogRootsOverlap(nestedRoot, root)).toBe(true);
  expect(blogRootsOverlap(root, { ...nestedRoot, notebookId: '20261203000000-book002' })).toBe(false);
  expect(blogRootsOverlap(root, { ...nestedRoot, path: '/20261203000000-parent2' })).toBe(false);
  expect(isCoveredByBlogRoots(document, [root, nestedRoot])).toBe(true);
  expect(isCoveredByBlogRoots(document, [{ ...root, enabled: false }, nestedRoot])).toBe(true);
  expect(isCoveredByBlogRoots(document, [{ ...root, enabled: false }, { ...nestedRoot, enabled: false }])).toBe(false);
});

it('整本笔记本覆盖本笔记本，规范化内部路径且拒绝不明确的目录格式', () => {
  expect(normalizeBlogPath('')).toBe('/');
  expect(normalizeBlogPath('/')).toBe('/');
  expect(normalizeBlogPath(` ${child}.sy `)).toBe(child);
  expect(normalizeBlogPath(`${child}/`)).toBe(child);
  expect(normalizeBlogPath(`${parent}//20261203000000-child01`)).toBeUndefined();
  expect(normalizeBlogPath('/工作笔记')).toBeUndefined();
  expect(normalizeBlogPath(`${parent}/../20261203000000-child01`)).toBeUndefined();
  expect(blogRootsOverlap({ ...root, path: '/' }, nestedRoot)).toBe(true);
  expect(isCoveredByBlogRoots({ notebookId, path: child }, [{ ...root, path: '/' }])).toBe(true);
});
