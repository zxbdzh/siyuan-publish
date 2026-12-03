// 文档树扫描：一次取出整本笔记本的文档及 IAL，按内部路径前缀还原子树并继承草稿标记。

const siyuanId = /^\d{14}-[a-z0-9]{7}$/;
const sameOrigin = { mode: 'same-origin', credentials: 'same-origin', redirect: 'error' } as const;
// 内核 SQL 默认只返回约 64 行并置 truncated；这里显式分页，避免大树被静默截断。
const pageSize = 500;
const maxDocuments = 5_000;

export type BlogTreeRow = { id: string; path: string; hpath: string; title: string; ial: string };

export type BlogTreeDocument = {
  id: string;
  /** 内部路径，不含 .sy，如 /父ID/子ID */
  path: string;
  hpath: string;
  title: string;
  /** 文档自身是否标了草稿；恢复父级后仍按它判断。 */
  ownDraft: boolean;
  /** 自身或任一祖先为草稿，即整篇暂停发布。 */
  draft: boolean;
};

/** 思源把属性写成 IAL 字符串；空值表示属性已被删除，不能当成草稿。 */
export function parseDraftAttribute(ial: string | undefined): boolean {
  if (!ial) return false;
  const match = /(?:^|\s)custom-blog-draft="([^"]*)"/.exec(ial);
  return match?.[1]?.trim().toLowerCase() === 'true';
}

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

/**
 * 只保留根目录覆盖的文档；草稿状态沿路径前缀继承。
 * 输出保持输入顺序（查询已按思源路径排序），后续前后篇关系依赖这个顺序。
 */
export function scanBlogTree(rows: readonly BlogTreeRow[], rootPath: string): BlogTreeDocument[] {
  const picked: Omit<BlogTreeDocument, 'draft'>[] = [];
  for (const row of rows) {
    const path = internalPath(row.path);
    if (!path || row.id !== path.split('/').at(-1) || !contains(rootPath, path)) continue;
    const title = row.hpath.split('/').filter(Boolean).at(-1)?.trim() || row.title.trim() || '无标题';
    picked.push({ id: row.id, path, hpath: row.hpath, title, ownDraft: parseDraftAttribute(row.ial) });
  }
  // 同一路径只保留一次，避免内核返回重复行时生成两篇同 ID 的文章。
  const drafts = new Map<string, boolean>();
  const ordered = [...picked].sort((a, b) => a.path.split('/').length - b.path.split('/').length);
  for (const doc of ordered) {
    drafts.set(doc.path, doc.ownDraft || ancestors(doc.path).some((parent) => drafts.get(parent) === true));
  }
  return picked.map((doc) => ({ ...doc, draft: drafts.get(doc.path) === true }));
}

type KernelRow = { id?: unknown; path?: unknown; hpath?: unknown; content?: unknown; ial?: unknown } | null;

/** 分页读取整本笔记本的文档行；遇到截断按已收到的行数继续，避免漏掉大子树。 */
export async function fetchBlogTree(notebookId: string, transport: typeof fetch = fetch): Promise<BlogTreeRow[]> {
  if (!siyuanId.test(notebookId)) throw new Error('思源笔记本 ID 无效。');
  const rows: BlogTreeRow[] = [];
  for (;;) {
    const stmt = `SELECT id, path, hpath, content, ial FROM blocks WHERE type = 'd' AND box = '${notebookId}'`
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
        ial: typeof entry.ial === 'string' ? entry.ial : '',
      });
    }
    if (result.truncated !== true || !(result.data as unknown[]).length) return rows;
    if (rows.length > maxDocuments) throw new Error('思源文档数量超过单次发布上限（5000 篇）。');
  }
}
