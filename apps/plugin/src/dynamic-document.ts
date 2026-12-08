import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { avSnapshotSchema, dynamicScopeSchema, renderAvSnapshot, type AvSnapshot, type DynamicScope } from '@siyuan-publish/shared';
import { pluginError } from './message-error.js';

const idPattern = /^\d{14}-[a-z0-9]{7}$/;
type JsonRequest = (path: string, body: Record<string, unknown>) => Promise<unknown>;
type SourceNode = { ID?: string; Type?: string; AttributeViewID?: string; Children?: SourceNode[] };
type Value = { keyID: string; type: string; blockID: string; [key: string]: unknown };
type Column = { id: string; name: string; type: string; hidden?: boolean; template?: string };
type Row = { id: string; cells: { value: Value }[] };
type View = { id: string; columns: Column[]; rows: Row[]; rowCount: number; group?: unknown; groups?: unknown[] };
type AvResponse = { id: string; viewID: string; viewType: string; view: View; pendingHTTPTemplates?: unknown[] };
const unsupported = () => pluginError('dynamicSnapshotUnsupported', '动态内容未能生成完整且可核对来源的快照，网站保留上一版。');
const escape = (value: string) => value.replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};

function cell(value: Value): { text: string; href?: string } {
  const payload = object(value[value.type]);
  if (value.type === 'text' || value.type === 'block') return { text: typeof payload.content === 'string' ? payload.content : '' };
  if (value.type === 'number' || value.type === 'date') {
    if (!payload.isNotEmpty) return { text: '' };
    if (typeof payload.formattedContent !== 'string') throw unsupported();
    return { text: payload.formattedContent };
  }
  if (value.type === 'select' || value.type === 'mSelect') {
    const options = value.mSelect ?? [];
    if (!Array.isArray(options) || options.some((item) => typeof item?.content !== 'string')) throw unsupported();
    return { text: options.map((item) => item.content).join(', ') };
  }
  if (value.type === 'checkbox') return { text: payload.checked === true ? '☑' : '☐' };
  if (value.type === 'url' || value.type === 'email' || value.type === 'phone') {
    if (payload.content === undefined) return { text: '' };
    if (typeof payload.content !== 'string') throw unsupported();
    return { text: payload.content, ...(value.type === 'url' ? { href: payload.content }
      : value.type === 'email' ? { href: `mailto:${payload.content}` } : {}) };
  }
  // shortcut: 关联、汇总、模板与资源字段尚未核实全部隐含来源，接通其来源枚举前整篇拒绝。
  throw unsupported();
}

async function attributeView(node: SourceNode, request: JsonRequest): Promise<{ snapshot: AvSnapshot; scope: DynamicScope[number] }> {
  if (!node.ID || !node.AttributeViewID || !idPattern.test(node.ID) || !idPattern.test(node.AttributeViewID)) throw unsupported();
  const snapshots: Row[] = [];
  let first: AvResponse | undefined;
  const seen = new Set<string>();
  for (let page = 1; page <= 201; page++) {
    const data = await request('/api/av/renderAttributeView', { id: node.AttributeViewID, blockID: node.ID,
      viewID: first?.viewID ?? '', page, pageSize: 50, query: '', createIfNotExist: false }) as AvResponse | null;
    if (!data || data.id !== node.AttributeViewID || !idPattern.test(data.viewID) || !data.view ||
        !['table', 'list'].includes(data.viewType) || data.view.id !== data.viewID ||
        !Array.isArray(data.view.columns) || !Array.isArray(data.view.rows) || !Number.isSafeInteger(data.view.rowCount) ||
        data.view.rowCount < 0 || data.view.rowCount > 10_000 || data.view.group || data.view.groups?.length ||
        data.pendingHTTPTemplates?.length) throw unsupported();
    if (first && (data.viewID !== first.viewID || data.view.rowCount !== first.view.rowCount ||
        JSON.stringify(data.view.columns) !== JSON.stringify(first.view.columns))) throw unsupported();
    first ??= data;
    for (const row of data.view.rows) {
      if (typeof row.id !== 'string' || !row.id || seen.has(row.id) || !Array.isArray(row.cells)) throw unsupported();
      seen.add(row.id);
      snapshots.push(row);
    }
    if (snapshots.length === first.view.rowCount) break;
    if (!data.view.rows.length || snapshots.length > first.view.rowCount) throw unsupported();
  }
  if (!first || snapshots.length !== first.view.rowCount) throw unsupported();
  const supported = new Set(['text', 'block', 'number', 'date', 'select', 'mSelect', 'checkbox', 'url', 'email', 'phone']);
  // 隐藏列不公开；主键即使隐藏仍要核对绑定来源，不能误把 itemID 当成笔记块 ID。
  const columns = first.view.columns.filter((column) => !column.hidden);
  if (columns.some((column) => !supported.has(column.type) || column.template)) throw unsupported();
  const sourceIds = new Set<string>();
  const rows = snapshots.map((row) => {
    const values = new Map<string, Value>();
    for (const item of row.cells) {
      const value = item?.value;
      if (!value || typeof value.keyID !== 'string' || values.has(value.keyID) || value.blockID !== row.id) throw unsupported();
      values.set(value.keyID, value);
      if (value.type === 'block') {
        const block = object(value.block);
        if (typeof block.id !== 'string' || !idPattern.test(block.id)) throw unsupported();
        sourceIds.add(block.id);
      }
    }
    return { id: row.id, cells: columns.map((column) => {
      const value = values.get(column.id);
      if (!value || value.type !== column.type) throw unsupported();
      return cell(value);
    }) };
  });
  const snapshot = avSnapshotSchema.parse({ blockId: node.ID, avId: node.AttributeViewID, viewId: first.viewID,
    viewType: first.viewType, columns: columns.map(({ id, name, type }) => ({ id, name, type })), rows });
  return { snapshot, scope: { blockId: node.ID, kind: 'av', sourceId: node.AttributeViewID, viewId: first.viewID,
    rowIds: rows.map((row) => row.id), fieldIds: columns.map((column) => column.id), sourceIds: [...sourceIds] } };
}

function embeddedSources(html: string, ids: Set<string>) {
  const stack: DefaultTreeAdapterTypes.ChildNode[] = [...parseFragment(html).childNodes];
  let count = 0;
  while (stack.length) {
    if (++count > 50_000) throw unsupported();
    const node = stack.pop()!;
    if (!('tagName' in node)) continue;
    const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
    if (['NodeAttributeView', 'NodeBlockQueryEmbed'].includes(attrs['data-type'] ?? '')) throw unsupported();
    for (const key of ['data-node-id', 'data-ref-id', 'data-id']) {
      if (attrs[key] && idPattern.test(attrs[key])) ids.add(attrs[key]);
    }
    const linkId = /^siyuan:\/\/blocks\/(\d{14}-[a-z0-9]{7})$/.exec(attrs.href ?? '')?.[1];
    if (linkId) ids.add(linkId);
    stack.push(...node.childNodes);
  }
}

/** 原文 DOM 保留动态块 ID；不用会隐式重新执行查询并重写 ID 的 exportPreviewHTML 绑定范围。 */
export async function exportDynamicDocument(raw: string, documentId: string, request: JsonRequest) {
  const document = JSON.parse(raw) as SourceNode;
  const dynamic = new Map<string, SourceNode>();
  const stack = [document];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.Type === 'NodeAttributeView' || node.Type === 'NodeBlockQueryEmbed') {
      if (!node.ID || !idPattern.test(node.ID) || dynamic.has(node.ID)) throw unsupported();
      dynamic.set(node.ID, node);
    }
    if (Array.isArray(node.Children)) stack.push(...node.Children);
  }
  if (!dynamic.size) return;
  if (dynamic.size > 100) throw unsupported();
  const data = object(await request('/api/block/getBlockDOM', { id: documentId }));
  if (data.id !== documentId || typeof data.dom !== 'string') throw unsupported();
  const html = data.dom;
  const root = parseFragment(html, { sourceCodeLocationInfo: true });
  const pending: DefaultTreeAdapterTypes.ChildNode[] = [...root.childNodes];
  const edits: { start: number; end: number; html: string }[] = [];
  const av: AvSnapshot[] = [];
  const scope: DynamicScope = [];
  const seen = new Set<string>();
  let count = 0;
  while (pending.length) {
    if (++count > 50_000) throw unsupported();
    const element = pending.pop()!;
    if (!('tagName' in element)) continue;
    const attrs = Object.fromEntries(element.attrs.map(({ name, value }) => [name, value]));
    if (!['NodeAttributeView', 'NodeBlockQueryEmbed'].includes(attrs['data-type'] ?? '')) {
      pending.push(...element.childNodes);
      continue;
    }
    const blockId = attrs['data-node-id'] ?? '';
    const node = dynamic.get(blockId);
    const location = element.sourceCodeLocation;
    if (!node || node.Type !== attrs['data-type'] || seen.has(blockId) || !location) throw unsupported();
    seen.add(blockId);
    let replacement: string;
    if (node.Type === 'NodeAttributeView') {
      if (attrs['data-av-id'] !== node.AttributeViewID) throw unsupported();
      const result = await attributeView(node, request);
      av.push(result.snapshot);
      scope.push(result.scope);
      replacement = renderAvSnapshot(result.snapshot);
    } else {
      const query = attrs['data-content'];
      const script = node.Children?.find((child) => child.Type === 'NodeBlockQueryEmbedScript') as SourceNode & { Data?: string } | undefined;
      if (!query || script?.Data !== query) throw unsupported();
      const result = object(await request('/api/search/searchEmbedBlock', { embedBlockID: blockId, stmt: query,
        excludeIDs: [], headingMode: 0, breadcrumb: false }));
      if (!Array.isArray(result.blocks) || result.blocks.length > 10_000) throw unsupported();
      const sourceIds = new Set<string>();
      const rowIds = new Set<string>();
      const parts: string[] = [];
      for (const item of result.blocks) {
        const block = object(object(item).block);
        if (typeof block.id !== 'string' || !idPattern.test(block.id) || rowIds.has(block.id) ||
            typeof block.content !== 'string' || typeof block.rootID !== 'string' || !idPattern.test(block.rootID)) throw unsupported();
        rowIds.add(block.id);
        sourceIds.add(block.id);
        sourceIds.add(block.rootID);
        embeddedSources(block.content, sourceIds);
        parts.push(`<blockquote>${block.content}</blockquote>`);
      }
      scope.push({ blockId, kind: 'query', sourceId: blockId, viewId: '', rowIds: [...rowIds], fieldIds: [], sourceIds: [...sourceIds] });
      replacement = `<div data-node-id="${escape(blockId)}">${parts.join('')}</div>`;
    }
    edits.push({ start: location.startOffset, end: location.endOffset, html: replacement });
  }
  if (seen.size !== dynamic.size) throw unsupported();
  let output = html;
  for (const edit of edits.sort((a, b) => b.start - a.start)) output = output.slice(0, edit.start) + edit.html + output.slice(edit.end);
  return { html: output, av, dynamicScope: dynamicScopeSchema.parse(scope) };
}
