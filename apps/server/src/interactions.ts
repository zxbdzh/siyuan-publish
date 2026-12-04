import { load } from 'cheerio';
import type { AppDatabase } from './db.js';

// 预览只展示一小段，避免把整篇正文塞进页面。
const previewLength = 200;
// 思源块 ID 与文档 ID 同格式；宽松一点以便合成样本和旧数据也能收录。
const refIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const blockSelector = '[data-node-id]';
const refSelector = '[data-ref-id], [href^="siyuan://blocks/"]';

export type BlockRef = { nodeId: string; text: string };
export type RefTarget = { publicationId: string; alias: string; title: string; text: string };

/** 抽出正文里的块 ID 和块文本，反链查询用它把引用目标映射回文章。 */
export function collectBlocks(html: string): BlockRef[] {
  const $ = load(html, {}, false);
  const blocks: BlockRef[] = [];
  $(blockSelector).each((_, element) => {
    const node = $(element);
    const nodeId = (node.attr('data-node-id') ?? '').trim();
    if (!refIdPattern.test(nodeId)) return;
    const text = node.text().replace(/\s+/g, ' ').trim().slice(0, previewLength);
    blocks.push({ nodeId, text });
  });
  return blocks;
}

/** 收集正文引用到的目标块或文档 ID。 */
export function collectRefIds(html: string): string[] {
  const $ = load(html, {}, false);
  const ids = new Set<string>();
  $(refSelector).each((_, element) => {
    const node = $(element);
    const fromAttribute = (node.attr('data-ref-id') ?? '').trim();
    const fromHref = /^siyuan:\/\/blocks\/([^/?#]+)/.exec(node.attr('href') ?? '')?.[1] ?? '';
    for (const id of [fromAttribute, fromHref]) if (refIdPattern.test(id)) ids.add(id);
  });
  return [...ids];
}

/** 一段正文的块索引和引用目标整体重建，调用方负责事务。 */
export function saveInteractions(db: AppDatabase, publicationId: string, html: string): void {
  db.prepare('DELETE FROM post_blocks WHERE publication_id = ?').run(publicationId);
  db.prepare('DELETE FROM post_refs WHERE source_publication_id = ?').run(publicationId);
  const addBlock = db.prepare('INSERT OR IGNORE INTO post_blocks (publication_id, node_id, text) VALUES (?, ?, ?)');
  for (const { nodeId, text } of collectBlocks(html)) addBlock.run(publicationId, nodeId, text);
  const addRef = db.prepare('INSERT OR IGNORE INTO post_refs (source_publication_id, ref_id) VALUES (?, ?)');
  for (const refId of collectRefIds(html)) addRef.run(publicationId, refId);
}

export function removeInteractions(db: AppDatabase, publicationId: string): void {
  db.prepare('DELETE FROM post_blocks WHERE publication_id = ?').run(publicationId);
  db.prepare('DELETE FROM post_refs WHERE source_publication_id = ?').run(publicationId);
}

/** 谁引用了这篇文章的块或文档本身；可见性由调用方再过滤。 */
export function backlinkIds(db: AppDatabase, publicationId: string, limit = 10): string[] {
  return db.prepare(`SELECT DISTINCT pr.source_publication_id AS id FROM post_refs pr
    JOIN posts po ON po.publication_id = pr.source_publication_id AND po.status = 'active'
    JOIN publications p ON p.id = pr.source_publication_id AND p.kind = 'post'
    JOIN revisions r ON r.id = p.current_revision_id AND r.state = 'active'
    WHERE pr.source_publication_id != ? AND (
      pr.ref_id IN (SELECT node_id FROM post_blocks WHERE publication_id = ?)
      OR pr.ref_id = (SELECT document_id FROM publications WHERE id = ?))
    ORDER BY pr.source_publication_id LIMIT ?`).pluck().all(publicationId, publicationId, publicationId, limit) as string[];
}

/** 相关文章：共享标签越多越靠前；只共享一个标签的弱关联不展示。 */
export function relatedIds(db: AppDatabase, publicationId: string, limit = 5): Map<string, number> {
  const rows = db.prepare(`SELECT other.publication_id AS id, COUNT(*) AS shared
    FROM post_tags mine JOIN post_tags other ON other.tag_id = mine.tag_id
    WHERE mine.publication_id = ? AND other.publication_id != ?
    GROUP BY other.publication_id HAVING COUNT(*) >= 2 ORDER BY shared DESC, other.publication_id LIMIT ?`)
    .all(publicationId, publicationId, limit) as Array<{ id: string; shared: number }>;
  return new Map(rows.map((row) => [row.id, row.shared]));
}

/** 引用目标的所属文章和块文本；已撤下或未发布的文章不返回。 */
export function refTargets(db: AppDatabase, refIds: readonly string[]): Map<string, RefTarget> {
  const targets = new Map<string, RefTarget>();
  if (!refIds.length) return targets;
  const placeholders = refIds.map(() => '?').join(', ');
  const rows = db.prepare(`SELECT pb.node_id AS nodeId, pb.text, po.alias, r.title, pb.publication_id AS publicationId
    FROM post_blocks pb JOIN posts po ON po.publication_id = pb.publication_id AND po.status = 'active'
    JOIN publications p ON p.id = pb.publication_id AND p.kind = 'post'
    JOIN revisions r ON r.id = p.current_revision_id AND r.state = 'active'
    WHERE pb.node_id IN (${placeholders})`).all(...refIds) as Array<{ nodeId: string; publicationId: string;
      alias: string; title: string; text: string }>;
  for (const row of rows) {
    targets.set(row.nodeId, { publicationId: row.publicationId, alias: row.alias, title: row.title, text: row.text });
  }
  return targets;
}
