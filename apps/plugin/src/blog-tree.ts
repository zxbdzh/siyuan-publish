import { type PublishTransport } from './publish-transport.js';
// 文档树扫描：一次取出整本笔记本的文档，按内部路径前缀还原子树并继承草稿标记。
import { pluginError } from './message-error.js';

const siyuanId = /^\d{14}-[a-z0-9]{7}$/;
const sameOrigin = { mode: 'same-origin', credentials: 'same-origin', redirect: 'error' } as const;
// 内核 SQL 默认只返回约 64 行并置 truncated；这里显式分页，避免大树被静默截断。
const pageSize = 500;
const maxDocuments = 5_000;
const attrBatch = 100;

export type BlogTreeRow = { id: string; path: string; hpath: string; title: string; ownDraft: boolean };

export type BlogTreeDocument = BlogTreeRow & {
  /** 自身或任一祖先为草稿，即整篇暂停发布。 */
  draft: boolean;
};

function internalPath(path: string): string | undefined {
  if (!path.startsWith('/') || !path.endsWith('.sy')) return undefined;
  const value = path.slice(0, -3);
  return value.slice(1).split('/').every((part) => siyuanId.test(part)) ? value : undefined;
}

function contains(parent: string, candidate: string): boolean {
  return parent === '/' || parent === candidate || candidate.startsWith(`${parent}/`);
}

/** 按段取祖先路径，由浅到深，便于先确定父级状态再判断子级继承。 */
function ancestors(path: string): string[] {
  const parts = path.slice(1).split('/');
  return parts.slice(0, -1).map((_, index) => `/${parts.slice(0, index + 1).join('/')}`);
}

/** 草稿标记只认值为 true；空值表示思源已删除该属性。 */
const isDraft = (attrs: Record<string, unknown> | undefined) =>
  String(attrs?.['custom-blog-draft'] ?? '').trim().toLowerCase() === 'true';

/**
 * 只保留根目录覆盖的文档；草稿状态沿路径前缀继承。
 * 输出保持输入顺序；站点导航另外使用思源文档树接口返回的同级次序。
 */
export function scanBlogTree(rows: readonly BlogTreeRow[], rootPath: string): BlogTreeDocument[] {
  const valid = rows.flatMap((row) => {
    const path = internalPath(row.path);
    return path && row.id === path.split('/').at(-1) ? [{ row, path }] : [];
  });
  // 先看整本笔记本的草稿标记，直接从子树发布也不能绕过根外祖先。
  const drafts = new Set(valid.filter(({ row }) => row.ownDraft).map(({ path }) => path));
  return valid.filter(({ path }) => contains(rootPath, path)).map(({ row, path }) => ({
    ...row, draft: row.ownDraft || ancestors(path).some((parent) => drafts.has(parent)),
  }));
}

/** 取各层同级次序，局部重发时也能与未重发的兄弟文档比较。 */
export async function fetchBlogSiblingOrder(notebookId: string, rows: readonly BlogTreeRow[], transport: PublishTransport = fetch) {
  const groups = new Map<string, Set<string>>();
  for (const row of rows) {
    const parent = row.path.slice(0, row.path.lastIndexOf('/')) || '/';
    if (!groups.has(parent)) groups.set(parent, new Set());
    groups.get(parent)!.add(row.path);
  }
  const order = new Map<string, number>();
  for (const [path, wanted] of groups) {
    // 不覆盖 sort，沿用思源对该目录生效的顺序；取完整列表，避免位置受界面显示上限影响。
    const response = await transport('/api/filetree/listDocsByPath', {
      ...sameOrigin, method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ notebook: notebookId, path: path === '/' ? path : `${path}.sy`, maxListCount: 0, showHidden: true }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw pluginError('errorSiyuanSiblingOrderReadFailed', '思源未能读取同级文档顺序。');
    const result = await response.json() as { code?: unknown; data?: { files?: unknown } } | null;
    if (result?.code !== 0 || !Array.isArray(result.data?.files)) throw pluginError('errorSiyuanSiblingOrderReadFailed', '思源未能读取同级文档顺序。');
    for (const [index, file] of (result.data.files as KernelRow[]).entries()) {
      if (typeof file?.id !== 'string' || typeof file.path !== 'string' ||
          !file.path.endsWith(`/${file.id}.sy`) || !wanted.delete(file.path)) continue;
      order.set(file.id, index);
    }
    if (wanted.size) throw pluginError('errorSiyuanDocumentTreeChanged', '读取顺序时文档树已变化，请重新发布。');
  }
  return order;
}

type KernelRow = { id?: unknown; path?: unknown; hpath?: unknown; content?: unknown } | null;

/** 批量读取文档属性；SQL 索引里的 ial 不保证包含刚写入的自定义属性。 */
export async function fetchDrafts(ids: readonly string[], transport: PublishTransport): Promise<Set<string>> {
  const drafts = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += attrBatch) {
    const response = await transport('/api/attr/batchGetBlockAttrs', {
      ...sameOrigin, method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: ids.slice(offset, offset + attrBatch) }), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw pluginError('errorSiyuanDraftReadFailed', '思源未能读取草稿状态。');
    const result = await response.json() as { code?: unknown; data?: unknown } | null;
    if (result?.code !== 0 || !result.data || typeof result.data !== 'object') throw pluginError('errorSiyuanDraftReadFailed', '思源未能读取草稿状态。');
    for (const [id, attrs] of Object.entries(result.data as Record<string, unknown>)) {
      if (isDraft(attrs as Record<string, unknown> | undefined)) drafts.add(id);
    }
  }
  return drafts;
}

/** 分页读取整本笔记本的文档行；遇到截断按已收到的行数继续，避免漏掉大子树。 */
export async function fetchBlogTree(notebookId: string, transport: PublishTransport = fetch, strict = false): Promise<BlogTreeRow[]> {
  if (!siyuanId.test(notebookId)) throw pluginError('errorSiyuanNotebookIdInvalid', '思源笔记本 ID 无效。');
  const rows: Omit<BlogTreeRow, 'ownDraft'>[] = [];
  const seen = new Set<string>();
  let offset = 0;
  for (;;) {
    const stmt = `SELECT id, path, hpath, content FROM blocks WHERE type = 'd' AND box = '${notebookId}'`
      + ` ORDER BY path LIMIT ${pageSize} OFFSET ${offset}`;
    const response = await transport('/api/query/sql', {
      ...sameOrigin, method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stmt }), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw pluginError('errorSiyuanDocumentTreeReadFailed', '思源未能读取文档树。');
    const result = await response.json() as { code?: unknown; data?: unknown; truncated?: unknown } | null;
    if (result?.code !== 0 || !Array.isArray(result.data)) throw pluginError('errorSiyuanDocumentTreeReadFailed', '思源未能读取文档树。');
    for (const entry of result.data as KernelRow[]) {
      const path = typeof entry?.path === 'string' ? entry.path : '';
      if (typeof entry?.id !== 'string' || !siyuanId.test(entry.id) || !internalPath(path) ||
          !path.endsWith('/' + entry.id + '.sy') || seen.has(entry.id)) {
        if (strict) throw pluginError('errorSiyuanDocumentTreeChanged', '文档清单不完整，请重新扫描。');
        continue;
      }
      seen.add(entry.id);
      rows.push({
        id: entry.id, path,
        hpath: typeof entry.hpath === 'string' ? entry.hpath : '',
        title: typeof entry.content === 'string' ? entry.content : '',
      });
    }
    // LIMIT 恰好取满时内核可不标 truncated。按原始行数翻页，不能把漏掉的后半本当成撤下清单。
    offset += result.data.length;
    if (offset > maxDocuments) {
      throw pluginError('errorSiyuanDocumentTreeTooLarge', '思源文档数量超过单次发布上限（5000 篇）。', { limit: maxDocuments });
    }
    if (!result.data.length || (result.truncated !== true && result.data.length < pageSize)) break;
  }
  if (strict && rows.some(row => row.path.slice(1, -3).split('/').some(id => !seen.has(id)))) {
    throw pluginError('errorSiyuanDocumentTreeChanged', '缺少祖先文档，无法核对草稿范围。');
  }
  const drafts = await fetchDrafts(rows.map((row) => row.id), transport);
  return rows.map((row) => ({ ...row, ownDraft: drafts.has(row.id) }));
}
