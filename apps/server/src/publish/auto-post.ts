import type { ManifestDocument, PublishTarget } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';
import { isCoveredByBlogRoots, type BlogRootScope } from './blog-coverage.js';

export function checkAutoPostDevice(db: AppDatabase, deviceId: string, epoch: number) {
  const state = db.prepare('SELECT epoch, auto_device_id AS deviceId FROM publish_state WHERE id = 1')
    .get() as { epoch: number; deviceId: string | null } | undefined;
  if (!state || state.epoch !== epoch) return 'EPOCH_STALE';
  if (state.deviceId !== deviceId || !db.prepare('SELECT 1 FROM devices WHERE id = ? AND auto_publish = 1 AND revoked_at IS NULL').get(deviceId)) {
    return 'FORBIDDEN';
  }
}

export function getAutoPostBaseline(db: AppDatabase, target: PublishTarget, doc: Pick<ManifestDocument, 'documentId' | 'treePath'>) {
  const roots = db.prepare('SELECT notebook_id AS notebookId, path, enabled FROM blog_roots WHERE enabled = 1').all() as BlogRootScope[];
  // 自动任务的整个来源及具体文档都必须位于启用的博客根内。
  if (!target.treePath || !doc.treePath ||
      !isCoveredByBlogRoots({ notebookId: target.notebookId, path: target.treePath }, roots) ||
      !isCoveredByBlogRoots({ notebookId: target.notebookId, path: doc.treePath }, roots)) return undefined;
  const row = db.prepare(`SELECT p.current_revision_id AS revisionId, po.status, po.auto_update_paused AS paused
    FROM publications p JOIN posts po ON po.publication_id = p.id
    WHERE p.kind = 'post' AND p.document_id = ?`).get(doc.documentId) as
    { revisionId: string | null; status: string; paused: number } | undefined;
  if (row && (row.status !== 'active' || row.paused || !row.revisionId)) return undefined;
  return row?.revisionId ?? null;
}

export function hasConfirmedAutoRoot(db: AppDatabase, deviceId: string, epoch: number, target: PublishTarget): boolean {
  // 当前设备必须在本轮次成功完成一次人工确认的目录发布，不能借用别的目录或旧轮次的记录。
  return !!target.treePath && target.scope !== 'doc' && Boolean(db.prepare(`SELECT 1 FROM publish_jobs
    WHERE state = 'done' AND device_id = ? AND device_epoch = ?
      AND json_extract(result_json, '$.blogSource.notebookId') = ?
      AND json_extract(result_json, '$.blogSource.path') = ? LIMIT 1`)
    .get(deviceId, epoch, target.notebookId, target.treePath));
}

export function checkAutoPost(db: AppDatabase, deviceId: string, epoch: number, target: PublishTarget, doc: ManifestDocument) {
  const deviceError = checkAutoPostDevice(db, deviceId, epoch);
  if (deviceError) return deviceError;
  if (!hasConfirmedAutoRoot(db, deviceId, epoch, target)) return 'FORBIDDEN';
  const baseline = getAutoPostBaseline(db, target, doc);
  if (baseline === undefined) return 'FORBIDDEN';
  if (baseline !== doc.expectedRevisionId) return 'BASE_CONFLICT';
}
