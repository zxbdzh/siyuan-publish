import type { AppDatabase } from '../db.js';
import { liveBlogPost, readableBlogPost } from './blog-discovery.js';

type Destination = {
  publicationId: string; kind: 'share' | 'post'; title: string; remark: string; documentId: string;
  notebookId: string; visibility: 'public' | 'link' | 'password'; enabled: number; readable: number;
  revisionId: string | null; seq: number | null; burn: number; alias: string | null;
};

// 作者可以管理已失效入口的旧讨论，但只有仍在当前版本中的篇目能收到回复和通知。
export function commentPages(db: AppDatabase) {
  const livePost = db.prepare(`SELECT 1 ${liveBlogPost} AND p.id = ? AND r.has_body = 1 AND ${readableBlogPost}`);
  const info = db.prepare(`SELECT p.id AS publicationId, p.kind, p.document_id AS documentId, r.id AS revisionId,
    d.notebook_id AS notebookId, COALESCE(r.title,d.title) AS title, COALESCE(w.remark,'') AS remark,
    r.seq, po.alias, COALESCE(s.visibility,'public') AS visibility, p.comments_enabled AS enabled,
    COALESCE(s.burn_after_read,0) AS burn,
    r.state = 'active' AND s.burn_after_read = 0 AND s.revoked_at IS NULL
      AND (s.expires_at IS NULL OR s.expires_at > ?) AS readable
    FROM publications p JOIN documents d ON d.id = p.document_id
    LEFT JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    LEFT JOIN posts po ON po.publication_id = p.id LEFT JOIN shares s ON s.publication_id = p.id
    LEFT JOIN share_workflows w ON w.publication_id = p.id WHERE p.id = ?`);
  const member = db.prepare(`SELECT title,content_seq AS seq FROM share_revision_documents
    WHERE revision_id = ? AND document_id = ?`);

  function page(id: string, documentId?: string | null) {
    const row = info.get(Date.now(),id) as Destination | undefined;
    if (!row) return;
    const doc = documentId === undefined ? row.documentId : documentId;
    const child = row.kind === 'share' && doc && row.revisionId
      ? member.get(row.revisionId,doc) as { title: string; seq: number | null } | undefined : undefined;
    const included = doc === row.documentId || (row.kind === 'share' && (doc === null || !!child));
    return { publicationId:id, kind:row.kind, visibility:row.visibility, remark:row.remark,
      enabled:!!row.enabled, burn:!!row.burn, alias:row.alias, notebookId:row.notebookId, documentId:doc,
      title: child?.title ?? (doc === row.documentId ? row.title : doc ?? '资料集留言'),
      destination:row.title, currentSeq:included ? child?.seq ?? row.seq : null,
      readable:included && (row.kind === 'share' ? !!row.readable : !!livePost.get(id)) };
  }

  const find = db.prepare(`SELECT p.id FROM publications p
    JOIN revisions r ON r.id = p.current_revision_id AND r.state = 'active'
    LEFT JOIN shares s ON s.publication_id = p.id LEFT JOIN share_workflows w ON w.publication_id = p.id
    WHERE (s.publication_id IS NULL OR (s.burn_after_read = 0 AND s.revoked_at IS NULL
      AND (s.expires_at IS NULL OR s.expires_at > ?)))
    AND (? = '' OR p.kind = ?) AND (instr(lower(r.title),lower(?)) OR instr(lower(w.remark),lower(?)))
    ORDER BY p.updated_at DESC, p.id LIMIT 21 OFFSET ?`).pluck();
  function list(query: string, kind: string, offset: number) {
    const ids = find.all(Date.now(),kind,kind,query,query,offset) as string[];
    return { hasMore:ids.length > 20, publications:ids.slice(0,20).map(id => {
      const { title, visibility, remark, enabled, readable, kind } = page(id)!;
      return { publicationId:id, title, visibility, remark, enabled, readable, kind };
    }) };
  }
  return { page, list };
}
