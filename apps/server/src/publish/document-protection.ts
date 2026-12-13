import type { ManifestDocument, PublishManifest } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';
import { checkReview } from './review.js';

export function protectionVersion(db: AppDatabase) {
  return db.prepare('SELECT COALESCE(MAX(version), 0) FROM document_protection').pluck().get() as number;
}

export function documentProtection(db: AppDatabase, documentId: string) {
  const row = db.prepare('SELECT paused, version, updated_at AS updatedAt FROM document_protection WHERE document_id = ?')
    .get(documentId) as { paused: number; version: number; updatedAt: number } | undefined;
  return { documentId, paused: row?.paused === 1, version: row?.version ?? 0, updatedAt: row?.updatedAt ?? null };
}

export function setDocumentProtection(db: AppDatabase, documentId: string, version: number, paused: boolean) {
  return db.transaction(() => {
    const current = documentProtection(db, documentId);
    if (current.version !== version) return;
    if (current.paused === paused) return current;
    // 只改本篇保护状态，原来的设备、分享开关与历史恢复暂停都独立保留。
    db.prepare(`INSERT INTO document_protection (document_id, paused, version, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(document_id) DO UPDATE SET paused = excluded.paused, version = excluded.version, updated_at = excluded.updated_at`)
      .run(documentId, Number(paused), protectionVersion(db) + 1, Date.now());
    return documentProtection(db, documentId);
  }).immediate();
}

export const protectionMessages = {
  BASE_CONFLICT: '当前线上内容、权限或预览有效期已变化，请重新核对这一处。',
  DYNAMIC_SCOPE_EXPANDED: '请先核对这一处新增的动态范围。',
  DOCUMENT_PAUSED: '本篇或引用的文档已暂停自动更新。请先核对读者预览，再手动发布。',
  PROTECTION_STALE: '自动更新状态已变化，请刷新并重新导出。如使用旧版插件，请先升级。',
};

export function checkProtection(db: AppDatabase, manifest: PublishManifest, documents: ManifestDocument[] = manifest.documents): keyof typeof protectionMessages | undefined {
  const version = manifest.protectionVersion ?? 0;
  const latest = protectionVersion(db);
  if (version > latest) return 'PROTECTION_STALE';
  if (manifest.review) {
    const issue = checkReview(db, manifest);
    if (issue) return issue;
  }
  if (!latest) return;
  // 同一个全站序号只用作时间先后依据，其他篇的暂停不会使本次任务失效。
  const ids = new Set(documents.map(doc => doc.documentId));
  for (const doc of documents) {
    for (const region of doc.dynamicScope ?? []) {
      ids.add(region.sourceId);
      for (const sourceId of region.sourceIds) ids.add(sourceId);
    }
  }
  const find = db.prepare('SELECT paused, version FROM document_protection WHERE document_id = ?');
  for (const id of ids) {
    const row = find.get(id) as { paused: number; version: number } | undefined;
    if (row?.paused && !manifest.review) return 'DOCUMENT_PAUSED';
    if (row && row.version > version) return 'PROTECTION_STALE';
  }
}
