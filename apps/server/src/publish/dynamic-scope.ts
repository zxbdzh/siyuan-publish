import { dynamicScopeSchema, type DynamicScope, type ManifestDocument } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';

/** 当前快照必须是人工确认范围的子集；区域、视图和来源身份都不能靠改名复用。 */
export function checkDynamicScope(db: AppDatabase, revisionId: string | null, scope: DynamicScope | undefined) {
  const stored = revisionId ? db.prepare('SELECT dynamic_scope_json FROM revisions WHERE id = ?').pluck().get(revisionId) : null;
  return checkConfirmedScope(stored, scope);
}

function checkConfirmedScope(stored: unknown, scope: DynamicScope | undefined) {
  const confirmed = typeof stored === 'string' ? dynamicScopeSchema.parse(JSON.parse(stored)) : undefined;
  // 旧客户端没采集范围时只能继续处理旧的普通文档，不能覆盖已接入保护的文章。
  if (scope === undefined) return confirmed?.length ? 'DYNAMIC_SCOPE_EXPANDED' as const : undefined;
  if (!scope.length) return undefined;
  if (!confirmed) return 'DYNAMIC_SCOPE_EXPANDED' as const;
  const regions = new Map(confirmed.map((region) => [region.blockId, region]));
  for (const next of scope) {
    const prior = regions.get(next.blockId);
    if (!prior || prior.kind !== next.kind || prior.sourceId !== next.sourceId || prior.viewId !== next.viewId ||
        (['rowIds', 'fieldIds', 'sourceIds'] as const).some((key) => {
          const allowed = new Set(prior[key]);
          return next[key].some((id) => !allowed.has(id));
        })) return 'DYNAMIC_SCOPE_EXPANDED' as const;
  }
}

/** AV 快照的行、字段必须都在本次声明的范围内；这是硬约束，人工确认扩大范围也不能绕过。 */
export function checkAvSnapshotScopes(documents: readonly ManifestDocument[]) {
  for (const doc of documents) {
    const scope = doc.dynamicScope;
    const regions = new Map(scope?.map((entry) => [entry.blockId, entry]));
    if (!scope || doc.av.some((snapshot) => {
      const region = regions.get(snapshot.blockId);
      if (region?.kind !== 'av' || region.sourceId !== snapshot.avId || region.viewId !== snapshot.viewId) return true;
      const rows = new Set(region.rowIds);
      const fields = new Set(region.fieldIds);
      return snapshot.rows.some(({ id }) => !rows.has(id)) || snapshot.columns.some(({ id }) => !fields.has(id));
    })) return 'DYNAMIC_SCOPE_EXPANDED' as const;
  }
  return undefined;
}

export function checkShareDynamicScopes(db: AppDatabase, revisionId: string, documents: readonly ManifestDocument[]) {
  const get = db.prepare('SELECT scope_json FROM share_revision_dynamic_scopes WHERE revision_id = ? AND document_id = ?').pluck();
  // AV 是独立提交的结构化快照，不能用空范围或少报行、字段绕开确认。
  const avError = checkAvSnapshotScopes(documents);
  if (avError) return avError;
  for (const doc of documents) {
    const scope = doc.dynamicScope;
    if (!scope) return 'DYNAMIC_SCOPE_EXPANDED' as const;
    const error = checkConfirmedScope(get.get(revisionId, doc.documentId), scope);
    if (error) return error;
  }
}

export function saveShareDynamicScopes(db: AppDatabase, revisionId: string, documents: readonly ManifestDocument[]) {
  const save = db.prepare(`INSERT INTO share_revision_dynamic_scopes (revision_id, document_id, scope_json) VALUES (?, ?, ?)
    ON CONFLICT(revision_id, document_id) DO UPDATE SET scope_json = excluded.scope_json`);
  for (const { documentId, dynamicScope } of documents) {
    if (dynamicScope !== undefined) save.run(revisionId, documentId, JSON.stringify(dynamicScope));
  }
}

export function copyShareDynamicScopes(db: AppDatabase, fromRevisionId: string, toRevisionId: string) {
  db.prepare(`INSERT INTO share_revision_dynamic_scopes (revision_id, document_id, scope_json)
    SELECT ?, document_id, scope_json FROM share_revision_dynamic_scopes WHERE revision_id = ?`).run(toRevisionId, fromRevisionId);
}

/** 手动发布确认这次范围；后台和历史恢复只能复制既有确认，不能自行扩大。 */
export function saveDynamicScope(db: AppDatabase, revisionId: string, scope: DynamicScope | undefined, fromRevisionId?: string) {
  if (fromRevisionId) {
    db.prepare(`UPDATE revisions SET dynamic_scope_json = (SELECT dynamic_scope_json FROM revisions WHERE id = ?) WHERE id = ?`)
      .run(fromRevisionId, revisionId);
  } else if (scope !== undefined) {
    db.prepare('UPDATE revisions SET dynamic_scope_json = ? WHERE id = ?').run(JSON.stringify(scope), revisionId);
  }
}
