// 文档树扫描：一次取出整本笔记本的文档，按内部路径前缀还原子树并继承草稿标记。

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
 * 输出保持输入顺序（查询已按思源路径排序），后续前后篇关系依赖这个顺序。
 */
export function scanBlogTree(rows: readonly BlogTreeRow[], rootPath: string): BlogTreeDocument[] {
  const picked: BlogTreeRow[] = [];
  for (const row of rows) {
    const path = internalPath(row.path);
    if (!path || row.id !== path.split('/').at(-1) || !contains(rootPath, path)) continue;
    picked.push(row);
  }
  // 先按深度排序确定父级，再按原顺序输出；同路径重复行不会互相覆盖。
  const drafts = new Map<string, boolean>();
  for (const row of [...picked].sort((a, b) => a.path.split('/').length - b.path.split('/').length)) {
    const path = internalPath(row.path)!;
    drafts.set(path, row.ownDraft || ancestors(path).some((parent) => drafts.get(parent) === true));
  }
  return picked.map((row) => ({ ...row, draft: drafts.get(internalPath(row.path)!) === true }));
}

type KernelRow = { id?: unknown; path?: unknown; hpath?: unknown; content?: unknown } | null;

/** 批量读取文档属性；SQL 索引里的 ial 不保证包含刚写入的自定义属性。 */
async function fetchDrafts(ids: readonly string[], transport: typeof fetch): Promise<Set<string>> {
  const drafts = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += attrBatch) {
    const response = await transport('/api/attr/batchGetBlockAttrs', {
      ...sameOrigin, method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: ids.slice(offset, offset + attrBatch) }), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error('思源未能读取草稿状态。');
    const result = await response.json() as { code?: unknown; data?: unknown } | null;
    if (result?.code !== 0 || !result.data || typeof result.data !== 'object') throw new Error('思源未能读取草稿状态。');
    for (const [id, attrs] of Object.entries(result.data as Record<string, unknown>)) {
      if (isDraft(attrs as Record<string, unknown> | undefined)) drafts.add(id);
    }
  }
  return drafts;
}

/** 分页读取整本笔记本的文档行；遇到截断按已收到的行数继续，避免漏掉大子树。 */
export async function fetchBlogTree(notebookId: string, transport: typeof fetch = fetch): Promise<BlogTreeRow[]> {
  if (!siyuanId.test(notebookId)) throw new Error('思源笔记本 ID 无效。');
  const rows: Omit<BlogTreeRow, 'ownDraft'>[] = [];
  for (;;) {
    const stmt = `SELECT id, path, hpath, content FROM blocks WHERE type = 'd' AND box = '${notebookId}'`
      + ` ORDER BY path LIMIT ${pageSize} OFFSET ${rows.length}`;
    const response = await transport('/api/query/sql', {
      ...sameOrigin, method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stmt }), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error('思源未能读取文档树。');
    const result = await response.json() as { code?: unknown; data?: unknown; truncated?: unknown } | null;
    if (result?.code !== 0 || !Array.isArray(result.data)) throw new Error('思源未能读取文档树。');
    for (const entry of result.data as KernelRow[]) {
      const path = typeof entry?.path === 'string' ? entry.path : '';
      if (typeof entry?.id !== 'string' || !siyuanId.test(entry.id) || !internalPath(path)) continue;
      rows.push({
        id: entry.id, path,
        hpath: typeof entry.hpath === 'string' ? entry.hpath : '',
        title: typeof entry.content === 'string' ? entry.content : '',
      });
    }
    if (result.truncated !== true || !(result.data as unknown[]).length) break;
    if (rows.length > maxDocuments) throw new Error('思源文档数量超过单次发布上限（5000 篇）。');
  }
  const drafts = await fetchDrafts(rows.map((row) => row.id), transport);
  return rows.map((row) => ({ ...row, ownDraft: drafts.has(row.id) }));
}
