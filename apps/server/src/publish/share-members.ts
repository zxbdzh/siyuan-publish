import { load } from 'cheerio';
import type { AppDatabase } from '../db.js';

export function shareText(html: string) {
  const $ = load(html, {}, false);
  // 分开相邻段落，避免把上一段结尾和下一节标题拼成不存在的命中。
  $('p,div,h1,h2,h3,h4,h5,h6,pre,br,td,li').after(' ');
  return $.root().text().replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
}
/** 在切换指针之前调用。以清洗后的可见内容为准，换序和其他成员改稿都不改变本篇时间。 */
export function markMemberChanges(db: AppDatabase, revisionId: string, previous: string | null) {
  db.prepare(`UPDATE share_revision_documents AS next SET (changed_at, content_seq, added_seq, search_text) = (
    SELECT CASE WHEN old.title = next.title AND old.html = next.html THEN old.changed_at ELSE r.created_at END,
           CASE WHEN old.title = next.title AND old.html = next.html THEN COALESCE(old.content_seq, base.seq) ELSE r.seq END,
           CASE WHEN old.document_id IS NULL THEN r.seq ELSE COALESCE(old.added_seq, base.seq) END,
           CASE WHEN old.html = next.html THEN old.search_text END
    FROM revisions r LEFT JOIN revisions base ON base.id = ?
    LEFT JOIN share_revision_documents old ON old.revision_id = base.id AND old.document_id = next.document_id
    WHERE r.id = next.revision_id
  ) WHERE next.revision_id = ?`).run(previous, revisionId);
  // 旧单篇升级为目录时，原来没有成员行可继承。
  if (previous) db.prepare(`UPDATE share_revision_documents AS next SET (changed_at, content_seq, added_seq) =
    (SELECT created_at, seq, seq FROM revisions WHERE id = ?)
    WHERE next.revision_id = ? AND EXISTS (
      SELECT 1 FROM revisions r JOIN publications p ON p.id = r.publication_id
      WHERE r.id = ? AND p.document_id = next.document_id AND r.title = next.title AND r.html = next.html
      AND NOT EXISTS (SELECT 1 FROM share_revision_documents WHERE revision_id = r.id)
    )`).run(previous, revisionId, previous);
  // 仅解析新增及改过的正文。逐行处理，避免把整本笔记的 HTML 再复制到内存。
  const save = db.prepare('UPDATE share_revision_documents SET search_text = ? WHERE revision_id = ? AND document_id = ?');
  const missing = db.prepare('SELECT document_id FROM share_revision_documents WHERE revision_id = ? AND search_text IS NULL');
  const body = db.prepare('SELECT html FROM share_revision_documents WHERE revision_id = ? AND document_id = ?').pluck();
  for (const id of missing.pluck().all(revisionId) as string[]) {
    save.run(shareText(body.get(revisionId, id) as string), revisionId, id);
  }
}
