import type { AppDatabase } from '../db.js';
import { isCoveredByBlogRoots } from './blog-coverage.js';

export type BlogRoot = { id: string; notebookId: string; path: string; navName: string };
export type BlogArticle = { alias: string; title: string };
type DirectoryEntry = {
  documentId: string; title: string; treePath: string | null; hpath: string; siblingOrder: number | null; hasBody: number;
};
export type BlogEntry = BlogArticle & DirectoryEntry & {
  publicationId: string; notebookId: string; indexable: number; publishedAt: number | null; updatedAt: number | null;
  summary: string;
};
export type BlogNode = { entry: BlogEntry; children: BlogNode[] };

export const liveBlogPost = `FROM posts po JOIN publications p ON p.id = po.publication_id AND p.kind = 'post'
  JOIN documents d ON d.id = p.document_id
  JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
  WHERE po.status = 'active' AND r.state = 'active'`;

const pathOf = (entry: DirectoryEntry) => entry.treePath ?? entry.hpath;
const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));

// 旧文章可能只有标题路径。分开匹配两种路径，避免把不同来源的分类和文章串在一起。
const directoryPathKey = (entry: DirectoryEntry, path: string) => `${entry.treePath ? 'id' : 'title'}:${path}`;

export function notebookCategories(entries: readonly DirectoryEntry[]) {
  const readableParents = new Set<string>();
  for (const entry of entries) {
    if (!entry.hasBody) continue;
    const path = pathOf(entry);
    const firstChild = path.indexOf('/', 1);
    if (firstChild !== -1) readableParents.add(directoryPathKey(entry, path.slice(0, firstChild)));
  }
  return entries.filter((entry) => readableParents.has(directoryPathKey(entry, pathOf(entry))))
    .sort((a, b) => (a.siblingOrder ?? Infinity) - (b.siblingOrder ?? Infinity) ||
      a.hpath.localeCompare(b.hpath, 'zh-CN') || a.documentId.localeCompare(b.documentId));
}

export function blogTree(entries: readonly BlogEntry[]): BlogNode[] {
  const roots: BlogNode[] = [];
  const nodes = new Map<string, BlogNode>();
  const key = (entry: BlogEntry, path: string) => `${entry.notebookId}:${entry.treePath ? 'id' : 'title'}:${path}`;
  for (const entry of entries) nodes.set(key(entry, pathOf(entry)), { entry, children: [] });
  for (const node of nodes.values()) {
    const { entry } = node;
    let parent = parentOf(pathOf(entry));
    // 祖先未公开时提升子文档，避免从路径泄漏祖先名称。
    while (parent && !nodes.has(key(entry, parent))) parent = parentOf(parent);
    const parentNode = parent ? nodes.get(key(entry, parent)) : undefined;
    (parentNode?.children ?? roots).push(node);
  }
  const sort = (items: BlogNode[]) => {
    items.sort(({ entry: a }, { entry: b }) => (a.siblingOrder ?? Infinity) - (b.siblingOrder ?? Infinity) ||
      a.hpath.localeCompare(b.hpath, 'zh-CN') || a.alias.localeCompare(b.alias));
    for (const item of items) sort(item.children);
    return items;
  };
  return sort(roots);
}

export function* walkBlogTree(nodes: readonly BlogNode[]): Generator<BlogNode> {
  for (const node of nodes) {
    yield node;
    yield* walkBlogTree(node.children);
  }
}

export function createBlogDiscovery(db: AppDatabase, publicTags: readonly string[]) {
  const listRoots = db.prepare(`SELECT id, notebook_id AS notebookId, path, nav_name AS navName
    FROM blog_roots WHERE enabled = 1 ORDER BY sort_order, created_at, id`);
  const entryColumns = `po.publication_id AS publicationId, d.id AS documentId, po.alias, r.title,
      COALESCE(po.notebook_id, d.notebook_id) AS notebookId, po.tree_path AS treePath,
      COALESCE(po.hpath, d.hpath) AS hpath, po.sibling_order AS siblingOrder, r.has_body AS hasBody,
      po.indexable, po.first_published_at AS publishedAt, po.updated_at AS updatedAt,
      COALESCE(NULLIF(TRIM(r.summary), ''), r.auto_summary, r.title) AS summary`;
  // 首页目录只需路径和标题，不查询摘要或为整本笔记本构建目录树。
  const listDirectory = db.prepare(`SELECT d.id AS documentId, r.title, po.tree_path AS treePath,
      COALESCE(po.hpath, d.hpath) AS hpath, po.sibling_order AS siblingOrder, r.has_body AS hasBody
    ${liveBlogPost} AND po.discoverable = 1 AND COALESCE(po.notebook_id, d.notebook_id) = ?`);
  const entryOrder = 'ORDER BY po.first_published_at DESC, po.alias ASC';
  const listEntries = db.prepare(`SELECT ${entryColumns} ${liveBlogPost} AND po.discoverable = 1 ${entryOrder}`);
  // 无正文节点仍参与目录树，但最近更新只取可打开的文章；先过滤再限量。
  const listRecent = db.prepare(`SELECT ${entryColumns} ${liveBlogPost} AND po.discoverable = 1 AND r.has_body = 1 ${entryOrder} LIMIT ?`);
  const entryByPublication = db.prepare(`SELECT ${entryColumns} ${liveBlogPost} AND po.discoverable = 1
    AND po.publication_id = ?`);
  const entryByDocument = db.prepare(`SELECT ${entryColumns} ${liveBlogPost} AND po.discoverable = 1
    AND d.id = ?`);
  const entryByAlias = db.prepare(`SELECT ${entryColumns} ${liveBlogPost} AND po.discoverable = 1
    AND po.alias = ?`);
  const listTags = db.prepare(`SELECT t.name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id
    WHERE pt.publication_id = ? ORDER BY t.name`);
  // 列表页一次取回全部标签；按文章逐篇查询在 1 万篇时是 1 万次 SQL，会明显拖慢标签和归档页。
  const listAllTags = db.prepare(`SELECT pt.publication_id AS publicationId, t.name FROM post_tags pt
    JOIN tags t ON t.id = pt.tag_id ORDER BY t.name`);
  const isPublicTag = (name: string) => publicTags.some((rule) =>
    rule.endsWith('/*') ? name.startsWith(rule.slice(0, -1)) : name === rule);
  const coveredBy = (entry: BlogEntry, root: BlogRoot) => isCoveredByBlogRoots({ notebookId: entry.notebookId,
    // 旧版只有标题路径，无法确认子树归属；整本笔记本和根文档自身仍可确认。
    path: entry.treePath ?? `/${entry.documentId}`,
  }, [{ ...root, enabled: true }]) || (!entry.treePath && root.notebookId === entry.notebookId &&
    root.path.endsWith(`/${entry.documentId}`));

  return {
    roots: () => listRoots.all() as BlogRoot[],
    entries: () => listEntries.all() as BlogEntry[],
    notebookCategories: (notebookId: string) => notebookCategories(listDirectory.all(notebookId) as DirectoryEntry[]),
    recent: (limit: number) => listRecent.all(limit) as BlogEntry[],
    entryByPublication: (id: string) => entryByPublication.get(id) as BlogEntry | undefined,
    entryByDocument: (id: string) => entryByDocument.get(id) as BlogEntry | undefined,
    entryByAlias: (alias: string) => entryByAlias.get(alias) as BlogEntry | undefined,
    coveredBy,
    tags: (entry: BlogEntry): string[] => publicTags.length
      ? (listTags.pluck().all(entry.publicationId) as string[]).filter(isPublicTag) : [],
    tagsOf: (publicationIds: readonly string[]): Map<string, string[]> => {
      const grouped = new Map<string, string[]>();
      if (!publicTags.length) return grouped;
      const wanted = new Set(publicationIds);
      for (const { publicationId, name } of listAllTags.iterate() as Iterable<{ publicationId: string; name: string }>) {
        if (!wanted.has(publicationId) || !isPublicTag(name)) continue;
        const names = grouped.get(publicationId);
        if (names) names.push(name); else grouped.set(publicationId, [name]);
      }
      return grouped;
    },
  };
}
