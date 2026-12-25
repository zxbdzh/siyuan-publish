import { documentIdSchema, type PublishManifest } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';
import { checkShareDynamicScopes } from './dynamic-scope.js';

type ShareMember = { documentId: string; title: string; treePath: string | null; position: number };

export function readShareMembers(db: AppDatabase, revisionId: string, documentId: string, title: string,
  directoryCount: number | null) {
  const stored = db.prepare(`SELECT document_id AS documentId, title, tree_path AS treePath, position
    FROM share_revision_documents WHERE revision_id = ? ORDER BY position`).all(revisionId) as ShareMember[];
  return describeShareMembers(stored, documentId, title, directoryCount);
}

/** 只读版本目录，不读正文。逐行分组可以避免在内存里复制整批成员。 */
export function readShareMembersBatch(db: AppDatabase, revisionIds: string[]) {
  const grouped = new Map<string, ShareMember[]>();
  if (!revisionIds.length) return grouped;
  const rows = db.prepare(`SELECT revision_id AS revisionId, document_id AS documentId, title, tree_path AS treePath, position
    FROM share_revision_documents WHERE revision_id IN (SELECT value FROM json_each(?)) ORDER BY revision_id, position`)
    .iterate(JSON.stringify(revisionIds)) as Iterable<ShareMember & { revisionId: string }>;
  for (const { revisionId, ...member } of rows) {
    const group = grouped.get(revisionId);
    if (group) group.push(member); else grouped.set(revisionId, [member]);
  }
  return grouped;
}

export function describeShareMembers(stored: ShareMember[], documentId: string, title: string, directoryCount: number | null) {
  const hasDirectory = directoryCount === null ? stored.length > 0 : directoryCount > 0;
  const hasMain = stored.some((member) => member.documentId === documentId);
  // shortcut: 无历史计数的早期版本只能核对现存目录；人工重发后写入计数即可检出成员缺失。
  const membersComplete = (directoryCount === null || directoryCount === stored.length) &&
    (!hasDirectory || (hasMain && stored.every((member, position) => member.position === position &&
      documentIdSchema.safeParse(member.documentId).success && member.treePath?.endsWith(`/${member.documentId}`) &&
      member.treePath.slice(1).split('/').every((id) => documentIdSchema.safeParse(id).success))));
  return { hasDirectory, membersComplete,
    members: hasMain ? stored : [{ documentId, title, treePath: null, position: 0 }, ...stored] };
}

/** 受理和提交使用同一校验；同一文档的其他分享不能替代指定的基线。 */
export function checkAutoShare(db: AppDatabase, deviceId: string, epoch: number, manifest: PublishManifest, now: number) {
  if (manifest.deviceEpoch !== epoch) return 'EPOCH_STALE';
  if (!db.prepare('SELECT 1 FROM devices WHERE id = ? AND revoked_at IS NULL').get(deviceId)) return 'DEVICE_REVOKED';
  const { baseRevisionId, documents, target } = manifest;
  const baseline = db.prepare(`SELECT p.current_revision_id AS currentRevisionId, r.state, r.title,
      r.share_directory_count AS directoryCount, s.revoked_at AS revokedAt, s.expires_at AS expiresAt
    FROM revisions r JOIN publications p ON p.id = r.publication_id JOIN shares s ON s.publication_id = p.id
    WHERE r.id = ? AND p.kind = 'share' AND p.document_id = ?`).get(baseRevisionId, target.documentId) as
    { currentRevisionId: string | null; state: string; title: string; directoryCount: number | null;
      revokedAt: number | null; expiresAt: number | null } | undefined;
  if (!baseline || !baseRevisionId || baseline.revokedAt !== null ||
      (baseline.expiresAt !== null && baseline.expiresAt <= now)) return 'NOT_FOUND';
  // 即使正文摘要相同，后台也不能按过期基线放行 no-op。
  if (baseline.currentRevisionId !== baseRevisionId || baseline.state !== 'active') return 'BASE_CONFLICT';
  const { hasDirectory, membersComplete, members } = readShareMembers(db, baseRevisionId, target.documentId,
    baseline.title, baseline.directoryCount);
  if (!membersComplete || hasDirectory !== (target.scope !== 'doc') || members.length !== documents.length ||
      members.some(({ documentId }, position) => documentId !== documents[position]?.documentId)) return 'BASE_CONFLICT';
  return checkShareDynamicScopes(db, baseRevisionId, documents);
}
