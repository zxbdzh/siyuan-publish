import type { AppDatabase } from '../db.js';
import { isCoveredByBlogRoots } from './blog-coverage.js';

export type BlogRoot = { id: string; notebookId: string; path: string; navName: string };
export type BlogArticle = { alias: string; title: string };
type DirectoryEntry = {
  documentId: string; title: string; treePath: string | null; hpath: string; siblingOrder: number | null; hasBody: number;
};
export type BlogEntry = BlogArticle & DirectoryEntry & {
  publicationId: string; notebookId: string; indexable: number; publishedAt: number | null; updatedAt: number | null;
  summary: string; revisedAt?: number | null;
};
export type BlogNode = { entry: BlogEntry; children: BlogNode[] };

export const liveBlogPost = `FROM posts po JOIN publications p ON p.id = po.publication_id AND p.kind = 'post'
  JOIN documents d ON d.id = p.document_id
  JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
  WHERE po.status = 'active' AND r.state = 'active'`;

// 所有发现入口都在截断前按启用根过滤。旧文章没有内部路径时只能确认整本或根自身。
const coveredByRoot = (enabled: 0 | 1) => `EXISTS (SELECT 1 FROM blog_roots b WHERE b.enabled = ${enabled}
  AND b.notebook_id = COALESCE(po.notebook_id, d.notebook_id)
  AND (b.path = '/' OR b.path = po.tree_path OR instr(po.tree_path, b.path || '/') = 1
    OR (po.tree_path IS NULL AND substr(b.path, -length(d.id) - 1) = '/' || d.id)))`;
export const coveredBlogPost = coveredByRoot(1);
// 旧站允许不配置导航就直达。仅当文章原属的根全部停用时才关闭原地址和附件。
export const readableBlogPost = `(${coveredBlogPost} OR NOT ${coveredByRoot(0)})`;
export const discoverableBlogPost = `${liveBlogPost} AND po.discoverable = 1 AND ${coveredBlogPost}`;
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

export function publicTagFilter(rules: readonly string[]) {
  return (name: string) => rules.some(rule => rule.endsWith('/*') ? name.startsWith(rule.slice(0, -1)) : name === rule);
}
export function createBlogDiscovery(db: AppDatabase, publicTags: readonly string[]) {
  const listRoots = db.prepare(`SELECT id, notebook_id AS notebookId, path, nav_name AS navName
    FROM blog_roots WHERE enabled = 1 ORDER BY sort_order, created_at, id`);
  const entryColumns = `po.publication_id AS publicationId, d.id AS documentId, po.alias, r.title,
      COALESCE(po.notebook_id, d.notebook_id) AS notebookId, po.tree_path AS treePath,
      COALESCE(po.hpath, d.hpath) AS hpath, po.sibling_order AS siblingOrder, r.has_body AS hasBody,
      po.indexable, po.first_published_at AS publishedAt, po.updated_at AS updatedAt, po.revised_at AS revisedAt,
      COALESCE(NULLIF(TRIM(r.summary), ''), r.auto_summary, r.title) AS summary`;
  const version = db.prepare('SELECT version FROM blog_navigation_version').pluck();
  // 只保留目录必需字段，不把所有摘要和正文常驻内存。版本号同时覆盖恢复、撤下与别名变化。
  const listDirectory = db.prepare(`SELECT d.id AS documentId, r.title, po.tree_path AS treePath,
      COALESCE(po.hpath, d.hpath) AS hpath, po.sibling_order AS siblingOrder, r.has_body AS hasBody,
      po.alias, po.publication_id AS publicationId, COALESCE(po.notebook_id,d.notebook_id) AS notebookId
    ${liveBlogPost} AND po.discoverable = 1 AND COALESCE(po.notebook_id, d.notebook_id) = ?`);
  const entryOrder = 'ORDER BY po.first_published_at DESC, po.alias ASC';
  const listEntries = db.prepare(`SELECT ${entryColumns} ${discoverableBlogPost} ${entryOrder}`);
  const listRecent = db.prepare(`SELECT ${entryColumns} ${discoverableBlogPost} AND r.has_body = 1 ${entryOrder} LIMIT ?`);
  const listFeed = db.prepare(`SELECT ${entryColumns} ${discoverableBlogPost} AND r.has_body = 1 AND po.indexable = 1 ${entryOrder} LIMIT ?`);
  const listRevised = db.prepare(`SELECT ${entryColumns} ${discoverableBlogPost} AND r.has_body = 1 AND po.revised_at IS NOT NULL
    ORDER BY po.revised_at DESC, po.alias LIMIT ?`);
  const entryByPublication = db.prepare(`SELECT ${entryColumns} ${discoverableBlogPost} AND po.publication_id = ?`);
  const entryByDocument = db.prepare(`SELECT ${entryColumns} ${discoverableBlogPost} AND d.id = ?`);
  const entryByAlias = db.prepare(`SELECT ${entryColumns} ${discoverableBlogPost}
    AND po.alias = ?`);
  const listTags = db.prepare(`SELECT t.name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id
    WHERE pt.publication_id = ? ORDER BY t.name`);
  const listPageTags = db.prepare(`SELECT pt.publication_id AS publicationId, t.name FROM post_tags pt
    JOIN tags t ON t.id = pt.tag_id WHERE pt.publication_id IN (SELECT value FROM json_each(?)) ORDER BY t.name`);
  const isPublicTag = publicTagFilter(publicTags);
  const coveredBy = (entry: BlogEntry, root: BlogRoot) => isCoveredByBlogRoots({ notebookId: entry.notebookId,
    // 旧版只有标题路径，无法确认子树归属；整本笔记本和根文档自身仍可确认。
    path: entry.treePath ?? `/${entry.documentId}`,
  }, [{ ...root, enabled: true }]) || (!entry.treePath && root.notebookId === entry.notebookId &&
    root.path.endsWith(`/${entry.documentId}`));

  type Navigation = { node: BlogNode; previous?: BlogArticle | undefined; next?: BlogArticle | undefined };
  const directories = new Map<string, { categories: DirectoryEntry[]; links: Map<string, Navigation> }>();
  let sequence: unknown;
  function directory(root: BlogRoot) {
    const current = version.get();
    if (current !== sequence) { directories.clear(); sequence = current; }
    const key = root.notebookId + ':' + root.path;
    const cached = directories.get(key);
    if (cached) return cached;
    const rows = (listDirectory.all(root.notebookId) as BlogEntry[]).filter(row => coveredBy(row, root));
    const articles = [...walkBlogTree(blogTree(rows))].filter(node => node.entry.hasBody);
    const links = new Map<string, Navigation>();
    for (const [i, node] of articles.entries()) links.set(node.entry.publicationId, {
      node, previous: articles[i - 1]?.entry, next: articles[i + 1]?.entry,
    });
    const result = { categories: root.path === '/' ? notebookCategories(rows) : [], links };
    directories.set(key, result);
    return result;
  }
  return {
    roots: () => listRoots.all() as BlogRoot[],
    entries: () => listEntries.all() as BlogEntry[],
    directory,
    revised: (limit: number) => listRevised.all(limit) as BlogEntry[],
    recent: (limit: number) => listRecent.all(limit) as BlogEntry[],
    feed: (limit: number) => listFeed.all(limit) as BlogEntry[],
    entryByPublication: (id: string) => entryByPublication.get(id) as BlogEntry | undefined,
    entryByDocument: (id: string) => entryByDocument.get(id) as BlogEntry | undefined,
    entryByAlias: (alias: string) => entryByAlias.get(alias) as BlogEntry | undefined,
    coveredBy,
    tags: (entry: BlogEntry): string[] => publicTags.length
      ? (listTags.pluck().all(entry.publicationId) as string[]).filter(isPublicTag) : [],
    tagsOf: (publicationIds: readonly string[]): Map<string, string[]> => {
      const grouped = new Map<string, string[]>();
      if (!publicTags.length || !publicationIds.length) return grouped;
      const page = listPageTags.iterate(JSON.stringify(publicationIds)) as Iterable<{ publicationId: string; name: string }>;
      for (const { publicationId, name } of page) {
        if (!isPublicTag(name)) continue;
        const names = grouped.get(publicationId);
        if (names) names.push(name); else grouped.set(publicationId, [name]);
      }
      return grouped;
    },
  };
}
