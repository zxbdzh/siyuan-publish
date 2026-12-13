import { createHmac } from 'node:crypto';
import type { AppDatabase } from '../db.js';
import { isCoveredByBlogRoots } from './blog-coverage.js';
import { discoverableBlogPost, readableBlogPost } from './blog-discovery.js';
import { historyPause, setHistoryPause } from './document-protection.js';

type Root = { id: string; notebookId: string; path: string; name: string; order: number; enabled: boolean };
type Entry = { documentId: string; revisionId: string; notebookId: string; path: string; hpath: string;
  order: number | null; cover: string | null };
type Post = { documentId: string; revisionId: string; location?: Entry };

function roots(db: AppDatabase): Root[] {
  return db.prepare(`SELECT id, notebook_id AS notebookId, path, nav_name AS name, sort_order AS "order", enabled
    FROM blog_roots WHERE enabled = 1 ORDER BY sort_order, created_at, id`).all() as Root[];
}

/** 只在完整手动发布的收尾事务中记录当时的博客，不能按后来的导航反推旧结构。 */
export function snapshotBlog(db: AppDatabase, jobId: string, retention: number) {
  const navigation = roots(db);
  if (!navigation.length) return;
  const entries = db.prepare(`SELECT p.document_id AS documentId, r.id AS revisionId, po.notebook_id AS notebookId,
    po.tree_path AS path, po.hpath, po.sibling_order AS "order", r.title_image AS cover
    ${discoverableBlogPost} ORDER BY p.id`).all() as Entry[];
  if (!entries.length || entries.some(entry => !entry.path || !entry.notebookId || !entry.hpath)) return;
  db.prepare('INSERT INTO blog_history (job_id, roots_json, entries_json) VALUES (?, ?, ?)')
    .run(jobId, JSON.stringify(navigation), JSON.stringify(entries));
  db.prepare('DELETE FROM blog_history WHERE rowid NOT IN (SELECT rowid FROM blog_history ORDER BY rowid DESC LIMIT ?)')
    .run(retention);
}

export function historyConfirmation(db: AppDatabase, input: unknown) {
  const key = db.prepare('SELECT secret FROM review_key WHERE id = 1').pluck().get() as Buffer;
  return createHmac('sha256', key).update(JSON.stringify(input)).digest('hex');
}

export function blogBatches(db: AppDatabase, limit: number) {
  const rows = db.prepare(`SELECT j.id AS jobId, j.updated_at AS createdAt, json_array_length(j.result_json, '$.posts') AS count,
    h.job_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(h.entries_json) entry
      LEFT JOIN revisions r ON r.id = json_extract(entry.value, '$.revisionId') WHERE r.id IS NULL) AS complete
    FROM publish_jobs j LEFT JOIN blog_history h ON h.job_id = j.id
    WHERE j.state = 'done' AND json_array_length(j.result_json, '$.posts') > 0
    ORDER BY j.updated_at DESC, j.rowid DESC LIMIT ?`).all(limit) as { complete: number }[];
  return { batches: rows.map(row => ({ ...row, complete: !!row.complete })), pause: historyPause(db, 'blog') };
}

export function blogRestorePlan(db: AppDatabase, jobId: string, mode: 'blog' | 'batch') {
  const job = db.prepare(`SELECT result_json AS result, roots_json AS roots, entries_json AS entries
    FROM publish_jobs LEFT JOIN blog_history ON job_id = id WHERE id = ? AND state = 'done'`).get(jobId) as
    { result: string | null; roots: string | null; entries: string | null } | undefined;
  if (!job?.result || (mode === 'blog' && (!job.roots || !job.entries))) return;
  const currentRoots = roots(db);
  const oldRoots: Root[] = mode === 'blog' ? JSON.parse(job.roots!) : [];
  // 新增的根、已停用的根和根的启用状态不参与恢复。路径与笔记本身份也不允许调换。
  const navigation = oldRoots.map(root => {
    const current = currentRoots.find(row => row.id === root.id && row.path === root.path && row.notebookId === root.notebookId);
    return { ...root, previousName: current?.name, previousOrder: current?.order, active: !!current };
  });
  const posts: Post[] = mode === 'blog' ? (JSON.parse(job.entries!) as Entry[]).map(location =>
    ({ documentId: location.documentId, revisionId: location.revisionId, location })) : JSON.parse(job.result).posts ?? [];
  if (!posts.some(post => post.revisionId)) return;
  const lookup = db.prepare(`SELECT p.id AS publicationId, po.alias, po.status, po.discoverable, po.indexable,
      r.id AS currentId, r.title AS currentTitle, r.has_body AS hasBody, r.title_image AS currentCover,
      old.title, old.has_body AS targetBody, po.tree_path AS previousPath, po.notebook_id AS previousNotebook,
      po.hpath AS previousHpath, po.sibling_order AS previousOrder, ${readableBlogPost} AS readable
    FROM revisions old JOIN publications p ON p.id = old.publication_id AND p.kind = 'post'
    JOIN documents d ON d.id = p.document_id JOIN posts po ON po.publication_id = p.id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    WHERE old.id = ? AND d.id = ? AND (r.state = 'active' OR po.status <> 'active')`);
  const items = posts.map(({ revisionId, documentId, location }) => {
    const current = revisionId && lookup.get(revisionId, documentId) as {
      publicationId: string; alias: string; status: string; discoverable: number; currentId: string; title: string;
      currentCover: string | null; previousPath: string; previousNotebook: string; previousHpath: string;
      previousOrder: number | null; readable: number; targetBody: number; hasBody: number;
    } | undefined;
    const base = { documentId, revisionId, ...location };
    if (!current) return { ...base, action: 'missing' as const };
    // 不能借恢复把撤下文章、空目录、已停根或当前不在公开导航内的文章变成公开文章。
    const inactive = current.status !== 'active' || !current.readable || (!current.hasBody && !!current.targetBody) ||
      (location && (!current.discoverable || !isCoveredByBlogRoots(location, currentRoots) || !current.previousPath ||
        !isCoveredByBlogRoots({ notebookId: current.previousNotebook, path: current.previousPath }, currentRoots)));
    const moved = location && (location.path !== current.previousPath || location.order !== current.previousOrder ||
      location.hpath !== current.previousHpath || location.notebookId !== current.previousNotebook);
    const action: 'inactive' | 'restore' | 'move' | 'current' = inactive ? 'inactive' : current.currentId !== revisionId || (location && location.cover !== current.currentCover)
      ? 'restore' : moved ? 'move' : 'current';
    return { ...base, ...current, action };
  });
  if (mode === 'blog' && items.some(item => item.action === 'missing')) return;
  const pause = historyPause(db, 'blog');
  const plan = { jobId, mode, items, navigation, pause };
  return { ...plan, confirmation: historyConfirmation(db, [plan, currentRoots]) };
}

/** 只更新仍有效的导航名称和顺序。调用者在同一事务中重新核对计划并切换正文。 */
export function restoreNavigation(db: AppDatabase, plan: NonNullable<ReturnType<typeof blogRestorePlan>>) {
  const move = db.prepare(`UPDATE posts SET notebook_id = ?, tree_path = ?, hpath = ?, sibling_order = ?
    WHERE publication_id = ? AND status = 'active'`);
  for (const item of plan.items) {
    if ('publicationId' in item && (item.action === 'restore' || item.action === 'move')) {
      move.run(item.notebookId, item.path, item.hpath, item.order, item.publicationId);
    }
  }
  const update = db.prepare('UPDATE blog_roots SET nav_name = ?, sort_order = ?, updated_at = ? WHERE id = ? AND enabled = 1');
  for (const root of plan.navigation) if (root.active) update.run(root.name, root.order, Date.now(), root.id);
  return setHistoryPause(db, 'blog', true);
}
