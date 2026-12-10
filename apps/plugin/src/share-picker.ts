// 「管理分享内容」的纯逻辑：按思源目录树合并线上成员、搜索、整支勾选与基线重算。
// 这里不碰 DOM，渲染和请求留在 index.ts，便于单独验证选择与冲突规则。

export type SharePickerMember = { documentId: string; title: string; treePath?: string | null;
  hpath?: string; position?: number };
export type SharePickerDocument = { documentId: string; title: string; hpath: string; treePath: string };

/** 树上的一行：local 表示当前思源目录树可见，online 表示这条链接已分享。 */
export type SharePickerRow = SharePickerMember & {
  treePath: string | null;
  depth: number;
  local: boolean;
  online: boolean;
  position: number;
};

export type SharePickerCounts = { original: number; available: number; added: number; removed: number; total: number };
export type SharePickerConflict = { documentId: string; title: string; change: 'added' | 'removed' };
export type SharePickerReconcile = { selected: Set<string>; members: SharePickerMember[]; conflicts: SharePickerConflict[] };

const maxPosition = Number.MAX_SAFE_INTEGER;

function titleCompare(a: SharePickerRow, b: SharePickerRow) {
  return a.title.localeCompare(b.title, 'zh');
}

/**
 * 合并本地子树与线上成员：本地文档提供层级和最新标题，线上成员保证移出目录、
 * 暂时不可读的分享不会被漏掉。同级顺序优先用思源返回的次序，其次沿用成员位置。
 * scope 为 notebook 时按整本森林还原，主文档外其他目录也保留层级和同级顺序。
 */
export function buildSharePickerRows(documents: readonly SharePickerDocument[], members: readonly SharePickerMember[],
  rootDocumentId: string, order: ReadonlyMap<string, number> = new Map(),
  scope: 'tree' | 'notebook' = 'tree'): SharePickerRow[] {
  const memberById = new Map(members.map((member) => [member.documentId, member] as const));
  const rows = new Map<string, SharePickerRow>();
  for (const doc of documents) {
    const member = memberById.get(doc.documentId);
    rows.set(doc.documentId, {
      documentId: doc.documentId,
      title: doc.title || member?.title || '',
      hpath: doc.hpath,
      treePath: doc.treePath || null,
      depth: 0,
      local: true,
      online: member !== undefined,
      position: member?.position ?? maxPosition,
    });
  }
  for (const member of members) {
    if (rows.has(member.documentId)) continue;
    rows.set(member.documentId, {
      documentId: member.documentId,
      title: member.title,
      hpath: member.hpath ?? '',
      treePath: member.treePath ?? null,
      depth: 0,
      local: false,
      online: true,
      position: member.position ?? maxPosition,
    });
  }

  const rootPath = rows.get(rootDocumentId)?.treePath ?? null;
  // 整本范围按真实森林还原；子树链接只保留根目录范围，其余线上成员追加在末尾。
  const inside = (row: SharePickerRow) => row.local && !!row.treePath && (scope === 'notebook' ||
    !rootPath || row.treePath === rootPath || row.treePath.startsWith(`${rootPath}/`));
  const parentPath = (row: SharePickerRow) => {
    const index = row.treePath!.lastIndexOf('/');
    return index <= 0 ? '' : row.treePath!.slice(0, index);
  };
  const children = new Map<string, SharePickerRow[]>();
  for (const row of rows.values()) {
    if (!inside(row)) continue;
    const parent = scope === 'tree' && row.treePath === rootPath ? '' : parentPath(row);
    const list = children.get(parent) ?? [];
    list.push(row);
    children.set(parent, list);
  }
  // 思源返回的是同级序号；成员位置和标题只作为旧站、暂时缺失时的兜底。
  for (const list of children.values()) {
    list.sort((a, b) => (order.get(a.documentId) ?? a.position) - (order.get(b.documentId) ?? b.position) || titleCompare(a, b));
  }

  const result: SharePickerRow[] = [];
  const visited = new Set<string>();
  const visit = (parent: string, depth: number) => {
    for (const row of children.get(parent) ?? []) {
      if (visited.has(row.documentId)) continue;
      visited.add(row.documentId);
      row.depth = depth;
      result.push(row);
      visit(row.treePath!, depth + 1);
    }
  };
  visit('', 0);
  // 已移出当前目录的线上成员没有本地层级，放在末尾并保持成员位置，不能丢。
  const outside = [...rows.values()].filter((row) => !visited.has(row.documentId))
    .sort((a, b) => a.position - b.position || titleCompare(a, b));
  for (const row of outside) {
    row.depth = 0;
    result.push(row);
  }
  return result;
}

/** 根文档是链接本身，任何取消勾选或整支反选都不能把它移除。 */
export function setSharePickerDocument(selected: Set<string>, rootDocumentId: string, documentId: string, checked: boolean) {
  if (documentId === rootDocumentId) return;
  if (checked) selected.add(documentId);
  else selected.delete(documentId);
}

/** 整支勾选：目录行连同其所有后代一起改变，根文档始终保留。 */
export function setSharePickerBranch(rows: readonly SharePickerRow[], selected: Set<string>, rootDocumentId: string,
  row: SharePickerRow, checked: boolean) {
  for (const candidate of rows) {
    const inBranch = candidate.documentId === row.documentId ||
      (!!row.treePath && !!candidate.treePath && candidate.treePath.startsWith(`${row.treePath}/`));
    if (!inBranch || candidate.documentId === rootDocumentId) continue;
    if (checked) selected.add(candidate.documentId);
    else selected.delete(candidate.documentId);
  }
}

/** 整支勾选框的三态：全部选中、全未选中或只选中一部分。 */
export function sharePickerRowState(rows: readonly SharePickerRow[], selected: ReadonlySet<string>,
  row: SharePickerRow): 'checked' | 'unchecked' | 'mixed' {
  let total = 0;
  let checked = 0;
  for (const candidate of rows) {
    const inBranch = candidate.documentId === row.documentId ||
      (!!row.treePath && !!candidate.treePath && candidate.treePath.startsWith(`${row.treePath}/`));
    if (!inBranch) continue;
    total++;
    if (selected.has(candidate.documentId)) checked++;
  }
  return checked === 0 ? 'unchecked' : checked === total ? 'checked' : 'mixed';
}

/** 搜索与「仅看变更」只过滤展示；匹配行的祖先保留，树层级才不会断。 */
export function filterSharePickerRows(rows: readonly SharePickerRow[], query: string, changesOnly: boolean,
  selected: ReadonlySet<string>, baseline: ReadonlySet<string>): SharePickerRow[] {
  const text = query.trim().toLowerCase();
  if (!text && !changesOnly) return [...rows];
  const byId = new Map(rows.map((row) => [row.documentId, row] as const));
  const byPath = new Map(rows.flatMap((row) => row.treePath ? [[row.treePath, row] as const] : []));
  const visible = new Set<string>();
  for (const row of rows) {
    // 变更 = 勾选状态与线上基线不同；未加入的候选和未移除的成员都不算变更。
    if (changesOnly && selected.has(row.documentId) === baseline.has(row.documentId)) continue;
    if (text && !`${row.title}\n${row.hpath}`.toLowerCase().includes(text)) continue;
    visible.add(row.documentId);
  }
  // 仅看变更时只展示真正变化的行，层级用缩进和路径提示；搜索时保留祖先便于定位。
  if (changesOnly) return rows.filter((row) => visible.has(row.documentId));
  for (const documentId of [...visible]) {
    let path = byId.get(documentId)?.treePath ?? null;
    while (path) {
      const parent = path.slice(0, path.lastIndexOf('/'));
      if (!parent || parent === path) break;
      path = parent;
      const ancestor = byPath.get(path);
      if (!ancestor) break;
      visible.add(ancestor.documentId);
    }
  }
  return rows.filter((row) => visible.has(row.documentId));
}

/** 固定计数：原篇数、新增、移除、更新后，加上可加入数用于摘要。 */
export function sharePickerCounts(rows: readonly SharePickerRow[], selected: ReadonlySet<string>,
  baseline: ReadonlySet<string>): SharePickerCounts {
  let added = 0;
  let removed = 0;
  for (const documentId of selected) if (!baseline.has(documentId)) added++;
  for (const documentId of baseline) if (!selected.has(documentId)) removed++;
  return {
    original: baseline.size,
    available: rows.filter((row) => row.local && !row.online).length,
    added,
    removed,
    total: selected.size,
  };
}

/**
 * 跟随策略的排除按段生效：命中任一祖先文档 ID 的后代都算「不跟随」。
 * 选择器据此标记整支，并阻止把未在线的排除分支重新加入。
 */
export function sharePickerExcludedIds(rows: readonly SharePickerRow[], excludedIds: readonly string[]): Set<string> {
  const excluded = new Set(excludedIds);
  const result = new Set<string>();
  for (const row of rows) {
    const segments = row.treePath?.split('/').filter(Boolean) ?? [];
    if (excluded.has(row.documentId) || segments.some((documentId) => excluded.has(documentId))) {
      result.add(row.documentId);
    }
  }
  return result;
}

/**
 * 线上基线被其他设备更新后，按作者勾选的意图重算：
 * 最终清单 =（最新线上清单 − 作者移除）∪ 作者新增。
 * 相同变更自然合并；重算结果与已核对清单不同时列为实质冲突，交作者再确认一次。
 */
export function reconcileSharePicker(state: { rows: readonly SharePickerRow[]; selected: ReadonlySet<string>;
  baseline: ReadonlySet<string>; rootDocumentId: string }, latest: readonly SharePickerMember[]): SharePickerReconcile {
  const latestById = new Map(latest.map((member) => [member.documentId, member] as const));
  const rowsById = new Map(state.rows.map((row) => [row.documentId, row] as const));
  const added = [...state.selected].filter((documentId) => !state.baseline.has(documentId));
  const removed = [...state.baseline].filter((documentId) => !state.selected.has(documentId));
  const next = new Set(latestById.keys());
  for (const documentId of removed) next.delete(documentId);
  for (const documentId of added) next.add(documentId);
  // 主文档必须保留；即使最新线上清单暂时缺失，也不能把分享根移除。
  next.add(state.rootDocumentId);

  const conflicts: SharePickerConflict[] = [];
  const titleOf = (documentId: string) => latestById.get(documentId)?.title ??
    rowsById.get(documentId)?.title ?? '';
  for (const documentId of next) {
    if (!state.selected.has(documentId)) conflicts.push({ documentId, title: titleOf(documentId), change: 'added' });
  }
  for (const documentId of state.selected) {
    if (!next.has(documentId)) conflicts.push({ documentId, title: titleOf(documentId), change: 'removed' });
  }

  // 保持思源真实层级顺序：本地树里的文档按 picker 行顺序，线上新增的文档追加在后。
  const members: SharePickerMember[] = state.rows
    .filter((row) => next.has(row.documentId))
    .map(({ documentId, title, treePath }) => ({ documentId, title, treePath }));
  const known = new Set(members.map(({ documentId }) => documentId));
  for (const member of latest) {
    if (next.has(member.documentId) && !known.has(member.documentId)) members.push(member);
  }
  return { selected: next, members, conflicts };
}
