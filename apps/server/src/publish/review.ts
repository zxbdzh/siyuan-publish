import { createHmac, timingSafeEqual } from 'node:crypto';
import { REVIEWED_PROTOCOL_VERSION, type PublishManifest } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';
import { checkAvSnapshotScopes, checkDynamicScope, checkShareDynamicScopes } from './dynamic-scope.js';
import { checkShareChange } from './share-change.js';
import { isCoveredByBlogRoots, type BlogRootScope } from './blog-coverage.js';
import { liveBlogPost } from './blog-discovery.js';

export const reviewLifetime = 15 * 60_000;

/** 对同一份规范化清单签名，确认后不允许切换设备、去向、附件、源稿或基线。 */
export function reviewPublication(db: AppDatabase, manifest: PublishManifest, expiresAt: number) {
  const input = { ...manifest, review: undefined };
  const doc = input.documents[0]!;
  const epoch = Number(db.prepare('SELECT epoch FROM publish_state WHERE id = 1').pluck().get() ?? 0);
  if (input.deviceEpoch !== epoch || !input.baseRevisionId || !doc || input.documents.length !== 1 ||
      input.target.scope !== 'doc' || doc.documentId !== input.target.documentId || doc.alias !== undefined ||
      doc.dynamicScope === undefined || checkAvSnapshotScopes([doc])) return;
  let policy: unknown;
  let expanded: boolean;
  let share: { visibility: string; burn: boolean; scope: string | null } | undefined;
  let current: { title: string; html: string; summary: string | null; collection?: number; publicationId?: string };
  if (input.kind === 'share') {
    if (input.shareChange?.action !== 'replace' || checkShareChange(db, input.deviceId, epoch, manifest, Date.now())) return;
    const row = db.prepare(`SELECT s.short_id, s.visibility, s.password_hash, s.expires_at, s.burn_after_read,
        s.restored_at, s.discoverable, s.indexable, w.version, sc.scope_json
      FROM shares s LEFT JOIN share_workflows w ON w.publication_id = s.publication_id
      LEFT JOIN share_revision_dynamic_scopes sc ON sc.revision_id = ? AND sc.document_id = ?
      WHERE s.publication_id = ?`).get(input.baseRevisionId, doc.documentId, input.shareChange.publicationId) as
      { visibility: string; burn_after_read: number; scope_json: string | null } | undefined;
    if (!row) return;
    share = { visibility: row.visibility, burn: !!row.burn_after_read, scope: row.scope_json };
    const pause = db.prepare('SELECT version FROM history_pauses WHERE scope = ?').pluck().get(input.shareChange.publicationId);
    policy = pause ? [row, pause] : row;
    current = db.prepare(`SELECT CASE WHEN p.document_id = @id THEN r.title ELSE sd.title END AS title,
        CASE WHEN p.document_id = @id THEN r.html ELSE sd.html END AS html,
        CASE WHEN p.document_id = @id THEN r.summary END AS summary, r.share_directory_count AS collection
      FROM revisions r JOIN publications p ON p.id = r.publication_id
      LEFT JOIN share_revision_documents sd ON sd.revision_id = r.id AND sd.document_id = @id
      WHERE r.id = @rev`).get({ id: doc.documentId, rev: input.baseRevisionId }) as typeof current;
    expanded = Boolean(checkShareDynamicScopes(db, input.baseRevisionId, [doc]));
  } else {
    // 手动更新不得顺带移动目录、换别名或恢复下线文章。
    const row = db.prepare(`SELECT po.publication_id AS publicationId, po.alias, po.discoverable, po.indexable, po.auto_update_paused,
      COALESCE(po.notebook_id, d.notebook_id) AS notebookId, po.tree_path AS treePath, po.hpath, po.sibling_order,
      r.title_image, r.dynamic_scope_json, r.title, r.html, COALESCE(NULLIF(TRIM(r.summary), ''), r.auto_summary, r.title) AS summary ${liveBlogPost}
      AND p.document_id = ? AND r.id = ? AND r.has_body = 1`).get(doc.documentId, input.baseRevisionId) as
      (typeof current & { treePath: string | null; notebookId: string }) | undefined;
    if (!row || row.notebookId !== input.target.notebookId || doc.treePath !== undefined) return;
    const roots = db.prepare('SELECT notebook_id AS notebookId, path, enabled FROM blog_roots WHERE notebook_id = ?')
      .all(row.notebookId) as BlogRootScope[];
    if (roots.length && !isCoveredByBlogRoots({ notebookId: row.notebookId, path: row.treePath ?? '/' + doc.documentId }, roots)) return;
    current = row;
    policy = [row, roots.filter(root => isCoveredByBlogRoots({ notebookId: row.notebookId,
      path: row.treePath ?? '/' + doc.documentId }, [root]))];
    expanded = Boolean(checkDynamicScope(db, input.baseRevisionId, doc.dynamicScope));
  }
  const secret = db.prepare('SELECT secret FROM review_key WHERE id = 1').pluck().get() as Buffer;
  const signature = createHmac('sha256', secret).update(JSON.stringify([
    { ...input, protocol: REVIEWED_PROTOCOL_VERSION }, policy, expanded, expiresAt,
  ])).digest('hex');
  return { signature, expiresAt, expanded, current, share };
}

// 旧图与发布共用同一份短时凭据，读图不要求先同意扩大动态内容范围。
export function verifiedReview(db: AppDatabase, manifest: PublishManifest, proof: { signature: string; expiresAt: number }) {
  if (proof.expiresAt <= Date.now()) return;
  const actual = reviewPublication(db, manifest, proof.expiresAt);
  if (actual && timingSafeEqual(Buffer.from(actual.signature, 'hex'), Buffer.from(proof.signature, 'hex'))) return actual;
}

export function checkReview(db: AppDatabase, manifest: PublishManifest) {
  const proof = manifest.review;
  const actual = proof && verifiedReview(db, manifest, proof);
  if (!actual) return 'BASE_CONFLICT';
  if (actual.expanded && !proof?.confirmedScope) return 'DYNAMIC_SCOPE_EXPANDED';
}
