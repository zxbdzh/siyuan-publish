import { describe, expect, it } from 'vitest';
import {
  buildSharePickerRows, filterSharePickerRows, reconcileSharePicker, setSharePickerBranch,
  setSharePickerDocument, sharePickerCounts, sharePickerExcludedIds, sharePickerRowState,
  type SharePickerDocument, type SharePickerMember,
} from '../src/share-picker.js';

const root = '20261204120000-doc0001';
const childA = '20261204120000-child01';
const childB = '20261204120000-child02';
const grand = '20261204120000-child03';
const candidate = '20261204120000-child04';

const documents: SharePickerDocument[] = [
  { documentId: root, title: '手册', hpath: '/手册', treePath: `/${root}` },
  { documentId: childB, title: '接口说明', hpath: '/手册/接口说明', treePath: `/${root}/${childB}` },
  { documentId: childA, title: '开始', hpath: '/手册/开始', treePath: `/${root}/${childA}` },
  { documentId: grand, title: '旧接口', hpath: '/手册/开始/旧接口', treePath: `/${root}/${childA}/${grand}` },
  { documentId: candidate, title: '新接口', hpath: '/手册/新接口', treePath: `/${root}/${candidate}` },
];
const members: SharePickerMember[] = [
  { documentId: root, title: '手册', treePath: `/${root}`, position: 0 },
  { documentId: childA, title: '开始', treePath: `/${root}/${childA}`, position: 1 },
  { documentId: childB, title: '接口说明', treePath: `/${root}/${childB}`, position: 2 },
];
const order = new Map([[root, 0], [childB, 0], [childA, 1], [grand, 0], [candidate, 2]]);

function baseline() {
  return new Set(members.map(({ documentId }) => documentId));
}

describe('buildSharePickerRows', () => {
  it('按思源同级顺序展开层级，并标出已分享与可加入', () => {
    const rows = buildSharePickerRows(documents, members, root, order);
    expect(rows.map(({ documentId }) => documentId)).toEqual([root, childB, childA, grand, candidate]);
    expect(rows.map(({ depth }) => depth)).toEqual([0, 1, 1, 2, 1]);
    expect(rows.map(({ online }) => online)).toEqual([true, true, true, false, false]);
    expect(rows.filter((row) => row.local && !row.online).map(({ documentId }) => documentId)).toEqual([grand, candidate]);
  });

  it('不漏已在线但移出本地树的成员，放在末尾', () => {
    const outside: SharePickerMember = { documentId: '20261204120000-outside', title: '移出的文档',
      treePath: '/elsewhere/20261204120000-outside', position: 5 };
    const rows = buildSharePickerRows(documents, [...members, outside], root, order);
    expect(rows.at(-1)).toMatchObject({ documentId: outside.documentId, online: true, local: false, depth: 0 });
  });

  it('没有整本顺序时沿用成员位置和标题兜底', () => {
    const rows = buildSharePickerRows(documents, members, root);
    // 后代紧跟其父级，位置兜底只影响同级。
    expect(rows.map(({ documentId }) => documentId)).toEqual([root, childA, grand, childB, candidate]);
  });

  it('整本范围保留主文档外目录的层级和同级顺序', () => {
    const otherRoot = '20261204120000-other01';
    const otherChild = '20261204120000-other02';
    const rows = buildSharePickerRows([
      ...documents,
      { documentId: otherRoot, title: '其他', hpath: '/其他', treePath: `/${otherRoot}` },
      { documentId: otherChild, title: '其他子文', hpath: '/其他/其他子文', treePath: `/${otherRoot}/${otherChild}` },
    ], members, root, new Map([[root, 0], [otherRoot, 1], [otherChild, 0],
      [childB, 0], [childA, 1], [grand, 0], [candidate, 2]]), 'notebook');
    // 顶层目录按思源顺序排列，其他目录的后代仍挂在各自父级下。
    expect(rows.map(({ documentId }) => documentId))
      .toEqual([root, childB, childA, grand, candidate, otherRoot, otherChild]);
    expect(rows.map(({ depth }) => depth)).toEqual([0, 1, 1, 2, 1, 0, 1]);
  });
});

describe('勾选与计数', () => {
  it('根文档不能取消，整支勾选忽略根文档', () => {
    const selected = baseline();
    setSharePickerDocument(selected, root, root, false);
    expect(selected.has(root)).toBe(true);
    const rows = buildSharePickerRows(documents, members, root, order);
    const branch = rows.find(({ documentId }) => documentId === childA)!;
    setSharePickerDocument(selected, root, grand, false);
    expect(sharePickerRowState(rows, selected, branch)).toBe('mixed');
    setSharePickerBranch(rows, selected, root, branch, true);
    expect(selected.has(grand)).toBe(true);
    expect(sharePickerRowState(rows, selected, branch)).toBe('checked');
    setSharePickerBranch(rows, selected, root, branch, false);
    expect(selected.has(childA)).toBe(false);
    expect(selected.has(root)).toBe(true);
    expect(sharePickerRowState(rows, selected, branch)).toBe('unchecked');
  });

  it('固定计数包含原篇数、新增、移除和更新后总数', () => {
    const rows = buildSharePickerRows(documents, members, root, order);
    const selected = baseline();
    selected.delete(childB);
    selected.add(grand);
    expect(sharePickerCounts(rows, selected, baseline())).toEqual({
      original: 3, available: 2, added: 1, removed: 1, total: 3,
    });
  });
});

describe('过滤', () => {
  it('搜索保留匹配行的祖先，仅看变更只留新增和移除', () => {
    const rows = buildSharePickerRows(documents, members, root, order);
    const selected = baseline();
    selected.delete(childB);
    selected.add(grand);
    expect(filterSharePickerRows(rows, '旧接口', false, selected, baseline()).map(({ documentId }) => documentId))
      .toEqual([root, childA, grand]);
    // 仅看变更只展示真正变化的行；层级用缩进和路径提示。
    expect(filterSharePickerRows(rows, '', true, selected, baseline()).map(({ documentId }) => documentId))
      .toEqual([childB, grand]);
  });
});

describe('跟随策略排除', () => {
  it('排除按段包括后代', () => {
    const rows = buildSharePickerRows(documents, members, root, order);
    expect([...sharePickerExcludedIds(rows, [childA])].sort()).toEqual([childA, grand].sort());
    expect([...sharePickerExcludedIds(rows, [grand])]).toEqual([grand]);
    expect([...sharePickerExcludedIds(rows, [])]).toEqual([]);
  });
});

describe('reconcileSharePicker', () => {
  const rows = buildSharePickerRows(documents, members, root, order);

  it('相同变更合并，不产生实质冲突', () => {
    const selected = baseline();
    selected.add(grand);
    selected.delete(childB);
    // 其他设备也新增 grand、移除 childB，作者的相同变更直接合并。
    const latest = members.filter(({ documentId }) => documentId !== childB)
      .concat({ documentId: grand, title: '旧接口', treePath: `/${root}/${childA}/${grand}`, position: 3 });
    const result = reconcileSharePicker({ rows, selected, baseline: baseline(), rootDocumentId: root }, latest);
    expect(result.conflicts).toEqual([]);
    expect([...result.selected].sort()).toEqual([root, childA, grand].sort());
  });

  it('线上新增未核对文档、移除作者保留文档时列出实质冲突', () => {
    const selected = baseline();
    const latest = members.filter(({ documentId }) => documentId !== childB)
      .concat({ documentId: candidate, title: '新接口', treePath: `/${root}/${candidate}`, position: 3 });
    const result = reconcileSharePicker({ rows, selected, baseline: baseline(), rootDocumentId: root }, latest);
    expect(result.conflicts).toEqual([
      { documentId: candidate, title: '新接口', change: 'added' },
      { documentId: childB, title: '接口说明', change: 'removed' },
    ]);
    expect([...result.selected].sort()).toEqual([root, childA, candidate].sort());
    expect(result.members.map(({ documentId }) => documentId)).toEqual([root, childA, candidate]);
  });

  it('最新清单暂时缺少根文档时仍保留分享根', () => {
    const selected = baseline();
    const result = reconcileSharePicker({ rows, selected, baseline: baseline(), rootDocumentId: root }, []);
    expect(result.selected.has(root)).toBe(true);
    expect(result.members.map(({ documentId }) => documentId)).toContain(root);
  });
});
