import { AUTO_SHARE_PROTOCOL_VERSION, isAutomaticPostProtocol, type ManifestDocument, type PublishManifest } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';
import { checkReview } from './review.js';

export function protectionVersion(db: AppDatabase) {
  return db.prepare(`SELECT MAX(COALESCE((SELECT MAX(version) FROM document_protection), 0),
    COALESCE((SELECT MAX(version) FROM history_pauses), 0))`).pluck().get() as number;
}

export function historyPause(db: AppDatabase, scope: string) {
  const row = db.prepare('SELECT paused, version FROM history_pauses WHERE scope = ?')
    .get(scope) as { paused: number; version: number } | undefined;
  return { paused: row?.paused === 1, version: row?.version ?? 0 };
}

// 外层事务负责同时切换内容和暂停状态。再次恢复必须作废上一次的解锁确认。
export function setHistoryPause(db: AppDatabase, scope: string, paused: boolean) {
  const version = protectionVersion(db) + 1;
  db.prepare(`INSERT INTO history_pauses (scope, paused, version) VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET paused = excluded.paused, version = excluded.version`)
    .run(scope, Number(paused), version);
  return { paused, version };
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
  HISTORY_PAUSED: '此去向已恢复历史版本，请在发布历史中核对后恢复自动更新。',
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
  // 旧版整套自动更新只有基线版本。单篇替换与跟随新增也来自后台，只有签过名的预览能区分手动替换。
  const scope = isAutomaticPostProtocol(manifest.protocol) ? 'blog' :
    manifest.protocol === AUTO_SHARE_PROTOCOL_VERSION
      ? db.prepare('SELECT publication_id FROM revisions WHERE id = ?').pluck().get(manifest.baseRevisionId)
      : !manifest.review && manifest.shareChange?.publicationId;
  if (typeof scope === 'string') {
    const pause = historyPause(db, scope);
    if (pause.paused) return 'HISTORY_PAUSED';
    if (version < pause.version) return 'PROTECTION_STALE';
  }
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
