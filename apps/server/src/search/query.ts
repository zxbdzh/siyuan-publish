import type { AppDatabase } from '../db.js';

export type SearchHit = { publicationId: string; snippet: string };

const resultLimit = 50;
// 用短语查询包裹用户输入，避免引号、连字符被当成 FTS5 运算符。
const phrase = (value: string) => `"${value.replace(/"/g, '""')}"`;
// LIKE 的通配符要显式转义，配合 ESCAPE '\'。
const likePattern = (value: string) => `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/** 截取命中词附近的文字作为结果片段；没有命中时退回正文开头。 */
function snippetOf(text: string, query: string) {
  const at = text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (at < 0) return `${text.slice(0, 80)}${text.length > 80 ? '…' : ''}`;
  const start = Math.max(0, at - 24);
  const end = Math.min(text.length, at + query.length + 56);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/**
 * 只返回当前版本仍在的活跃文章；是否公开由调用方用博客可见性再过滤一次。
 * 3 字及以上走 trigram 索引，1—2 字用 LIKE 扫标题、摘要、正文和标签。
 */
export function searchPosts(db: AppDatabase, rawQuery: string, limit = resultLimit): SearchHit[] {
  const query = rawQuery.trim();
  if (!query) return [];
  const rows = ([...query].length >= 3
    ? db.prepare(`SELECT f.publication_id AS publicationId, COALESCE(r.plain_text, '') AS text
        FROM post_fts f
        JOIN posts po ON po.publication_id = f.publication_id
        JOIN publications p ON p.id = po.publication_id
        JOIN revisions r ON r.id = p.current_revision_id
        WHERE post_fts MATCH ? AND po.status = 'active' AND r.state = 'active'
        ORDER BY bm25(post_fts) LIMIT ?`).all(phrase(query), limit)
    : db.prepare(`SELECT po.publication_id AS publicationId, COALESCE(r.plain_text, '') AS text
        FROM posts po
        JOIN publications p ON p.id = po.publication_id
        JOIN revisions r ON r.id = p.current_revision_id
        WHERE po.status = 'active' AND r.state = 'active'
          AND (r.title LIKE ? ESCAPE '\\' OR COALESCE(r.summary, '') LIKE ? ESCAPE '\\'
            OR COALESCE(r.plain_text, '') LIKE ? ESCAPE '\\'
            OR EXISTS (SELECT 1 FROM post_tags pt JOIN tags t ON t.id = pt.tag_id
              WHERE pt.publication_id = po.publication_id AND t.name LIKE ? ESCAPE '\\'))
        ORDER BY po.first_published_at DESC LIMIT ?`).all(
      likePattern(query), likePattern(query), likePattern(query), likePattern(query), limit)) as Array<{
      publicationId: string; text: string }>;
  return rows.map((row) => ({ publicationId: row.publicationId, snippet: snippetOf(row.text, query) }));
}
