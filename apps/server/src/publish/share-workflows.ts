import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { documentIdSchema } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';
import { authenticateDevice } from '../http/device-auth.js';
import { shareOriginOf } from '../share-links.js';
import { describeShareMembers, readShareMembers, readShareMembersBatch } from './auto-share.js';

const MAX_REMARK = 200;
const MAX_EXCLUDED_IDS = 2_000;
const MAX_BASELINE_IDS = 10_000;
// 一次最多返回的相关链接；个人站点链接量小，超出时按最近更新截断。
const MAX_RELATED_SHARES = 500;
const DESTINATION_PAGE_SIZE = 50;
// 内部文档树路径只含思源文档 ID，与发布清单的 treePath 同一格式。
const treePathPattern = /^(?:\/\d{14}-[a-z0-9]{7})+$/;
const publicationIdSchema = z.string().uuid().transform((value) => value.toLowerCase());
const documentIdList = (max: number) => z.array(documentIdSchema).max(max)
  .refine((ids) => new Set(ids).size === ids.length, '文档 ID 不能重复');

type WorkflowScope = 'tree' | 'notebook';
type Visibility = 'link' | 'public' | 'password';

export type ShareWorkflow = {
  enabled: boolean;
  scope: WorkflowScope;
  rootPath: string | null;
  enabledAt: number | null;
  version: number;
  excludedIds: string[];
  baselineIds: string[];
};

type WorkflowRow = {
  enabled: number;
  scope: WorkflowScope | null;
  rootPath: string | null;
  enabledAt: number | null;
  version: number;
  excludedIdsJson: string;
  baselineIdsJson: string;
  remark: string;
  updatedAt: number;
};

/** 读取持久化的 ID 列表；损坏或超限时返回 undefined，调用方按未启用处理，绝不放宽基线。 */
function readIdList(json: string, max: number): string[] | undefined {
  try {
    const parsed = z.array(documentIdSchema).max(max)
      .refine((ids) => new Set(ids).size === ids.length).safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** 对外展示用；损坏的策略记录降级为未启用，避免把残缺基线当成可自动纳入的范围。 */
function workflowView(row: WorkflowRow | undefined): ShareWorkflow {
  if (!row) {
    return { enabled: false, scope: 'tree', rootPath: null, enabledAt: null, version: 0, excludedIds: [], baselineIds: [] };
  }
  const excludedIds = readIdList(row.excludedIdsJson, MAX_EXCLUDED_IDS);
  const baselineIds = readIdList(row.baselineIdsJson, MAX_BASELINE_IDS);
  const rootValid = row.scope === 'tree'
    ? row.rootPath !== null && treePathPattern.test(row.rootPath)
    : row.scope === 'notebook' && row.rootPath === '/';
  const enabled = row.enabled === 1 && row.enabledAt !== null && rootValid &&
    excludedIds !== undefined && baselineIds !== undefined;
  return {
    // scope 未显式选择时按最窄的 tree 展示，停用状态不会据此扩大范围。
    enabled, scope: row.scope ?? 'tree', rootPath: row.rootPath,
    enabledAt: enabled ? row.enabledAt : null, version: row.version,
    excludedIds: excludedIds ?? [], baselineIds: baselineIds ?? [],
  };
}

function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ code, message, data: null, requestId: request.id });
}

function requireDevice(db: AppDatabase, request: FastifyRequest, reply: FastifyReply) {
  reply.header('cache-control', 'no-store');
  const auth = authenticateDevice(db, request.headers.authorization);
  if (auth.status === 'authenticated') return auth.device.id;
  const revoked = auth.status === 'revoked';
  reply.code(401).send({ code: revoked ? 'DEVICE_REVOKED' : 'AUTH_REQUIRED',
    message: revoked ? '设备授权已撤销。' : '请提供有效的设备令牌。', data: null, requestId: request.id });
  return undefined;
}

type TargetRow = {
  rootDocumentId: string;
  notebookId: string;
  revisionId: string | null;
  revisionState: string | null;
  rootTitle: string | null;
  directoryCount: number | null;
  revokedAt: number | null;
  burnedAt: number | null;
  expiresAt: number | null;
};

type RelatedRow = {
  publicationId: string;
  rootDocumentId: string;
  notebookId: string;
  revisionId: string;
  rootTitle: string;
  updatedAt: number;
  directoryCount: number | null;
  shortId: string;
  visibility: Visibility;
  workflowEnabled: number | null;
  workflowScope: WorkflowScope | null;
  workflowRootPath: string | null;
  workflowEnabledAt: number | null;
  workflowVersion: number | null;
  workflowExcludedIds: string | null;
  workflowBaselineIds: string | null;
  workflowRemark: string | null;
};

const workflowPatchSchema = z.object({
  baseRevisionId: z.string().uuid(),
  version: z.number().int().nonnegative().safe(),
  remark: z.string().trim().max(MAX_REMARK).optional(),
  enabled: z.boolean().optional(),
  scope: z.enum(['tree', 'notebook']).optional(),
  rootPath: z.string().max(1024).nullable().optional(),
  excludedIds: documentIdList(MAX_EXCLUDED_IDS).optional(),
  baselineIds: documentIdList(MAX_BASELINE_IDS).optional(),
}).strict().refine((value) => Object.keys(value).some((key) => key !== 'baseRevisionId' && key !== 'version'), {
  message: '没有可修改的字段。',
});

/** 发布任务判断能否自动纳入新文档的只读守卫；返回稳定错误码，未通过时绝不写线上内容。 */
export type FollowAppendInput = {
  publicationId: string;
  notebookId: string;
  documentId: string;
  treePath: string;
  /** 文档创建时间（或最早可确认的事件时间）；早于开启时间的文档仍需作者手动纳入。 */
  at: number;
  policyVersion: number;
};

/** 核对手动新增的成员；旧客户端和已经打开的核对页也须遵守链接的最新排除设置。 */
export function checkManualShareExclusions(db: AppDatabase, revisionId: string, members: readonly { documentId: string; treePath?: string | undefined }[]) {
  const row = db.prepare(`SELECT w.excluded_ids_json AS excludedIds FROM revisions r
    JOIN share_workflows w ON w.publication_id = r.publication_id
    WHERE r.id = ? AND w.enabled = 1`).get(revisionId) as { excludedIds: string } | undefined;
  if (!row) return true;
  const ids = readIdList(row.excludedIds, MAX_EXCLUDED_IDS);
  if (!ids) return false;
  if (!ids.length) return true;
  const excluded = new Set(ids);
  const online = db.prepare(`SELECT p.document_id FROM publications p WHERE p.current_revision_id = ?
    UNION SELECT document_id FROM share_revision_documents WHERE revision_id = ?`).pluck().all(revisionId, revisionId);
  const existing = new Set(online);
  // 排除不会撤下已经公开的正文；只拦住试图新加入排除分支的成员。
  return members.every((doc) => existing.has(doc.documentId) ||
    ![doc.documentId, ...(doc.treePath ?? '').split('/')].some((id) => excluded.has(id)));
}

export function checkFollowAppend(db: AppDatabase, input: FollowAppendInput): string | undefined {
  const now = Date.now();
  const row = db.prepare(`SELECT p.document_id AS rootDocumentId, d.notebook_id AS notebookId,
      p.current_revision_id AS currentRevisionId, r.state AS revisionState,
      s.revoked_at AS revokedAt, s.burned_at AS burnedAt, s.expires_at AS expiresAt,
      w.enabled, w.scope, w.root_path AS rootPath, w.enabled_at AS enabledAt, w.version,
      w.excluded_ids_json AS excludedIdsJson, w.baseline_ids_json AS baselineIdsJson
    FROM publications p
    JOIN documents d ON d.id = p.document_id
    JOIN shares s ON s.publication_id = p.id
    LEFT JOIN revisions r ON r.id = p.current_revision_id
    LEFT JOIN share_workflows w ON w.publication_id = p.id
    WHERE p.id = ? AND p.kind = 'share'`).get(input.publicationId) as {
      rootDocumentId: string; notebookId: string; currentRevisionId: string | null; revisionState: string | null;
      revokedAt: number | null; burnedAt: number | null;
      expiresAt: number | null; enabled: number | null; scope: WorkflowScope | null; rootPath: string | null;
      enabledAt: number | null; version: number | null; excludedIdsJson: string | null; baselineIdsJson: string | null;
    } | undefined;
  if (!row) return 'NOT_FOUND';
  // 失效一律按服务端当前时间判断；input.at 只用来确认文档是否在开启前就存在，不能让它延长链接寿命。
  if (row.revokedAt !== null || row.burnedAt !== null ||
      (row.expiresAt !== null && row.expiresAt <= now)) return 'SHARE_INACTIVE';
  // 当前指针必须仍指向可用版本；否则线上清单未知，不能按旧策略追加。
  if (!row.currentRevisionId || row.revisionState !== 'active') return 'SHARE_INACTIVE';
  if (row.enabled !== 1 || row.enabledAt === null || row.scope === null) return 'WORKFLOW_DISABLED';
  if (row.notebookId !== input.notebookId) return 'SCOPE_MISMATCH';
  if (row.version !== input.policyVersion) return 'POLICY_VERSION_MISMATCH';
  if (!treePathPattern.test(input.treePath) || !input.treePath.endsWith(`/${input.documentId}`)) {
    return 'TREE_PATH_INVALID';
  }
  if (row.scope === 'tree') {
    if (!row.rootPath || !treePathPattern.test(row.rootPath)) return 'SCOPE_UNVERIFIED';
    if (input.treePath !== row.rootPath && !input.treePath.startsWith(`${row.rootPath}/`)) return 'SCOPE_MISMATCH';
  } else if (row.rootPath !== '/') {
    return 'SCOPE_UNVERIFIED';
  }
  const excludedIds = readIdList(row.excludedIdsJson ?? '', MAX_EXCLUDED_IDS);
  const baselineIds = readIdList(row.baselineIdsJson ?? '', MAX_BASELINE_IDS);
  if (excludedIds === undefined || baselineIds === undefined) return 'POLICY_INVALID';
  // 树路径只含文档 ID，按段比较祖先即「排除整支及未来子孙」。
  const excluded = new Set(excludedIds);
  if (input.treePath.slice(1).split('/').some((id) => excluded.has(id))) return 'EXCLUDED';
  // 开启时已在树内的文档永久需要手动纳入；普通保存不能把它们带进公开范围。
  if (baselineIds.includes(input.documentId)) return 'BASELINE_DOCUMENT';
  if (input.at < row.enabledAt) return 'BEFORE_ENABLED';
  const included = db.prepare(`SELECT 1 FROM publications p
    LEFT JOIN revisions r ON r.id = p.current_revision_id AND r.state = 'active'
    WHERE p.id = ? AND p.kind = 'share' AND (p.document_id = ? OR (r.id IS NOT NULL AND EXISTS (
      SELECT 1 FROM share_revision_documents sd WHERE sd.revision_id = r.id AND sd.document_id = ?)))`)
    .get(input.publicationId, input.documentId, input.documentId);
  if (included) return 'ALREADY_INCLUDED';
  return undefined;
}

/**
 * 注册作者设备端的相关分享与跟随策略接口。
 * 备注名只随设备接口返回，读者页和 meta 完全不读取这张表。
 */
export function registerShareWorkflowRoutes(app: FastifyInstance, db: AppDatabase, shareUrl: string | undefined) {
  // 用根文档和目录成员两条索引缩小范围。候选可以重复或过时，最终仍须核对当前版本、权限和成员。
  const candidates = db.prepare(`SELECT id FROM publications WHERE document_id = ? AND kind = 'share'
    UNION ALL SELECT r.publication_id FROM share_revision_documents m JOIN revisions r ON r.id = m.revision_id
      WHERE m.document_id = ? AND r.state = 'active' LIMIT ${DESTINATION_PAGE_SIZE + 1}`).pluck();
  function prepareShareList(query: string, order: string) {
    const scoped = db.prepare(`${query} AND p.id IN (SELECT value FROM json_each(@ids)) ${order}`);
    const unscoped = db.prepare(`${query} ${order}`);
    return (params: { documentId: string; now: number; after?: string }, selected?: string) => {
      const ids = selected ? [selected] : candidates.all(params.documentId, params.documentId);
      if (!ids.length) return [];
      // 超过一页时让原查询在完整范围内排序和分页，不能把预查上限当成实际结果上限。
      if (ids.length > DESTINATION_PAGE_SIZE) return unscoped.all(params);
      return scoped.all({ ...params, ids: JSON.stringify(ids) });
    };
  }

  const relatedShares = prepareShareList(`SELECT p.id AS publicationId, p.document_id AS rootDocumentId,
      d.notebook_id AS notebookId, r.id AS revisionId, r.title AS rootTitle, r.created_at AS updatedAt,
      r.share_directory_count AS directoryCount, s.short_id AS shortId, s.visibility,
      w.enabled AS workflowEnabled, w.scope AS workflowScope, w.root_path AS workflowRootPath,
      w.enabled_at AS workflowEnabledAt, w.version AS workflowVersion,
      w.excluded_ids_json AS workflowExcludedIds, w.baseline_ids_json AS workflowBaselineIds,
      w.remark AS workflowRemark
    FROM publications p
    JOIN shares s ON s.publication_id = p.id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    JOIN documents d ON d.id = p.document_id
    LEFT JOIN share_workflows w ON w.publication_id = p.id
    WHERE p.kind = 'share' AND r.state = 'active'
      AND s.revoked_at IS NULL AND s.burned_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > @now)
      AND (p.document_id = @documentId OR EXISTS (
        SELECT 1 FROM share_revision_documents sd WHERE sd.revision_id = r.id AND sd.document_id = @documentId))`,
    `ORDER BY r.created_at DESC, p.id LIMIT ${MAX_RELATED_SHARES}`);

  // 先按索引定位每条链接最后入队的任务，再判断失败。不能遍历所有历史或跳过后来的成功任务。
  const latestJobs = db.prepare(`SELECT j.publication_id AS publicationId, j.id AS jobId, j.error_code AS code,
      j.error_message AS message, j.updated_at AS occurredAt, j.document_id AS documentId
    FROM json_each(?) target CROSS JOIN publish_jobs j ON j.rowid = (
      SELECT rowid FROM publish_jobs WHERE publication_id = target.value ORDER BY created_at DESC, rowid DESC LIMIT 1)
    WHERE j.state IN ('failed','interrupted') AND j.error_code IS NOT NULL AND j.error_code <> '' AND j.updated_at <= ?`);
  const latestFailures = (rows: { publicationId: string }[], now: number) => {
    const failures = new Map<string, { jobId: string; code: string; message: string; occurredAt: number; documentId?: string }>();
    if (!rows.length) return failures;
    const jobs = latestJobs.all(JSON.stringify(rows.map(row => row.publicationId)), now) as Array<{
      publicationId: string; jobId: string; code: string; message: string | null; occurredAt: number; documentId: string | null }>;
    for (const job of jobs) {
      // 入队时只有单篇任务能确认文档身份，不能从目录或基线猜测。
      const documentId = documentIdSchema.safeParse(job.documentId);
      failures.set(job.publicationId, { jobId: job.jobId, code: job.code, message: (job.message ?? '').slice(0, 500),
        occurredAt: job.occurredAt, ...(documentId.success ? { documentId: documentId.data } : {}) });
    }
    return failures;
  };

  const target = db.prepare(`SELECT p.document_id AS rootDocumentId, d.notebook_id AS notebookId,
      p.current_revision_id AS revisionId, r.state AS revisionState, r.title AS rootTitle,
      r.share_directory_count AS directoryCount, s.revoked_at AS revokedAt, s.burned_at AS burnedAt,
      s.expires_at AS expiresAt
    FROM publications p
    JOIN shares s ON s.publication_id = p.id
    JOIN documents d ON d.id = p.document_id
    LEFT JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    WHERE p.id = ? AND p.kind = 'share'`);
  const workflowRow = db.prepare(`SELECT enabled, scope, root_path AS rootPath, enabled_at AS enabledAt, version,
      excluded_ids_json AS excludedIdsJson, baseline_ids_json AS baselineIdsJson, remark, updated_at AS updatedAt
    FROM share_workflows WHERE publication_id = ?`);
  const rootTreePath = db.prepare(`SELECT tree_path AS treePath FROM share_revision_documents
    WHERE revision_id = ? AND document_id = ?`);
  const memberPaths = db.prepare(`SELECT document_id AS documentId, tree_path AS treePath
    FROM share_revision_documents WHERE revision_id = ?`);
  // 版本条件和当前线上版本同时约束插入与更新：并发写入时，只有持有最新策略版本且链接未换版的请求能生效。
  const saveWorkflow = db.prepare(`INSERT INTO share_workflows
      (publication_id, enabled, scope, root_path, enabled_at, version,
        excluded_ids_json, baseline_ids_json, remark, updated_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM publications p WHERE p.id = ? AND p.current_revision_id = ?)
    ON CONFLICT(publication_id) DO UPDATE SET
      enabled = excluded.enabled, scope = excluded.scope, root_path = excluded.root_path,
      enabled_at = excluded.enabled_at, version = excluded.version,
      excluded_ids_json = excluded.excluded_ids_json, baseline_ids_json = excluded.baseline_ids_json,
      remark = excluded.remark, updated_at = excluded.updated_at
    WHERE share_workflows.version = ? AND EXISTS (SELECT 1 FROM publications p
      WHERE p.id = share_workflows.publication_id AND p.current_revision_id = ?)`);

  // 关窗后按「去向 + 本篇」恢复上下文，不依赖最近 200 条已发布记录，也不在本机保存私有标题。
  const taskTarget = db.prepare(`SELECT p.id AS publicationId, COALESCE(po.notebook_id,d.notebook_id) AS notebookId,
      COALESCE(sd.title,r.title) AS title, COALESCE(w.remark,'') AS remark
    FROM publications p JOIN revisions r ON r.id = p.current_revision_id AND r.state = 'active'
    JOIN documents d ON d.id = p.document_id LEFT JOIN posts po ON po.publication_id = p.id
    LEFT JOIN shares s ON s.publication_id = p.id LEFT JOIN share_workflows w ON w.publication_id = p.id
    LEFT JOIN share_revision_documents sd ON sd.revision_id = r.id AND sd.document_id = ?
    WHERE p.id = ? AND (sd.document_id IS NOT NULL OR p.document_id = ?) AND
      ((p.kind = 'post' AND po.status = 'active' AND r.has_body = 1) OR
       (s.publication_id IS NOT NULL AND s.revoked_at IS NULL AND s.burned_at IS NULL
        AND (s.expires_at IS NULL OR s.expires_at > ?)))`);
  const taskInput = z.array(z.object({ publicationId: publicationIdSchema, documentId: documentIdSchema })).max(100);
  app.post('/api/device/task-targets', { bodyLimit: 16384 }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!requireDevice(db, request, reply)) return;
    const input = taskInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '任务范围无效。');
    const now = Date.now();
    const targets = input.data.map(({ documentId, publicationId }) => taskTarget.get(documentId, publicationId, documentId, now) ?? null);
    return { code: 0, message: '', requestId: request.id, data: { targets } };
  });
  // 首屏只返回当前成员，详情点击时再对整套成员与跟随策略进行完整校验。
  const summaries = prepareShareList(`SELECT p.id AS publicationId, p.document_id AS rootDocumentId, d.notebook_id AS notebookId,
      r.id AS revisionId, r.title AS rootTitle, r.created_at AS updatedAt, s.visibility,
      (SELECT paused FROM history_pauses WHERE scope = p.id) AS historyPaused,
      CASE WHEN sd.document_id IS NULL THEN r.created_at ELSE sd.changed_at END AS memberUpdatedAt,
      COALESCE(sd.position, 0) AS position, COALESCE(NULLIF(r.share_directory_count, 0), 1) AS memberCount,
      s.burn_after_read AS burnAfterRead, '/p/' || s.short_id AS shareUrl, COALESCE(w.remark, '') AS remark
    FROM publications p JOIN documents d ON d.id = p.document_id
    JOIN shares s ON s.publication_id = p.id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    LEFT JOIN share_workflows w ON w.publication_id = p.id
    LEFT JOIN share_revision_documents sd ON sd.revision_id = r.id AND sd.document_id = @documentId
    WHERE p.kind = 'share' AND r.state = 'active' AND s.revoked_at IS NULL AND s.burned_at IS NULL
      AND (s.expires_at IS NULL OR s.expires_at > @now) AND p.id > @after
      AND ((r.share_directory_count = 0 AND p.document_id = @documentId) OR
        (sd.document_id IS NOT NULL AND r.share_directory_count =
          (SELECT COUNT(*) FROM share_revision_documents WHERE revision_id = r.id)))`,
    `ORDER BY p.id LIMIT ${DESTINATION_PAGE_SIZE + 1}`);
  app.get<{ Params: { documentId: string }; Querystring: { after?: string } }>('/api/device/destinations/:documentId', async (request, reply) => {
    if (!requireDevice(db, request, reply)) return;
    const id = documentIdSchema.safeParse(request.params.documentId);
    const after = publicationIdSchema.optional().safeParse(request.query.after);
    if (!id.success || !after.success) return fail(request, reply, 400, 'BAD_REQUEST', '文档或翻页位置无效。');
    const now = Date.now();
    const rows = summaries({ documentId: id.data, now, after: after.data ?? '' }) as Array<{
      publicationId: string; burnAfterRead: number; historyPaused: number | null }>;
    const visibleRows = rows.slice(0, DESTINATION_PAGE_SIZE);
    const failures = latestFailures(visibleRows, now);
    const shares = visibleRows.map(row => ({ ...row, burnAfterRead: !!row.burnAfterRead,
      historyPaused: !!row.historyPaused,
      latestFailure: failures.get(row.publicationId) ?? null }));
    return { code: 0, message: '', requestId: request.id, data: { shares, shareOrigin: shareOriginOf(shareUrl),
      next: rows.length > DESTINATION_PAGE_SIZE ? shares.at(-1)!.publicationId : null, verifiedAt: Date.now() } };
  });

  app.get<{ Params: { documentId: string }; Querystring: { publicationId?: string } }>('/api/device/related-shares/:documentId', async (request, reply) => {
    if (!requireDevice(db, request, reply)) return;
    const parsed = documentIdSchema.safeParse(request.params.documentId);
    if (!parsed.success) return fail(request, reply, 400, 'BAD_REQUEST', '文档 ID 无效。');
    const selected = publicationIdSchema.optional().safeParse(request.query.publicationId);
    if (!selected.success) return fail(request, reply, 400, 'BAD_REQUEST', '分享标识无效。');
    const now = Date.now();
    const rows = relatedShares({ documentId: parsed.data, now }, selected.data) as RelatedRow[];
    const membersByRevision = readShareMembersBatch(db, rows.map(row => row.revisionId));
    const failures = latestFailures(rows, now);
    // 同一条链接可能同时命中「根直接」和「目录成员」两个条件；按 publication 去重，避免列表重复。
    const seen = new Set<string>();
    const shares = rows.flatMap((row) => {
      if (seen.has(row.publicationId)) return [];
      const members = describeShareMembers(membersByRevision.get(row.revisionId) ?? [],
        row.rootDocumentId, row.rootTitle, row.directoryCount);
      // 成员残缺时无法断言链接包含哪些文档，宁可不出现在列表里，也不返回猜测的范围。
      if (!members.membersComplete || !members.members.some((member) => member.documentId === parsed.data)) return [];
      // 只核对成员身份与路径格式/唯一性；整本分享允许成员分布在多个顶层目录，不能要求都在 root 子树下。
      const memberIds = new Set(members.members.map((member) => member.documentId));
      const pathsValid = memberIds.size === members.members.length && members.members.every((member) =>
        member.treePath === null
          ? !members.hasDirectory
          : members.hasDirectory && treePathPattern.test(member.treePath) &&
            member.treePath.endsWith(`/${member.documentId}`));
      if (!pathsValid) return [];
      seen.add(row.publicationId);
      return [{
        publicationId: row.publicationId,
        revisionId: row.revisionId,
        rootDocumentId: row.rootDocumentId,
        notebookId: row.notebookId,
        rootTitle: row.rootTitle,
        remark: row.workflowRemark ?? '',
        updatedAt: row.updatedAt,
        visibility: row.visibility,
        shareUrl: `/p/${row.shortId}`,
        hasDirectory: members.hasDirectory,
        members: members.members,
        membersComplete: true,
        workflow: workflowView(row.workflowEnabled === null ? undefined : {
          enabled: row.workflowEnabled,
          scope: row.workflowScope,
          rootPath: row.workflowRootPath,
          enabledAt: row.workflowEnabledAt,
          version: row.workflowVersion ?? 0,
          excludedIdsJson: row.workflowExcludedIds ?? '[]',
          baselineIdsJson: row.workflowBaselineIds ?? '[]',
          remark: row.workflowRemark ?? '',
          updatedAt: row.updatedAt,
        }),
        latestFailure: failures.get(row.publicationId) ?? null,
      }];
    });
    // 分享域名与记录、分享列表一致，由插件据此还原完整地址。
    return { code: 0, message: '', data: { shares, shareOrigin: shareOriginOf(shareUrl) }, requestId: request.id };
  });

  app.patch<{ Params: { publicationId: string } }>('/api/device/share-workflows/:publicationId',
    { bodyLimit: 512 * 1024 }, async (request, reply) => {
      if (!requireDevice(db, request, reply)) return;
      const id = publicationIdSchema.safeParse(request.params.publicationId);
      if (!id.success) return fail(request, reply, 404, 'NOT_FOUND', '找不到该分享。');
      const input = workflowPatchSchema.safeParse(request.body);
      if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '跟随设置格式无效。');
      const share = target.get(id.data) as TargetRow | undefined;
      if (!share) return fail(request, reply, 404, 'NOT_FOUND', '找不到该分享。');
      const now = Date.now();
      // 撤销、焚毁或过期的链接不再更新跟随策略；备注也随之冻结，待链接恢复后再改。
      if (share.revokedAt !== null || share.burnedAt !== null ||
          (share.expiresAt !== null && share.expiresAt <= now)) {
        return fail(request, reply, 409, 'SHARE_INACTIVE', '这条分享已不可更新，请重新选择链接。');
      }
      if (!share.revisionId || share.revisionState !== 'active') {
        return fail(request, reply, 409, 'SHARE_METADATA_INCOMPLETE', '这条链接的成员信息不完整，请先更新一次链接。');
      }
      // 本请求内不再异步等待，局部变量固定住当前线上版本，后续核对与响应都只认这一版。
      const revisionId = share.revisionId;
      const existing = workflowRow.get(id.data) as WorkflowRow | undefined;
      const current = workflowView(existing);
      // 先核对策略版本和线上版本，避免把旧页面上的勾选覆盖到后来提交的链接。
      if ((existing?.version ?? 0) !== input.data.version) {
        return fail(request, reply, 409, 'SHARE_WORKFLOW_VERSION_CONFLICT', '链接设置已在其他设备更新，请刷新后重试。');
      }
      if (input.data.baseRevisionId.toLowerCase() !== revisionId.toLowerCase()) {
        return fail(request, reply, 409, 'BASE_CONFLICT', '链接内容已被更新，请刷新后重试。');
      }
      const members = readShareMembers(db, revisionId, share.rootDocumentId, share.rootTitle ?? '',
        share.directoryCount);
      if (!members.membersComplete) {
        return fail(request, reply, 409, 'SHARE_METADATA_INCOMPLETE', '这条链接的成员信息不完整，请先更新一次链接。');
      }

      const enabled = input.data.enabled ?? current.enabled;
      const enabling = enabled && !current.enabled;
      const disabling = !enabled && current.enabled;
      const scopeChanged = input.data.scope !== undefined && input.data.scope !== current.scope;
      const rootChanged = input.data.rootPath !== undefined && input.data.rootPath !== current.rootPath;

      const scope: WorkflowScope | null = input.data.scope ?? (existing?.scope ?? null);
      if (enabled && scope === null) {
        return fail(request, reply, 400, 'WORKFLOW_SCOPE_REQUIRED', '请先选择跟随范围（目录或整个笔记本）。');
      }
      let rootPath: string | null = input.data.rootPath !== undefined ? input.data.rootPath : current.rootPath;
      if (enabled) {
        if (scope === 'notebook') {
          // 整本跟随没有目录路径可验证，固定用 '/'，不接受其它值来暗示更大范围。
          if (input.data.rootPath !== undefined && input.data.rootPath !== null && input.data.rootPath !== '/') {
            return fail(request, reply, 400, 'WORKFLOW_ROOT_INVALID', '整本跟随的范围路径只能是根路径。');
          }
          rootPath = '/';
        } else {
          if (rootPath === null || !treePathPattern.test(rootPath) || !rootPath.endsWith(`/${share.rootDocumentId}`)) {
            return fail(request, reply, 400, 'WORKFLOW_ROOT_REQUIRED', '请选择要跟随的目录。');
          }
          // 目录链接可从当前版本核对根路径；对不上说明页面选择已过期，不能悄悄换成更大的范围。
          const storedRoot = rootTreePath.get(revisionId, share.rootDocumentId) as { treePath: string } | undefined;
          if (storedRoot?.treePath && storedRoot.treePath !== rootPath) {
            return fail(request, reply, 400, 'WORKFLOW_ROOT_MISMATCH', '所选目录与链接的最新内容不一致，请重新选择。');
          }
        }
      }

      const excludedIds = (input.data.excludedIds ?? current.excludedIds).slice().sort();
      if (excludedIds.includes(share.rootDocumentId)) {
        return fail(request, reply, 400, 'WORKFLOW_ROOT_EXCLUDED', '根文档不能排除。');
      }
      // 已知成员的路径可用于核对排除项确实在范围内；尚未收录的新目录只能依赖插件选择。
      if (enabled && scope === 'tree') {
        const paths = new Map((memberPaths.all(revisionId) as Array<{ documentId: string; treePath: string }>)
          .map((row) => [row.documentId, row.treePath]));
        for (const excludedId of excludedIds) {
          const path = paths.get(excludedId);
          if (path !== undefined && path !== rootPath && !path.startsWith(`${rootPath}/`)) {
            return fail(request, reply, 400, 'WORKFLOW_ROOT_MISMATCH', '排除范围超出了这条链接的跟随目录。');
          }
        }
      }

      let baselineIds = current.baselineIds;
      // 撤掉原有排除项等于把已有文档重新纳入，按扩大处理：必须重新记录当时的完整树快照。
      // 新增排除只会缩小范围，沿用原基线即可。
      const removingExclusions = current.enabled &&
        current.excludedIds.some((id) => !excludedIds.includes(id));
      const widening = enabling || (current.enabled && (scopeChanged || rootChanged || removingExclusions));
      if (widening) {
        if (input.data.baselineIds === undefined) {
          return fail(request, reply, 400, 'WORKFLOW_BASELINE_REQUIRED', '首次开启或扩大范围时需要确认目录内的全部文档。');
        }
        baselineIds = input.data.baselineIds.slice().sort();
        // 线上已有成员必须进入基线，否则它们会在下一次普通保存时被误当成新文档自动纳入。
        if (!baselineIds.includes(share.rootDocumentId) ||
            members.members.some((member) => !baselineIds.includes(member.documentId)) ||
            excludedIds.some((excludedId) => !baselineIds.includes(excludedId))) {
          return fail(request, reply, 400, 'WORKFLOW_BASELINE_INCOMPLETE', '目录清单不完整，请重新读取目录后再试。');
        }
      } else if (input.data.baselineIds !== undefined) {
        return fail(request, reply, 400, 'BAD_REQUEST', '跟随基线只在开启或扩大范围时更新。');
      }

      const enabledAt = widening ? now : disabling ? null : current.enabledAt;
      // 每次成功写入都提升版本：备注也是配置的一部分，旧页面不能用过期版本覆盖后来保存的修改。
      const nextVersion = (existing?.version ?? 0) + 1;
      const remark = input.data.remark ?? existing?.remark ?? '';
      // shortcut: 版本与当前指针都在写入条件里复核，单进程无需额外锁；多实例部署仍应放进同一事务。
      const saved = saveWorkflow.run(id.data, enabled ? 1 : 0, scope, enabled ? rootPath : (existing?.rootPath ?? rootPath),
        enabledAt, nextVersion, JSON.stringify(excludedIds), JSON.stringify(baselineIds), remark, now,
        id.data, revisionId, input.data.version, revisionId);
      if (!saved.changes) {
        // 写入被拒时区分“策略版本被抢先”与“链接已换版”，返回能定位的冲突原因。
        const still = db.prepare('SELECT current_revision_id AS revisionId FROM publications WHERE id = ?')
          .get(id.data) as { revisionId: string | null } | undefined;
        if (still?.revisionId !== revisionId) {
          return fail(request, reply, 409, 'BASE_CONFLICT', '链接内容已被更新，请刷新后重试。');
        }
        return fail(request, reply, 409, 'SHARE_WORKFLOW_VERSION_CONFLICT', '链接设置已在其他设备更新，请刷新后重试。');
      }
      return { code: 0, message: '', data: {
        publicationId: id.data,
        revisionId,
        rootDocumentId: share.rootDocumentId,
        remark,
        updatedAt: now,
        workflow: {
          enabled, scope: scope ?? 'tree', rootPath, enabledAt, version: nextVersion, excludedIds, baselineIds,
        } satisfies ShareWorkflow,
      }, requestId: request.id };
    });
}
