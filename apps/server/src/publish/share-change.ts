import { REVIEWED_PROTOCOL_VERSION, SHARE_CHANGE_PROTOCOL_VERSION, type PublishManifest } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';
import { readShareMembers } from './auto-share.js';
import { checkAvSnapshotScopes, checkShareDynamicScopes } from './dynamic-scope.js';
import { checkFollowAppend } from './share-workflows.js';

/** 链接当前线上版本；只允许未撤销、未焚毁、未过期且状态有效的分享进入部分更新。 */
export type ShareChangeTarget = {
  publicationId: string;
  revisionId: string;
  seq: number;
  digest: string;
  title: string;
  html: string;
  summary: string | null;
  sourceUpdatedAt: number | null;
  directoryCount: number | null;
  rootDocumentId: string;
  notebookId: string;
};

const targetByPublication = (db: AppDatabase) => db.prepare(`SELECT p.id AS publicationId, r.id AS revisionId, r.seq,
    r.digest, r.title, r.html, r.summary, r.source_updated_at AS sourceUpdatedAt,
    r.share_directory_count AS directoryCount, p.document_id AS rootDocumentId, d.notebook_id AS notebookId
  FROM publications p JOIN shares s ON s.publication_id = p.id
  JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
  JOIN documents d ON d.id = p.document_id
  WHERE p.id = ? AND p.kind = 'share' AND s.revoked_at IS NULL AND s.burned_at IS NULL
    AND (s.expires_at IS NULL OR s.expires_at > ?) AND r.state = 'active'`);

export function getShareChangeTarget(db: AppDatabase, publicationId: string, now: number): ShareChangeTarget | undefined {
  return targetByPublication(db).get(publicationId, now) as ShareChangeTarget | undefined;
}

/** 核对与提交共用同一份附件比较。目录内同名附件必须按本篇路径区分。 */
export function sameShareFiles(db: AppDatabase, revisionId: string, doc: PublishManifest['documents'][number], directory: boolean) {
  const prefix = directory ? doc.documentId + '/' : '';
  const rows = db.prepare('SELECT logical_path AS path, asset_hash AS hash FROM revision_assets WHERE revision_id = ?')
    .all(revisionId) as Array<{ path: string; hash: string }>;
  const keys = (files: Array<{ path: string; hash: string }>) => files.map(f => JSON.stringify([f.path, f.hash])).sort();
  const current = rows.filter(f => f.path.startsWith(prefix)).map(f => ({ path: f.path.slice(prefix.length), hash: f.hash }));
  return JSON.stringify(keys(current)) === JSON.stringify(keys(doc.assets));
}

const deviceActive = (db: AppDatabase) => db.prepare('SELECT 1 FROM devices WHERE id = ? AND revoked_at IS NULL');

/**
 * 受理和提交共用同一套部分更新校验：身份、轮次、链接状态、基线、成员和动态范围。
 * 提交阶段必须在事务内调用；错误码与旧发布接口保持一致，由调用方决定 HTTP 状态。
 */
export function checkShareChange(db: AppDatabase, deviceId: string, epoch: number, manifest: PublishManifest,
  now: number): string | undefined {
  const change = manifest.shareChange;
  if ((manifest.protocol !== SHARE_CHANGE_PROTOCOL_VERSION && manifest.protocol !== REVIEWED_PROTOCOL_VERSION) || !change) return 'INVALID_MANIFEST';
  if (manifest.deviceEpoch !== epoch) return 'EPOCH_STALE';
  if (!deviceActive(db).get(deviceId)) return 'DEVICE_REVOKED';
  if (manifest.kind !== 'share' || manifest.target.scope !== 'doc' || manifest.documents.length !== 1 ||
      manifest.target.documentId !== manifest.documents[0]?.documentId || manifest.shareAccess !== undefined ||
      !manifest.baseRevisionId) return 'INVALID_MANIFEST';
  const doc = manifest.documents[0]!;
  if (doc.treePath !== undefined || doc.siblingOrder !== undefined) return 'INVALID_MANIFEST';
  const target = getShareChangeTarget(db, change.publicationId, now);
  if (!target) return 'NOT_FOUND';
  // 基线必须是本链接当前版本；链接主文档和笔记本身份也不能被换掉。
  if (target.revisionId !== manifest.baseRevisionId) return 'BASE_CONFLICT';
  if (target.notebookId !== manifest.target.notebookId) return 'NOT_FOUND';
  const { members, membersComplete } = readShareMembers(db, target.revisionId, target.rootDocumentId,
    target.title, target.directoryCount);
  if (!membersComplete) return 'BASE_CONFLICT';
  const online = members.some((member) => member.documentId === doc.documentId);
  if (change.action === 'replace') {
    // 只更新已在线成员，避免部分更新变成偷偷新增或改变链接清单。
    if (!online) return 'NOT_FOUND';
    // 人工确认只能放宽“范围相对历史是否扩大”，不能绕过 AV 快照与声明范围的逐行列对应。
    const avError = checkAvSnapshotScopes([doc]);
    if (avError) return avError;
    const scopeError = checkShareDynamicScopes(db, target.revisionId, [doc]);
    // 缺省或 false 不允许扩大 D27；仅作者显式确认后的手动 replace 可以刷新确认范围。
    if (scopeError && change.confirmedScope !== true) return scopeError;
    return undefined;
  }
  if (online) return 'BASE_CONFLICT';
  const creation = change.creation;
  if (!creation || !creation.treePath.endsWith(`/${doc.documentId}`)) return 'INVALID_MANIFEST';
  // 创建证据不能来自未来：否则可用伪造的“后来新建”时间绕过开启前的基线判断。
  if (!Number.isSafeInteger(creation.at) || creation.at > now) return 'INVALID_MANIFEST';
  // 跟随策略必须绑定明确的策略版本；缺省表示客户端尚未读取策略，不能按默认值放行。
  if (change.policyVersion === undefined) return 'INVALID_MANIFEST';
  // 跟随新增由另一个模块核对策略、范围和可信创建事件；这里只补链接身份与基线。
  const followError = checkFollowAppend(db, {
    publicationId: change.publicationId,
    notebookId: manifest.target.notebookId,
    documentId: doc.documentId,
    treePath: creation.treePath,
    at: creation.at,
    policyVersion: change.policyVersion,
  });
  if (followError) return followError;
  // 新成员在基线里没有已确认范围；任何动态内容都必须先为空，不能借追加绕过确认。
  return checkShareDynamicScopes(db, target.revisionId, [doc]);
}

/** 部分更新错误码到 HTTP 状态；跟随策略类错误统一按冲突处理，保留原始错误码。 */
export function shareChangeErrorStatus(error: string): 400 | 401 | 403 | 404 | 409 {
  switch (error) {
    case 'DEVICE_REVOKED': return 401;
    case 'FORBIDDEN': return 403;
    case 'NOT_FOUND': return 404;
    case 'INVALID_MANIFEST': return 400;
    default: return 409;
  }
}

/** 部分更新失败时给作者的可操作说明；未知错误码也保留稳定错误码供插件处理。 */
export function shareChangeErrorMessage(error: string): string {
  switch (error) {
    case 'DEVICE_REVOKED': return '此设备的授权已撤销。';
    case 'EPOCH_STALE': return '发布设备已切换，请重新发布。';
    case 'NOT_FOUND': return '找不到可更新的分享或成员，请重新选择。';
    case 'BASE_CONFLICT': return '链接内容已被更新，请重新核对后发布。';
    case 'DYNAMIC_SCOPE_EXPANDED': return '动态内容新增了行、字段或来源，请预览确认后重新分享。网站保留上一版。';
    case 'FORBIDDEN': return '这条分享当前不允许此类更新。';
    case 'INVALID_MANIFEST': return '部分更新清单格式无效。';
    case 'SHARE_INACTIVE': return '分享已失效，不能继续更新。';
    case 'WORKFLOW_DISABLED': return '这条链接尚未开启跟随新增。';
    case 'SCOPE_MISMATCH': return '新文档不在当前跟随范围内。';
    case 'POLICY_VERSION_MISMATCH': return '跟随策略已变化，请重新核对。';
    case 'TREE_PATH_INVALID': return '新文档的创建路径无效。';
    case 'EXCLUDED': return '新文档位于已排除的目录中。';
    case 'BASELINE_DOCUMENT': return '这篇文档在开启跟随前已存在，需要手动纳入。';
    case 'BEFORE_ENABLED': return '这篇文档在开启跟随前创建，不能自动纳入。';
    case 'ALREADY_INCLUDED': return '这篇文档已经在分享中。';
    default: return '分享更新条件已变化，请重新核对。';
  }
}
