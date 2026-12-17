import type { ShareChange } from '@siyuan-publish/shared';
import type { AutoPublishWork } from './auto-scheduler.js';
import type { CreatedDocument } from './kernel-events.js';
import { prepareShareBatch, prepareShareChange } from './publish.js';
import type { PublishTransport } from './publish-transport.js';
import { SiteError, type Device, type PublishSite, type ShareWorkflow, type WorkflowShare } from './site.js';
import { exportDocument, exportSelectedShareDocuments, documentPath } from './siyuan-document.js';

export const autoSharesFile = 'background-shares.json';
export const autoShareStatusFile = 'background-share-status.json';

/** 两个开关互相独立；旧条目没有 flags 时按 body=true、follow=false 解释。 */
export type AutoShareFlags = { body: boolean; follow: boolean };
export type AutoShareEntry = {
  origin: string;
  deviceId: string;
  publicationId: string;
  documentId: string;
  notebookId: string;
  flags?: { body?: boolean; follow?: boolean };
};

export type AutoShareReport =
  | { kind: 'checked'; publicationId: string }
  | { kind: 'ok'; publicationId: string; documentId?: string }
  | { kind: 'failed'; publicationId: string; documentId?: string; error: unknown }
  | { kind: 'pending'; publicationId: string; documentId: string; code: string; title?: string }
  | { kind: 'pending-cleared'; publicationId: string; documentId: string };

type FollowDecision = { action: 'append'; at: number } | { action: 'pending'; code: string } | { action: 'ignore' };
type DocumentAction = { kind: 'replace' } | { kind: 'append'; creation: CreatedDocument; at: number }
  | { kind: 'pending'; code: string };

const localId = /^\d{14}-[a-z0-9]{7}$/;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const treePathPattern = /^(?:\/\d{14}-[a-z0-9]{7})+$/;
const retryCodes = new Set(['UNREACHABLE', 'POLL_TIMEOUT', 'RATE_LIMITED', 'EPOCH_STALE']);

/** 缺省字段按旧条目的语义补齐，绝不把未声明 follow 的旧链接变成跟随目录。 */
export function autoShareFlags(entry: Pick<AutoShareEntry, 'flags'> | null | undefined): AutoShareFlags {
  return { body: entry?.flags?.body !== false, follow: entry?.flags?.follow === true };
}

function readFlags(value: unknown): AutoShareFlags | undefined {
  if (value === undefined) return { body: true, follow: false };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { body, follow } = value as Record<string, unknown>;
  if ((body !== undefined && typeof body !== 'boolean') || (follow !== undefined && typeof follow !== 'boolean')) return;
  return { body: body !== false, follow: follow === true };
}

/** 只读取当前绑定下的条目；同步过来的其他设备配置不能在本机自动生效。 */
export function readAutoShares(data: unknown, origin: string, deviceId: string): AutoShareEntry[] {
  if (!Array.isArray(data)) return [];
  return data.flatMap((item): AutoShareEntry[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const entry = item as Partial<AutoShareEntry> & { flags?: unknown };
    const flags = readFlags(entry.flags);
    const publicationId = entry.publicationId;
    const documentId = entry.documentId;
    const notebookId = entry.notebookId;
    // 两个开关都关闭的条目没有任何后台行为，不显示为“已开启”。
    if (!flags || (!flags.body && !flags.follow) || entry.origin !== origin || entry.deviceId !== deviceId ||
        typeof publicationId !== 'string' || !uuid.test(publicationId) ||
        typeof documentId !== 'string' || !localId.test(documentId) ||
        typeof notebookId !== 'string' || !localId.test(notebookId)) return [];
    // 站点按小写 UUID 返回链接 ID；本机条目统一小写后再比较，避免大小写差异导致同一链接重复处理。
    return [{ ...(entry as AutoShareEntry), publicationId: publicationId.toLowerCase() }];
  });
}

function sameShare(item: unknown, entry: AutoShareEntry): boolean {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const value = item as Partial<AutoShareEntry>;
  return value.origin === entry.origin && value.deviceId === entry.deviceId &&
    typeof value.publicationId === 'string' && value.publicationId.toLowerCase() === entry.publicationId.toLowerCase();
}

/**
 * 只修改本机这一条链接的开关，其他链接和其他设备的条目原样保留。
 * 旧条目没有 flags 时先按 body=true、follow=false 归一化；两个都关闭时删除该条目。
 * 返回原始条目数组（可能含其他设备/未来字段），供插件存储直接保存。
 */
export function setAutoShareFlags(data: unknown, entry: AutoShareEntry,
  update: { body?: boolean; follow?: boolean }): unknown[] {
  if (!entry || typeof entry.origin !== 'string' || !entry.origin ||
      typeof entry.deviceId !== 'string' || !uuid.test(entry.deviceId) ||
      typeof entry.publicationId !== 'string' || !uuid.test(entry.publicationId) ||
      typeof entry.documentId !== 'string' || !localId.test(entry.documentId) ||
      typeof entry.notebookId !== 'string' || !localId.test(entry.notebookId) ||
      (update.body !== undefined && typeof update.body !== 'boolean') ||
      (update.follow !== undefined && typeof update.follow !== 'boolean') ||
      (update.body === undefined && update.follow === undefined)) {
    throw new SiteError('INVALID_MANIFEST');
  }
  const stored = Array.isArray(data) ? data : [];
  // 显式传入 undefined 不覆盖原值；只有布尔字段进入归一化结果。
  const changes: { body?: boolean; follow?: boolean } = {};
  if (update.body !== undefined) changes.body = update.body;
  if (update.follow !== undefined) changes.follow = update.follow;
  const result: unknown[] = [];
  let matched = false;
  for (const item of stored) {
    if (!sameShare(item, entry)) { result.push(item); continue; }
    matched = true;
    const flags = { ...autoShareFlags(item as AutoShareEntry), ...changes };
    if (flags.body || flags.follow) {
      result.push({ ...(item as object), flags: { body: flags.body, follow: flags.follow } });
    }
  }
  if (!matched) {
    // 原没有条目时从“两项都关”开始；只打开 follow 不能顺带把旧正文开关也打开。
    const flags = { body: false, follow: false, ...changes };
    if (flags.body || flags.follow) result.push({ ...entry, flags });
  }
  return result;
}

function isRetryable(error: unknown) {
  return error instanceof SiteError && retryCodes.has(error.code);
}

/** 旧站没有 related-shares 路由时会以 404 结束；其他错误仍按失败处理，绝不降级成整链覆盖。 */
function isLegacySite(error: unknown) {
  return error instanceof SiteError && error.status === 404 &&
    (error.code === 'INVALID_RESPONSE' || error.code === 'NOT_FOUND');
}

/** 文档 ID 的前 14 位是思源创建时间；解析失败时不能把它当成“刚创建”。 */
function creationTime(documentId: string): number | undefined {
  const match = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)-/.exec(documentId);
  if (!match) return;
  const [year, month, day, hour, minute, second] =
    match.slice(1).map(Number) as [number, number, number, number, number, number];
  const date = new Date(year, month - 1, day, hour, minute, second);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day ||
      date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) return;
  return Math.max(0, date.getTime());
}

function inScope(workflow: ShareWorkflow, path: string) {
  if (workflow.scope === 'tree') {
    return !!workflow.rootPath && treePathPattern.test(workflow.rootPath) &&
      (path === workflow.rootPath || path.startsWith(`${workflow.rootPath}/`));
  }
  return workflow.rootPath === '/';
}

/** 排除整支目录：路径上的任一祖先被排除，后续新增的后代都不进入链接。 */
function isExcluded(workflow: ShareWorkflow, path: string) {
  const excluded = new Set(workflow.excludedIds);
  return path.slice(1).split('/').some((id) => excluded.has(id));
}

/**
 * 判断一条可信创建能否自动追加。
 * 排除分支直接忽略（不提示）；基线内或开启前已存在、时间无法确认的文档列为待确认。
 */
function followDecision(workflow: ShareWorkflow, members: readonly { documentId: string }[],
  creation: CreatedDocument): FollowDecision {
  if (members.some((member) => member.documentId === creation.documentId)) return { action: 'ignore' };
  if (!workflow.enabled || workflow.enabledAt === null) return { action: 'ignore' };
  const path = creation.treePath;
  if (!treePathPattern.test(path) || !path.endsWith(`/${creation.documentId}`)) {
    return { action: 'pending', code: 'TREE_PATH_INVALID' };
  }
  if (!inScope(workflow, path) || isExcluded(workflow, path)) return { action: 'ignore' };
  if (workflow.baselineIds.includes(creation.documentId)) return { action: 'pending', code: 'BASELINE_DOCUMENT' };
  const at = creationTime(creation.documentId);
  if (at === undefined) return { action: 'pending', code: 'TIME_UNCONFIRMED' };
  if (at < workflow.enabledAt) return { action: 'pending', code: 'BEFORE_ENABLED' };
  return { action: 'append', at };
}

/**
 * 读取当前内部树路径，用来核对广播路径是否仍然有效。
 * 复用 siyuan-document 的 documentPath：它已精确校验笔记本、文档 ID 和响应体积。
 */
async function currentTreePath(transport: PublishTransport, documentId: string, notebookId: string) {
  try { return (await documentPath(documentId, notebookId, transport)).slice(0, -3); } catch { return; }
}

export function createAutoShareRunner(site: PublishSite, device: Device, transport: PublishTransport) {
  return async (entries: readonly AutoShareEntry[], work: AutoPublishWork, signal: AbortSignal,
    stillEnabled: (entry: AutoShareEntry) => Promise<AutoShareFlags | undefined>,
    report: (result: AutoShareReport) => void | Promise<void>,
    previousPending?: (publicationId: string) => readonly string[]) => {
    const wanted = new Set(work.documentIds);
    // 启动/重连的常规核对只用于清理过期待确认；没有保存或可信新建时绝不提交任何公开内容。
    if (!entries.length || (!wanted.size && !work.creations.length && !work.reconcile)) return;
    let state: Awaited<ReturnType<PublishSite['getDevice']>> | undefined;
    let retry: unknown;

    const epochNow = async () => (state ??= await site.getDevice(device)).epoch;
    const loadShare = async (entry: AutoShareEntry) => {
      const shares = await site.listRelatedShares(device, entry.documentId);
      return shares.find((share) => share.publicationId.toLowerCase() === entry.publicationId.toLowerCase());
    };
    const waitJob = async (jobId: string, shareUrl: string) => {
      const deadline = Date.now() + 120_000;
      for (;;) {
        signal.throwIfAborted();
        const job = await site.getJob(device, jobId);
        if (job.state === 'failed') throw new SiteError(job.errorCode);
        if (job.state === 'done') {
          // 单条链接的结果地址必须与原链接完全一致，不能把别的分享当成这次更新。
          if (!('shareUrl' in job) || job.shareUrl !== shareUrl) throw new SiteError('INVALID_RESPONSE');
          return;
        }
        if (Date.now() >= deadline) throw new SiteError('POLL_TIMEOUT');
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
    };

    // 旧站只支持协议 5：整条链接的成员一起更新，无法只替换一篇，也不支持跟随策略。
    const runLegacy = async (entry: AutoShareEntry, flags: AutoShareFlags) => {
      if (!flags.body) return;
      const shares = await site.listDocumentShares(device, entry.documentId);
      const share = shares.find((item) => item.publicationId?.toLowerCase() === entry.publicationId.toLowerCase());
      if (!share) throw new SiteError('SHARE_INACTIVE');
      if (!share.automaticShare) throw new SiteError('SHARE_AUTO_UNAVAILABLE');
      if (!share.membersComplete || !share.members) throw new SiteError('SHARE_MEMBERS_CHANGED');
      if (!share.members.some((member) => wanted.has(member.documentId))) return;
      const epochValue = await epochNow();
      const members = [...share.members].sort((left, right) => left.position - right.position);
      let exportError: unknown;
      const result = await exportSelectedShareDocuments(entry.documentId, entry.notebookId, members,
        share.hasDirectory, transport, '无标题', () => {}, (_, error) => { exportError ??= error; });
      if (!result) throw exportError ?? new SiteError('SHARE_MEMBERS_CHANGED');
      const batch = await prepareShareBatch(result.sources, result.target, device, undefined, undefined,
        share.revisionId, epochValue);
      const latest = await stillEnabled(entry);
      if (!latest?.body) return;
      signal.throwIfAborted();
      await site.submitShare(device, batch);
      await waitJob(batch.jobId, share.shareUrl);
      await report({ kind: 'ok', publicationId: entry.publicationId });
    };

    const pendingForSaved = async (workflow: ShareWorkflow, documentId: string, notebookId: string) => {
      if (!workflow.enabled || workflow.enabledAt === null) return;
      const path = await currentTreePath(transport, documentId, notebookId);
      // 无法确认当前位置时宁可不提示，也不能根据过期路径推断它已进入范围。
      if (!path || !inScope(workflow, path) || isExcluded(workflow, path)) return;
      if (workflow.baselineIds.includes(documentId)) return 'BASELINE_DOCUMENT';
      const at = creationTime(documentId);
      if (at !== undefined && at < workflow.enabledAt) return 'BEFORE_ENABLED';
      return 'MANUAL_INCLUDE_REQUIRED';
    };

    for (const entry of entries) {
      signal.throwIfAborted();
      let flags = await stillEnabled(entry);
      if (!flags) continue;
      let share: WorkflowShare | undefined;
      try {
        share = await loadShare(entry);
      } catch (error) {
        if (isLegacySite(error)) {
          try {
            await runLegacy(entry, flags);
          } catch (legacyError) {
            signal.throwIfAborted();
            await report({ kind: 'failed', publicationId: entry.publicationId, error: legacyError });
            if (isRetryable(legacyError)) retry ??= legacyError;
          }
          continue;
        }
        signal.throwIfAborted();
        await report({ kind: 'failed', publicationId: entry.publicationId, error });
        if (isRetryable(error)) retry ??= error;
        continue;
      }
      if (!share) {
        await report({ kind: 'failed', publicationId: entry.publicationId, error: new SiteError('SHARE_INACTIVE') });
        continue;
      }
      // 成员核对只证明查询恢复，不能把站点上的失败任务算作已发布。
      if (work.reconcile && !share.latestFailure) await report({ kind: 'checked', publicationId: entry.publicationId });

      const actions = new Map<string, DocumentAction>();
      if (flags.follow) {
        // 先按当前范围和成员关系清理旧待确认：排除后代、移出范围、已手动加入的文档不再提示。
        for (const documentId of new Set(previousPending?.(entry.publicationId) ?? [])) {
          if (share.members.some((member) => member.documentId === documentId)) {
            await report({ kind: 'pending-cleared', publicationId: entry.publicationId, documentId });
            continue;
          }
          const path = share.workflow.enabled ? await currentTreePath(transport, documentId, entry.notebookId) : undefined;
          if (!share.workflow.enabled || !path || !inScope(share.workflow, path) || isExcluded(share.workflow, path)) {
            await report({ kind: 'pending-cleared', publicationId: entry.publicationId, documentId });
          }
        }
      }
      if (flags.body) {
        for (const documentId of wanted) {
          if (share.members.some((member) => member.documentId === documentId)) {
            actions.set(documentId, { kind: 'replace' });
          }
        }
      }
      if (flags.follow) {
        for (const creation of work.creations) {
          if (creation.notebookId !== entry.notebookId) continue;
          if (actions.has(creation.documentId)) continue;
          const decision = followDecision(share.workflow, share.members, creation);
          if (decision.action === 'append') {
            actions.set(creation.documentId, { kind: 'append', creation, at: decision.at });
          } else if (decision.action === 'pending') {
            actions.set(creation.documentId, { kind: 'pending', code: decision.code });
          }
        }
        // 保存、移入或来源不明的文档即使已在范围内也绝不自动追加，只列为待确认。
        for (const documentId of wanted) {
          if (actions.has(documentId) || work.creations.some((creation) => creation.documentId === documentId)) continue;
          // 已在线成员即使关闭正文自动更新，也不是“待手动纳入”的新文档。
          if (share.members.some((member) => member.documentId === documentId)) continue;
          const code = await pendingForSaved(share.workflow, documentId, entry.notebookId);
          if (code) actions.set(documentId, { kind: 'pending', code });
        }
      }

      for (const [documentId, action] of actions) {
        signal.throwIfAborted();
        flags = await stillEnabled(entry);
        if (!flags) break;
        if (action.kind === 'pending') {
          if (flags.follow) await report({ kind: 'pending', publicationId: entry.publicationId, documentId, code: action.code });
          continue;
        }
        if (action.kind === 'replace' ? !flags.body : !flags.follow) continue;
        try {
          // 提交前重新读取线上版本和策略；其他设备刚更新过时以新的基线为准，旧页面不能覆盖。
          const latest = await loadShare(entry);
          if (!latest) throw new SiteError('SHARE_INACTIVE');
          let change: ShareChange;
          if (action.kind === 'append') {
            const decision = followDecision(latest.workflow, latest.members, action.creation);
            if (decision.action === 'ignore') continue;
            if (decision.action === 'pending') {
              await report({ kind: 'pending', publicationId: entry.publicationId, documentId, code: decision.code });
              continue;
            }
            // 广播路径必须仍与当前路径一致；移入中断或导出期间移动都不追加。
            if (await currentTreePath(transport, documentId, entry.notebookId) !== action.creation.treePath) {
              await report({ kind: 'pending', publicationId: entry.publicationId, documentId, code: 'MOVE_UNCONFIRMED' });
              continue;
            }
            change = { publicationId: latest.publicationId, action: 'append',
              creation: { at: decision.at, treePath: action.creation.treePath },
              policyVersion: latest.workflow.version };
          } else {
            if (!latest.members.some((member) => member.documentId === documentId)) {
              throw new SiteError('SHARE_MEMBERS_CHANGED');
            }
            change = { publicationId: latest.publicationId, action: 'replace' };
          }
          // 新站只导出这一篇；服务端继承其他成员和线上资源。
          // 在读取源稿之前取得检查序号，避免给暂停前的内容补盖恢复后的序号。
          const epoch = await epochNow();
          const source = await exportDocument(documentId, entry.notebookId, transport, false, '无标题');
          signal.throwIfAborted();
          if (action.kind === 'append') {
            if (await currentTreePath(transport, documentId, entry.notebookId) !== action.creation.treePath) {
              await report({ kind: 'pending', publicationId: entry.publicationId, documentId, code: 'MOVE_UNCONFIRMED' });
              continue;
            }
          }
          const latestFlags = await stillEnabled(entry);
          if (!latestFlags || (action.kind === 'replace' ? !latestFlags.body : !latestFlags.follow)) continue;
          // 追加在提交前再核对一次路径；移动中断时宁可待确认，也不把旧路径追加进链接。
          if (action.kind === 'append' &&
              await currentTreePath(transport, documentId, entry.notebookId) !== action.creation.treePath) {
            await report({ kind: 'pending', publicationId: entry.publicationId, documentId, code: 'MOVE_UNCONFIRMED' });
            continue;
          }
          const batch = await prepareShareChange(source, device, latest.revisionId, epoch, change);
          const finalFlags = await stillEnabled(entry);
          signal.throwIfAborted();
          if (action.kind === 'append') {
            if (!finalFlags?.follow || !work.creations.includes(action.creation)) continue;
          } else if (!finalFlags?.body) continue;
          await site.submitShare(device, batch, { protectionVersion: state?.protectionVersion });
          await waitJob(batch.jobId, latest.shareUrl);
          await report({ kind: 'ok', publicationId: entry.publicationId, documentId });
        } catch (error) {
          signal.throwIfAborted();
          await report({ kind: 'failed', publicationId: entry.publicationId, documentId, error });
          if (isRetryable(error)) retry ??= error;
        }
      }
    }
    if (retry) throw retry;
  };
}
