import type { AppDatabase } from '../db.js';
import { shareLink } from '../share-links.js';
import { readShareMembers } from './auto-share.js';
import { readableBlogPost } from './blog-discovery.js';
import { historyConfirmation } from './blog-history.js';
import { historyPause } from './document-protection.js';
import { checkManualShareExclusions } from './share-workflows.js';

type Access = {
  kind: 'post' | 'share'; publicationId: string; documentId: string; title: string; seq: number;
  currentId: string; currentTitle: string; currentSeq: number; count: number | null; currentCount: number | null;
  remark: string | null; visibility: string; passwordHash: string | null; shortId: string; alias: string; expiresAt: number | null;
  burnedAt: number | null; burn: number; revokedAt: number | null; active: number; allowed: number;
  hasBody: number; currentBody: number; paused: number;
};

function collectionDiff(db: AppDatabase, access: Access, revisionId: string) {
  const read = (id: string, title: string, count: number | null) => readShareMembers(db, id, access.documentId, title, count);
  const before = read(access.currentId, access.currentTitle, access.currentCount);
  const after = read(revisionId, access.title, access.count);
  if (!before.membersComplete || !after.membersComplete ||
      !checkManualShareExclusions(db, access.currentId, after.members.map(m => ({ documentId: m.documentId, treePath: m.treePath ?? undefined })))) return;
  // 正文在数据库里逐篇比对，管理页只拿位置、标题、变化类型和需复核的讨论数。
  const unchanged = new Set(db.prepare(`SELECT a.document_id FROM share_revision_documents a
    JOIN share_revision_documents b ON b.document_id = a.document_id
    WHERE a.revision_id = ? AND b.revision_id = ? AND a.title = b.title AND a.html = b.html`)
    .pluck().all(revisionId, access.currentId));
  if (db.prepare('SELECT 1 FROM revisions a, revisions b WHERE a.id = ? AND b.id = ? AND a.title = b.title AND a.html = b.html')
    .get(revisionId, access.currentId)) unchanged.add(access.documentId);
  const discussions = new Map((db.prepare(`SELECT document_id AS id, count(*) AS count FROM comments
    WHERE publication_id = ? AND parent_id IS NULL AND status <> 'deleted' GROUP BY document_id`)
    .all(access.publicationId) as { id: string; count: number }[]).map(row => [row.id, row.count]));
  const previous = new Map(before.members.map(m => [m.documentId, m]));
  const members = after.members.map(({ documentId, title, position }) => {
    const old = previous.get(documentId);
    previous.delete(documentId);
    const action = !old ? 'added' : !unchanged.has(documentId) ? 'changed' : old.position !== position ? 'moved' : 'current';
    return { documentId, title, position, previousPosition: old?.position, previousTitle: old?.title,
      action, discussions: discussions.get(documentId) ?? 0 };
  });
  for (const { documentId, title, position } of previous.values()) {
    members.push({ documentId, title, position, previousPosition: position, previousTitle: title,
      action: 'removed', discussions: discussions.get(documentId) ?? 0 });
  }
  return { collection: before.hasDirectory || after.hasDirectory, members };
}

export function revisionPlan(db: AppDatabase, id: string, shareUrl: string | undefined) {
  const access = db.prepare(`SELECT p.id AS publicationId, p.kind, p.document_id AS documentId,
    old.title, old.seq, old.has_body AS hasBody, old.share_directory_count AS count, old.title_image AS cover,
    r.title AS currentTitle, r.id AS currentId, r.seq AS currentSeq, r.has_body AS currentBody,
    r.share_directory_count AS currentCount, r.title_image AS currentCover,
    s.visibility, s.password_hash AS passwordHash, s.short_id AS shortId, s.expires_at AS expiresAt,
    s.burned_at AS burnedAt, s.burn_after_read AS burn, s.revoked_at AS revokedAt, w.version AS policy, w.remark,
    po.alias, po.auto_update_paused AS paused, po.indexable, po.discoverable, ${readableBlogPost} AS allowed,
    (r.state = 'active' AND (po.status = 'active' OR s.publication_id IS NOT NULL)) AS active
    FROM revisions old JOIN publications p ON p.id = old.publication_id JOIN documents d ON d.id = p.document_id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    LEFT JOIN shares s ON s.publication_id = p.id LEFT JOIN share_workflows w ON w.publication_id = p.id
    LEFT JOIN posts po ON po.publication_id = p.id WHERE old.id = ?`).get(id) as Access | undefined;
  if (!access) return 'missing';
  if (access.burnedAt !== null) return 'burned';
  if (id === access.currentId) return 'current';
  const share = access.kind === 'share';
  const diff = share ? collectionDiff(db, access, id) : { collection: false, members: [] };
  if (!diff || (!share && access.active && access.allowed && !access.currentBody && access.hasBody)) return 'blocked';
  const list = db.prepare(`SELECT logical_path AS path, asset_hash AS hash FROM revision_assets
    WHERE revision_id = ? ORDER BY logical_path, asset_hash`);
  const files = (revision: string) => list.all(revision) as Array<{ path: string; hash: string }>;
  const next = files(id), current = files(access.currentId);
  const previous = new Map(current.map(asset => [asset.path, asset.hash]));
  const assets = next.map(({ path, hash }) => {
    const old = previous.get(path);
    previous.delete(path);
    return { path, action: !old ? 'added' : old !== hash ? 'changed' : 'current' };
  });
  for (const path of previous.keys()) assets.push({ path, action: 'removed' });
  const readable = !!access.active && (share ? access.revokedAt === null && (access.expiresAt === null || access.expiresAt > Date.now())
    : !!access.hasBody && !!access.allowed);
  const url = share ? shareLink(shareUrl, access.shortId) : '/blog/' + encodeURIComponent(access.alias);
  const { publicationId, kind, currentId, title, currentTitle, currentSeq, seq, expiresAt } = access;
  const plan = { publicationId, kind, remark: access.remark, currentId, revisionId: id, title, currentTitle, currentSeq, seq, expiresAt, url, readable,
    burn: !!access.burn, visibility: access.visibility ?? 'public', ...diff, assets };
  // 密码摘要和策略只加入签名，不随预览返回。改密或重新选择成员后原确认立即失效。
  return { ...plan, confirmation: historyConfirmation(db, [id, access, plan, current, next, historyPause(db, publicationId)]) };
}
