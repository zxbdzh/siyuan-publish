import { dynamicScopeSchema, type DynamicScope } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';

/** 当前快照必须是人工确认范围的子集；区域、视图和来源身份都不能靠改名复用。 */
export function checkDynamicScope(db: AppDatabase, revisionId: string | null, scope: DynamicScope | undefined) {
  const stored = revisionId ? db.prepare('SELECT dynamic_scope_json FROM revisions WHERE id = ?').pluck().get(revisionId) : null;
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

/** 手动发布确认这次范围；后台和历史恢复只能复制既有确认，不能自行扩大。 */
export function saveDynamicScope(db: AppDatabase, revisionId: string, scope: DynamicScope | undefined, fromRevisionId?: string) {
  if (fromRevisionId) {
    db.prepare(`UPDATE revisions SET dynamic_scope_json = (SELECT dynamic_scope_json FROM revisions WHERE id = ?) WHERE id = ?`)
      .run(fromRevisionId, revisionId);
  } else if (scope !== undefined) {
    db.prepare('UPDATE revisions SET dynamic_scope_json = ? WHERE id = ?').run(JSON.stringify(scope), revisionId);
  }
}
