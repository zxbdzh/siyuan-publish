import { expect, it } from 'vitest';
import { renderAvSnapshot, type AvSnapshot } from '../src/index.js';

it('单元格和表头按文本转义，链接只接受白名单且保留附件笔记本归属', () => {
  const snapshot: AvSnapshot = { blockId: '20261208120000-block01', avId: '20261208120000-av00001',
    viewId: '20261208120000-view001', viewType: 'table', columns: [{ id: 'title', name: '<script>标题</script>', type: 'text' }],
    rows: [
      { id: '1', cells: [{ text: '<img onerror="evil()">', href: 'javascript:evil()' }] },
      { id: '2', cells: [{ text: '外链', href: 'https://example.test/?a="b"' }] },
      { id: '3', cells: [{ text: '跨笔记本', href: 'assets/manual.pdf?box=other-book' }] },
      { id: '4', cells: [{ text: '本篇附件', href: 'assets/manual.pdf?box=current-book' }] },
    ] };
  const html = renderAvSnapshot(snapshot, 'current-book');
  expect(html).not.toContain('<script>');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('javascript:');
  expect(html).not.toContain('box=other-book');
  expect(html).toContain('href="assets/manual.pdf?box=current-book"');
  expect(html).toContain('https://example.test/?a=&quot;b&quot;');
});
