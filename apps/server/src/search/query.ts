import type { AppDatabase } from '../db.js';
import { coveredBlogPost } from '../publish/blog-discovery.js';

export const resultLimit = 20;
const phrase = (value: string) => `"${value.replace(/"/g, '""')}"`;
const likePattern = (value: string) => `%${value.replace(/[\\%_]/g, char => '\\' + char)}%`;

/** 截取命中词附近的文字作为结果片段；没有命中时退回正文开头。 */
export function snippetOf(text: string, query: string) {
  const at = text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (at < 0) return `${text.slice(0, 80)}${text.length > 80 ? '…' : ''}`;
  const start = Math.max(0, at - 24);
  const end = Math.min(text.length, at + query.length + 56);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/** 逐页按索引行号倒序取候选。不能先截断再判断根目录和公开标签，也不对高频词的全部命中计算相关度。 */
export function searchPosts(db: AppDatabase, query: string, publicTags: readonly string[], before: number) {
  if (!query || query.includes('\0')) return { hits: [] };
  const long = [...query].length >= 3;
  const pattern = likePattern(query);
  const match = long ? 'post_fts MATCH @phrase AND' : '';
  // 旧索引含全部标签，命中时按本次允许的标签再核实。正文和标题均使用字面匹配。
  const rows = db.prepare(`SELECT f.rowid AS cursor, p.id AS publicationId, f.body AS text
    FROM post_fts f CROSS JOIN posts po ON po.publication_id = f.publication_id
    JOIN publications p ON p.id = po.publication_id AND p.kind = 'post'
    JOIN documents d ON d.id = p.document_id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    WHERE ${match} f.rowid < @before
      AND (f.title LIKE @pattern ESCAPE '\\' OR f.body LIKE @pattern ESCAPE '\\'
        OR ${long ? '' : "r.summary LIKE @pattern ESCAPE '\\' OR"} (f.tags LIKE @pattern ESCAPE '\\' AND EXISTS (
          SELECT 1 FROM post_tags pt JOIN tags t ON t.id = pt.tag_id, json_each(@rules) rule
          WHERE pt.publication_id = p.id AND t.name LIKE @pattern ESCAPE '\\'
          AND (t.name = rule.value OR (substr(rule.value,-2) = '/*' AND instr(t.name,substr(rule.value,1,length(rule.value)-1)) = 1)))))
      AND po.status = 'active' AND po.discoverable = 1 AND r.state = 'active' AND r.has_body = 1 AND ${coveredBlogPost}
    ORDER BY f.rowid DESC LIMIT ?`).all({ pattern, before, rules: JSON.stringify(publicTags),
      ...(long ? { phrase: phrase(query) } : {}) }, resultLimit + 1) as { cursor: number; publicationId: string; text: string | null }[];
  const hits = rows.slice(0, resultLimit).map(row => ({
    publicationId: row.publicationId, snippet: snippetOf(row.text ?? '', query),
  }));
  return { hits, next: rows.length > resultLimit ? rows[resultLimit - 1]!.cursor : undefined };
}
