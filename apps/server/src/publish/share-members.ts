import type { AppDatabase } from '../db.js';

/** 在切换指针之前调用。以清洗后的可见内容为准，换序和其他成员改稿都不改变本篇时间。 */
export function markMemberChanges(db: AppDatabase, revisionId: string, previous: string | null) {
  db.prepare(`UPDATE share_revision_documents AS next SET (changed_at, content_seq) = (
    SELECT CASE WHEN old.title = next.title AND old.html = next.html THEN old.changed_at ELSE r.created_at END,
           CASE WHEN old.title = next.title AND old.html = next.html THEN COALESCE(old.content_seq, base.seq) ELSE r.seq END
    FROM revisions r LEFT JOIN revisions base ON base.id = ?
    LEFT JOIN share_revision_documents old ON old.revision_id = base.id AND old.document_id = next.document_id
    WHERE r.id = next.revision_id
  ) WHERE next.revision_id = ?`).run(previous, revisionId);
  // 旧单篇升级为目录时，原来没有成员行可继承。
  if (previous) db.prepare(`UPDATE share_revision_documents AS next SET (changed_at, content_seq) =
    (SELECT created_at, seq FROM revisions WHERE id = ?)
    WHERE next.revision_id = ? AND EXISTS (
      SELECT 1 FROM revisions r JOIN publications p ON p.id = r.publication_id
      WHERE r.id = ? AND p.document_id = next.document_id AND r.title = next.title AND r.html = next.html
      AND NOT EXISTS (SELECT 1 FROM share_revision_documents WHERE revision_id = r.id)
    )`).run(previous, revisionId, previous);
}
