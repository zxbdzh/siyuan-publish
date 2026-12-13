import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AUTO_SHARE_PROTOCOL_VERSION, isAutomaticPostProtocol, documentIdSchema, publishManifestSchema, sharePasswordSchema, type ManifestDocument } from '@siyuan-publish/shared';
import { checkProtection, protectionMessages } from './document-protection.js';
import { markMemberChanges } from './share-members.js';
import { checkAutoPost } from './auto-post.js';
import { checkAutoShare, readShareMembers } from './auto-share.js';
import { checkShareChange, getShareChangeTarget, shareChangeErrorMessage } from './share-change.js';
import { checkManualShareExclusions } from './share-workflows.js';
import { copyShareDynamicScopes, saveDynamicScope, saveShareDynamicScopes } from './dynamic-scope.js';
import { renderDynamicSnapshots, saveAvSnapshots } from './dynamic-snapshots.js';
import { createAssetStore } from '../asset-store.js';
import type { AppDatabase } from '../db.js';
import { authenticateDevice } from '../http/device-auth.js';
import { hashSharePassword } from '../http/publish-upload.js';
import { rewriteDocumentLinks } from './html-link-rewriter.js';
import { blogBodyMetadata } from './blog-metadata.js';
import { readableBlogPost } from './blog-discovery.js';
import { BURN_SESSION_MS } from './burn.js';
import { snapshotBlog } from './blog-history.js';
import { isPostInScope, postRevisionDigest } from './post-diff.js';
import { freeSpace, pruneFailedUploads, pruneHistory, type RetentionOptions } from './retention.js';
import { removeSearchIndex, saveSearchIndex } from '../search/index.js';
import { removeInteractions, saveInteractions } from '../interactions.js';
import { shareOriginOf } from '../share-links.js';

type QueuedJob = { id: string; deviceId: string; deviceEpoch: number; digest: string; payloadPath: string };
type CurrentShare = { publicationId: string; revisionId: string; digest: string; seq: number };
type CurrentPost = { publicationId: string; alias: string; status: 'active' | 'withdrawn' | 'draft';
  revisionId: string | null; digest: string | null; seq: number | null; sourceUpdatedAt: number | null;
  titleImage: string | null };

export function registerShareJobs(app: FastifyInstance, db: AppDatabase, dataDir: string,
  shareUrl: string | undefined, retention: RetentionOptions) {
  const store = createAssetStore(db, dataDir);
  const next = db.prepare(`SELECT id, device_id AS deviceId, device_epoch AS deviceEpoch, digest, payload_path AS payloadPath
    FROM publish_jobs WHERE state = 'queued' ORDER BY created_at, rowid LIMIT 1`);
  const claim = db.prepare(`UPDATE publish_jobs SET state = 'running', attempts = attempts + 1, updated_at = ?
    WHERE id = ? AND state = 'queued'`);
  const enabledDevice = db.prepare('SELECT 1 FROM devices WHERE id = ? AND revoked_at IS NULL');
  const siteEpoch = db.prepare('SELECT epoch FROM publish_state WHERE id = 1').pluck();
  const epochOf = () => (siteEpoch.get() as number | undefined) ?? 0;
  const currentShare = db.prepare(`SELECT p.id AS publicationId, r.id AS revisionId, r.digest, r.seq
    FROM revisions base JOIN publications p ON p.id = base.publication_id
    JOIN shares s ON s.publication_id = p.id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    WHERE base.id = ? AND p.kind = 'share' AND p.document_id = ?
      AND s.revoked_at IS NULL AND s.burned_at IS NULL
      AND (s.expires_at IS NULL OR s.expires_at > ?) AND r.state = 'active'`);
  const documentShares = db.prepare(`SELECT p.id AS publicationId, '/p/' || s.short_id AS shareUrl, r.id AS revisionId,
      r.title, s.visibility, s.password_hash IS NOT NULL AS hasPassword, s.expires_at AS expiresAt,
      s.burn_after_read AS burnAfterRead,
      r.share_directory_count AS directoryCount
    FROM publications p JOIN shares s ON s.publication_id = p.id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    WHERE p.kind = 'share' AND p.document_id = ? AND r.state = 'active'
      AND s.revoked_at IS NULL AND s.burned_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)
    ORDER BY s.created_at DESC, p.id`);

  app.get<{ Params: { documentId: string } }>('/api/device/shares/:documentId', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const auth = authenticateDevice(db, request.headers.authorization);
    if (auth.status !== 'authenticated') {
      const revoked = auth.status === 'revoked';
      return reply.code(401).send({ code: revoked ? 'DEVICE_REVOKED' : 'AUTH_REQUIRED',
        message: revoked ? '设备授权已撤销。' : '请提供有效的设备令牌。', data: null, requestId: request.id });
    }
    const parsed = documentIdSchema.safeParse(request.params.documentId);
    if (!parsed.success) return reply.code(400).send({ code: 'INVALID_MANIFEST', message: '文档 ID 无效。', data: null, requestId: request.id });
    // 与手动更新权限一致，同一作者授权的设备可更新同一篇文档的分享。
    // 路径保持站内相对地址；独立分享域名由 shareOrigin 告知，插件据此还原完整链接。
    const rows = documentShares.all(parsed.data, Date.now()) as Array<{ publicationId: string; shareUrl: string;
      revisionId: string; title: string; visibility: 'link' | 'public' | 'password'; hasPassword: number;
      burnAfterRead: number; expiresAt: number | null; directoryCount: number | null }>;
    return { code: 0, message: '', data: {
      shares: rows.map(({ title, directoryCount, hasPassword, burnAfterRead, ...row }) => ({
        ...row, hasPassword: hasPassword === 1, burnAfterRead: burnAfterRead === 1,
        ...readShareMembers(db, row.revisionId, parsed.data, title, directoryCount),
      })),
      automaticShare: true,
      shareOrigin: shareOriginOf(shareUrl),
    }, requestId: request.id };
  });

  const saveDocument = db.prepare(`INSERT INTO documents (id, notebook_id, title, hpath, source_updated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET notebook_id = excluded.notebook_id,
      title = excluded.title, hpath = excluded.hpath, source_updated_at = excluded.source_updated_at, updated_at = excluded.updated_at`);
  // 旧博客目录仍可能读共用文档位置；普通分享只为主文档补外键，不覆盖已有元数据。
  const ensureShareDocument = db.prepare(`INSERT INTO documents (id, notebook_id, title, hpath, source_updated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`);
  const createPublication = db.prepare("INSERT INTO publications (id, kind, document_id, created_at, updated_at) VALUES (?, 'share', ?, ?, ?)");
  const createShare = db.prepare(`INSERT INTO shares (publication_id, short_id, visibility, password_hash, expires_at, burn_after_read, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const saveShareDocument = db.prepare(`INSERT INTO share_revision_documents (revision_id, document_id, position, title, tree_path, html)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const saveShareDirectoryCount = db.prepare('UPDATE revisions SET share_directory_count = ? WHERE id = ?');
  const shareMemberRows = db.prepare(`SELECT document_id AS documentId, position, title, tree_path AS treePath, html
    FROM share_revision_documents WHERE revision_id = ? ORDER BY position`);
  // 部分更新生成新版本时，其他成员的资源、AV 快照和确认范围必须原样带过去。
  const revisionAssetRows = db.prepare('SELECT asset_hash AS hash, logical_path AS path FROM revision_assets WHERE revision_id = ?');
  const insertRevisionAsset = db.prepare('INSERT OR IGNORE INTO revision_assets (revision_id, asset_hash, logical_path) VALUES (?, ?, ?)');
  const revisionAvSnapshots = db.prepare(`SELECT av_id AS avId, view_type AS viewType, columns_json AS columnsJson,
    rows_json AS rowsJson FROM av_snapshots WHERE revision_id = ?`);
  const insertRevisionAvSnapshot = db.prepare(`INSERT OR IGNORE INTO av_snapshots
    (revision_id, av_id, view_type, columns_json, rows_json) VALUES (?, ?, ?, ?, ?)`);
  const createRevision = db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, summary,
      source_updated_at, created_at, created_by_device_id, state, plain_text, title_image)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`);
  const supersede = db.prepare("UPDATE revisions SET state = 'superseded' WHERE id = ?");
  const switchRevision = db.prepare('UPDATE publications SET current_revision_id = ?, updated_at = ? WHERE id = ?');
  const done = db.prepare("UPDATE publish_jobs SET state = 'done', publication_id = ?, revision_id = ?, result_json = ?, updated_at = ? WHERE id = ?");
  const failed = db.prepare("UPDATE publish_jobs SET state = 'failed', error_code = ?, error_message = ?, updated_at = ? WHERE id = ?");
  const clearPayload = db.prepare('UPDATE publish_jobs SET payload_path = NULL WHERE id = ?');
  const jobState = db.prepare('SELECT state FROM publish_jobs WHERE id = ?').pluck();

  // 博客文章：同一文档只保留一篇（D23），地址在 M2-2 先用文档 ID 兜底。
  const currentPost = db.prepare(`SELECT p.id AS publicationId, po.alias, po.status,
      r.id AS revisionId, r.digest, r.seq, r.source_updated_at AS sourceUpdatedAt, r.title_image AS titleImage
    FROM publications p JOIN posts po ON po.publication_id = p.id
    LEFT JOIN revisions r ON r.id = p.current_revision_id
    WHERE p.kind = 'post' AND p.document_id = ?`);
  // 基线版本必须属于同一篇文章；跨文档或已删除的版本不能作为基线。
  const basePostRevision = db.prepare(`SELECT r.id AS revisionId, r.source_updated_at AS sourceUpdatedAt
    FROM revisions r JOIN publications p ON p.id = r.publication_id
    WHERE r.id = ? AND p.kind = 'post' AND p.document_id = ?`);
  const createPostPublication = db.prepare("INSERT INTO publications (id, kind, document_id, created_at, updated_at) VALUES (?, 'post', ?, ?, ?)");
  const createPost = db.prepare("INSERT INTO posts (publication_id, alias, status, first_published_at, updated_at) VALUES (?, ?, 'active', ?, ?)");
  // 改过地址的旧别名留档，访问时 301 到当前地址（D26）；同一别名只认第一次占用。
  const savePostAlias = db.prepare(`INSERT INTO post_aliases (alias, publication_id, is_current, created_at)
    VALUES (?, ?, 0, ?) ON CONFLICT(alias) DO NOTHING`);
  const setPostAlias = db.prepare('UPDATE posts SET alias = ? WHERE publication_id = ?');
  const activatePost = db.prepare("UPDATE posts SET status = 'active', withdrawn_at = NULL WHERE publication_id = ?");
  const withdrawPost = db.prepare("UPDATE posts SET status = 'withdrawn', withdrawn_at = ? WHERE publication_id = ?");
  const savePostLocation = db.prepare(`UPDATE posts SET notebook_id = ?, hpath = ?, tree_path = ?, sibling_order = ?
    WHERE publication_id = ?`);
  const savePostContent = db.prepare('UPDATE posts SET updated_at = ? WHERE publication_id = ?');
  const saveBodyMetadata = db.prepare('UPDATE revisions SET has_body = ?, auto_summary = ? WHERE id = ?');
  const addTag = db.prepare('INSERT INTO tags (name) VALUES (?) ON CONFLICT(name) DO NOTHING');
  const linkTag = db.prepare('INSERT INTO post_tags (publication_id, tag_id) SELECT ?, id FROM tags WHERE name = ?');
  const clearTags = db.prepare('DELETE FROM post_tags WHERE publication_id = ?');
  const withdrawRevision = db.prepare("UPDATE revisions SET state = 'withdrawn' WHERE id = ?");
  const restoreRevision = db.prepare("UPDATE revisions SET state = 'active' WHERE id = ?");
  const saveTitleImage = db.prepare('UPDATE revisions SET title_image = ? WHERE id = ?');
  const saveRevisionTags = db.prepare('UPDATE revisions SET post_tags_json = ? WHERE id = ?');
  // 老文章第一次重发时补建块索引；之后只有正文变化才重建。
  const hasInteractions = db.prepare('SELECT 1 FROM post_blocks WHERE publication_id = ? LIMIT 1').pluck();
  // 按笔记本取当前文章，路径前缀在内存里比较，避免 hpath 中的 % 被 LIKE 当成通配符。
  const activePosts = db.prepare(`SELECT po.publication_id AS publicationId, po.alias, p.current_revision_id AS revisionId,
      d.id AS documentId, COALESCE(po.hpath, d.hpath) AS hpath, po.tree_path AS treePath
    FROM posts po JOIN publications p ON p.id = po.publication_id JOIN documents d ON d.id = p.document_id
    WHERE p.kind = 'post' AND COALESCE(po.notebook_id, d.notebook_id) = ? AND po.status = 'active'`);

  // ---- W6：插件「已发布」列表与单条管理 ----
  // 列表状态以服务端权限、期限和撤销记录为准，插件不自行推断。
  // 在数据库内确定可读性、筛选、排序后再分页。同一毫秒发布的多篇以稳定编号打破平局。
  const records = db.prepare(`WITH entries AS (
    SELECT p.id AS publicationId, p.kind, p.document_id AS documentId,
      COALESCE(po.notebook_id,d.notebook_id) AS notebookId, COALESCE(r.title,d.title) AS title,
      COALESCE(w.remark,'') AS remark, COALESCE('/p/' || s.short_id, '/blog/' || po.alias) AS path,
      po.alias, s.visibility, s.password_hash IS NOT NULL AS hasPassword, s.burn_after_read AS burnAfterRead,
      s.expires_at AS expiresAt, s.burned_at AS burnedAt,
      CASE WHEN p.kind = 'post' THEN CASE
        WHEN po.status = 'active' AND r.state = 'active' AND r.has_body = 1 AND ${readableBlogPost} THEN 'active' ELSE 'withdrawn' END
        WHEN s.revoked_at IS NOT NULL THEN 'revoked' WHEN s.burned_at IS NOT NULL THEN 'burned'
        WHEN s.expires_at <= @now THEN 'expired' ELSE 'active' END AS status,
      COALESCE(po.updated_at, r.created_at, s.created_at, p.updated_at) AS updatedAt
    FROM publications p JOIN documents d ON d.id = p.document_id
    LEFT JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    LEFT JOIN shares s ON p.kind = 'share' AND s.publication_id = p.id
    LEFT JOIN share_workflows w ON w.publication_id = s.publication_id
    LEFT JOIN posts po ON p.kind = 'post' AND po.publication_id = p.id
    WHERE (s.publication_id IS NOT NULL OR po.publication_id IS NOT NULL)
      AND (@category = '' OR p.kind = @category OR s.visibility = @category OR (@category = 'burn' AND s.burn_after_read = 1))
  ) SELECT * FROM entries
    WHERE (@filter = 'all' OR (@filter = 'active') = (status = 'active'))
      AND (@query = '' OR instr(lower(title),lower(@query)) OR instr(lower(remark),lower(@query))
        OR instr(path,@query) OR (kind = 'post' AND EXISTS (SELECT 1 FROM post_aliases a
          WHERE a.publication_id = entries.publicationId AND '/blog/' || a.alias = @query)))
    ORDER BY updatedAt DESC, publicationId LIMIT @limit OFFSET @offset`);
  const shareTarget = db.prepare(`SELECT s.visibility, s.password_hash AS passwordHash,
      s.expires_at AS expiresAt, s.burned_at AS burnedAt, s.burn_after_read AS burnAfterRead,
      s.revoked_at AS revokedAt, r.id AS revisionId
    FROM publications p JOIN shares s ON s.publication_id = p.id
    LEFT JOIN revisions r ON r.id = p.current_revision_id AND r.state = 'active'
    WHERE p.id = ? AND p.kind = 'share'`);
  const updateShareSettings = db.prepare(`UPDATE shares SET visibility = ?, password_hash = ?, expires_at = ?, burn_after_read = ?
    WHERE publication_id = ? AND revoked_at IS NULL AND burned_at IS NULL`);
  const shareState = db.prepare(`SELECT s.expires_at AS expiresAt, s.revoked_at AS revokedAt, s.burned_at AS burnedAt
    FROM publications p JOIN shares s ON s.publication_id = p.id WHERE p.id = ? AND p.kind = 'share'`);
  const revokeShareNow = db.prepare('UPDATE shares SET revoked_at = COALESCE(revoked_at, ?) WHERE publication_id = ?');
  const restoreShareNow = db.prepare('UPDATE shares SET revoked_at = NULL, restored_at = ? WHERE publication_id = ?');
  const postTarget = db.prepare(`SELECT po.status, p.current_revision_id AS revisionId
    FROM publications p JOIN posts po ON po.publication_id = p.id WHERE p.id = ? AND p.kind = 'post'`);
  const publicationIdSchema = z.string().uuid().transform((value) => value.toLowerCase());
  const recordFilterSchema = z.enum(['active', 'history', 'all']);
  // 密码分享才带密码；切换成其它可见性时服务端清空旧摘要。
  const shareSettingsSchema = z.object({
    visibility: z.enum(['link', 'public', 'password']),
    password: sharePasswordSchema.optional(),
    expiresAt: z.number().int().positive().safe().nullable().optional(),
    burnAfterRead: z.boolean().optional(),
  }).strict().refine((value) => value.visibility === 'password' || value.password === undefined, {
    message: '只有密码分享可以设置密码。',
  });

  const recordSearch = z.object({
    filter: recordFilterSchema.default('active'), offset: z.number().int().min(0).max(1_000_000).default(0),
    category: z.enum(['', 'share', 'post', 'password', 'link', 'public', 'burn']).default(''),
    query: z.string().trim().max(1024).default(''),
  }).strict();

  /** 设备管理接口统一返回 JSON 错误；调用方已发送响应时返回 undefined。 */
  function requireDevice(request: FastifyRequest, reply: FastifyReply): string | undefined {
    reply.header('cache-control', 'no-store');
    const auth = authenticateDevice(db, request.headers.authorization);
    if (auth.status === 'authenticated') return auth.device.id;
    const revoked = auth.status === 'revoked';
    reply.code(401).send({ code: revoked ? 'DEVICE_REVOKED' : 'AUTH_REQUIRED',
      message: revoked ? '设备授权已撤销。' : '请提供有效的设备令牌。', data: null, requestId: request.id });
    return undefined;
  }

  function badRequest(request: FastifyRequest, reply: FastifyReply, message: string) {
    return reply.code(400).send({ code: 'BAD_REQUEST', message, data: null, requestId: request.id });
  }

  function notFound(request: FastifyRequest, reply: FastifyReply, message: string) {
    return reply.code(404).send({ code: 'NOT_FOUND', message, data: null, requestId: request.id });
  }

  function listRecords(request: FastifyRequest, reply: FastifyReply, input: unknown, size: number) {
    if (!requireDevice(request, reply)) return;
    const parsed = recordSearch.safeParse(input);
    if (!parsed.success) return badRequest(request, reply, '筛选方式无效。');
    const { query, ...filters } = parsed.data;
    // 粘贴带篇目或章节的地址时只核对站内路径，不请求外部地址。
    const path = query.match(/^(?:https?:\/\/[^/]+)?(\/(?:p|blog)\/[^?#/]+)/i)?.[1];
    let term = path ?? query;
    if (path) {
      try { term = decodeURIComponent(path); }
      catch { return badRequest(request, reply, '链接编码不完整。'); }
    }
    const matches = records.all({ ...filters, query: term, now: Date.now(), limit: size + 1 }) as {
      publicationId: string; documentId: string; notebookId: string; kind: string; title: string; path: string;
      status: string; updatedAt: number; visibility: string; hasPassword: number; burnAfterRead: number;
      expiresAt: number | null; burnedAt: number | null; alias: string; remark: string;
    }[];
    const page = matches.slice(0, size).map(({ alias, visibility, hasPassword, burnAfterRead, expiresAt, burnedAt, remark, ...row }) =>
      row.kind === 'post' ? { ...row, alias } : { ...row, visibility, hasPassword: !!hasPassword, burnAfterRead: !!burnAfterRead,
        expiresAt, burnedAt, ...(remark && { remark }) });
    return { code: 0, message: '', data: { records: page, hasMore: matches.length > size,
      shareOrigin: shareOriginOf(shareUrl) }, requestId: request.id };
  }
  // 旧插件沿用原记录上限。新检索使用请求体，避免私有备注与仅链接地址进入查询日志。
  app.get('/api/device/records', async (request, reply) => listRecords(request, reply, request.query, 200));
  app.post('/api/device/records/search', { bodyLimit: 8192 }, async (request, reply) => {
    return listRecords(request, reply, request.body, 20);
  });

  // 每条去向只算一次。只取当前版本的交集，不能把已移出资料集的旧成员当成仍在分享。
  const affected = db.prepare(`SELECT p.document_id AS documentId, r.id, r.title, r.share_directory_count AS directoryCount
    FROM publications p JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id WHERE p.id = ?`);
  const otherDestinations = db.prepare(`WITH members AS (SELECT value AS id FROM json_each(@members)), candidates AS (
      SELECT id FROM publications WHERE document_id IN (SELECT id FROM members)
      UNION SELECT p.id FROM share_revision_documents m JOIN revisions r ON r.id = m.revision_id
        JOIN publications p ON p.id = r.publication_id AND p.current_revision_id = m.revision_id
        WHERE m.document_id IN (SELECT id FROM members)
    ) SELECT p.id AS publicationId, p.kind, r.title, COALESCE(w.remark,'') AS remark,
      s.burned_at IS NOT NULL AS reading, count(*) OVER () AS total
    FROM candidates c JOIN publications p ON p.id = c.id JOIN documents d ON d.id = p.document_id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    LEFT JOIN shares s ON s.publication_id = p.id LEFT JOIN share_workflows w ON w.publication_id = p.id
    LEFT JOIN posts po ON po.publication_id = p.id
    WHERE p.id <> @id AND (
      (p.kind = 'post' AND po.status = 'active' AND r.state = 'active' AND r.has_body = 1 AND ${readableBlogPost})
      OR (p.kind = 'share' AND s.publication_id IS NOT NULL AND s.revoked_at IS NULL
        AND (s.expires_at IS NULL OR s.expires_at > @now)
        AND ((s.burned_at IS NULL AND r.state = 'active') OR s.burned_at > @cutoff)))
    ORDER BY row_number() OVER (PARTITION BY p.kind ORDER BY reading, p.updated_at DESC, p.id), p.kind DESC LIMIT 5`);
  app.get<{ Params: { id: string } }>('/api/device/records/:id/impact', async (request, reply) => {
    if (!requireDevice(request, reply)) return;
    const id = publicationIdSchema.safeParse(request.params.id);
    if (!id.success) return badRequest(request, reply, '发布编号无效。');
    const row = affected.get(id.data) as { documentId: string; id: string; title: string; directoryCount: number | null } | undefined;
    if (!row) return notFound(request, reply, '找不到发布记录。');
    const { members, membersComplete } = readShareMembers(db, row.id, row.documentId, row.title, row.directoryCount);
    if (!membersComplete) return reply.code(409).send({ code: 'MEMBERS_INCOMPLETE', message: '无法核实完整目录。', data: null, requestId: request.id });
    const now = Date.now();
    const rows = otherDestinations.all({ id: id.data, members: JSON.stringify(members.map(m => m.documentId)),
      now, cutoff: now - BURN_SESSION_MS }) as Array<{ publicationId: string; kind: string; title: string; remark: string; reading: number; total: number }>;
    return { code: 0, message: '', data: { count: members.length, total: rows[0]?.total ?? 0,
      others: rows.map(({ publicationId, kind, title, remark, reading }) => ({ publicationId, kind, title, remark, reading: !!reading })) }, requestId: request.id };
  });

  /** 改分享的可见性、密码或有效期；撤销后的记录须先恢复。 */
  app.patch<{ Params: { id: string } }>('/api/device/shares/:id', { bodyLimit: 4096 }, async (request, reply) => {
    if (!requireDevice(request, reply)) return;
    const id = publicationIdSchema.safeParse(request.params.id);
    const input = shareSettingsSchema.safeParse(request.body);
    if (!id.success) return notFound(request, reply, '找不到该分享。');
    if (!input.success) return badRequest(request, reply, '分享设置格式无效。');
    const row = shareTarget.get(id.data) as { passwordHash: string | null; expiresAt: number | null;
      burnedAt: number | null; burnAfterRead: number; revokedAt: number | null; revisionId: string | null } | undefined;
    if (!row) return notFound(request, reply, '找不到该分享。');
    if (row.revokedAt !== null) {
      return reply.code(409).send({ code: 'SHARE_REVOKED', message: '分享已撤销，请先恢复。', data: null, requestId: request.id });
    }
    // 焚毁后正文已经清掉，再改设置没有意义，也不该让作者误以为还能救回来。
    if (row.burnedAt !== null) {
      return reply.code(409).send({ code: 'SHARE_BURNED', message: '分享已被读掉，不能修改设置。', data: null, requestId: request.id });
    }
    if (!row.revisionId) return notFound(request, reply, '分享内容不可用。');
    if (input.data.expiresAt !== undefined && input.data.expiresAt !== null && input.data.expiresAt <= Date.now()) {
      return badRequest(request, reply, '有效期必须晚于当前时间。');
    }
    let passwordHash = row.passwordHash;
    if (input.data.visibility !== 'password') passwordHash = null;
    else if (input.data.password !== undefined) passwordHash = await hashSharePassword(input.data.password);
    else if (!passwordHash) return badRequest(request, reply, '密码分享需要设置密码。');
    const expiresAt = input.data.expiresAt === undefined ? row.expiresAt : input.data.expiresAt;
    const burnAfterRead = input.data.burnAfterRead === undefined ? row.burnAfterRead : input.data.burnAfterRead ? 1 : 0;
    // 异步校验密码期间可能刚被撤销或焚毁；更新条件再次限制这两种状态。
    if (!updateShareSettings.run(input.data.visibility, passwordHash, expiresAt, burnAfterRead, id.data).changes) {
      return reply.code(409).send({ code: 'SHARE_REVOKED', message: '分享已撤销或已被读掉。', data: null, requestId: request.id });
    }
    const status = expiresAt !== null && expiresAt <= Date.now() ? 'expired' : 'active';
    return { code: 0, message: '', data: { publicationId: id.data, status }, requestId: request.id };
  });

  app.post<{ Params: { id: string } }>('/api/device/shares/:id/revoke', { bodyLimit: 4096 }, async (request, reply) => {
    if (!requireDevice(request, reply)) return;
    const id = publicationIdSchema.safeParse(request.params.id);
    if (!id.success) return notFound(request, reply, '找不到该分享。');
    const row = shareState.get(id.data) as { expiresAt: number | null; revokedAt: number | null; burnedAt: number | null } | undefined;
    if (!row) return notFound(request, reply, '找不到该分享。');
    revokeShareNow.run(Date.now(), id.data);
    return { code: 0, message: '', data: { publicationId: id.data, status: 'revoked' }, requestId: request.id };
  });

  /** 从历史记录恢复已撤销分享；到期时间仍按原值判断，不隐式续期。 */
  app.post<{ Params: { id: string } }>('/api/device/shares/:id/restore', { bodyLimit: 4096 }, async (request, reply) => {
    if (!requireDevice(request, reply)) return;
    const id = publicationIdSchema.safeParse(request.params.id);
    if (!id.success) return notFound(request, reply, '找不到该分享。');
    const row = shareState.get(id.data) as { expiresAt: number | null; revokedAt: number | null; burnedAt: number | null } | undefined;
    if (!row) return notFound(request, reply, '找不到该分享。');
    // 焚毁代表读者已经看过，恢复链接会破坏「只能看一次」的承诺。
    if (row.burnedAt !== null) {
      return reply.code(409).send({ code: 'SHARE_BURNED', message: '分享已被读掉，不能恢复。', data: null, requestId: request.id });
    }
    restoreShareNow.run(Date.now(), id.data);
    // 这里的记录还带有恢复前的撤销标记，恢复后的状态只看期限。
    const status = row.expiresAt !== null && row.expiresAt <= Date.now() ? 'expired' : 'active';
    return { code: 0, message: '', data: { publicationId: id.data, status }, requestId: request.id };
  });

  /** 下线博客文章；与批量发布撤下保持一致，同时撤下当前版本并清理索引。 */
  const withdrawPostNow = db.transaction((publicationId: string) => {
    const row = postTarget.get(publicationId) as { status: string; revisionId: string | null } | undefined;
    if (!row) return 'missing' as const;
    if (row.status === 'withdrawn') return 'withdrawn' as const;
    if (row.status !== 'active') return 'inactive' as const;
    const now = Date.now();
    withdrawPost.run(now, publicationId);
    if (row.revisionId) withdrawRevision.run(row.revisionId);
    removeSearchIndex(db, publicationId);
    removeInteractions(db, publicationId);
    return 'withdrawn' as const;
  });

  app.post<{ Params: { id: string } }>('/api/device/posts/:id/withdraw', { bodyLimit: 4096 }, async (request, reply) => {
    if (!requireDevice(request, reply)) return;
    const id = publicationIdSchema.safeParse(request.params.id);
    if (!id.success) return notFound(request, reply, '找不到这篇文章。');
    const result = withdrawPostNow.immediate(id.data);
    if (result === 'missing') return notFound(request, reply, '找不到这篇文章。');
    if (result === 'inactive') {
      return reply.code(409).send({ code: 'POST_NOT_ACTIVE', message: '这篇文章当前不可下线。', data: null, requestId: request.id });
    }
    return { code: 0, message: '', data: { publicationId: id.data, status: 'withdrawn' }, requestId: request.id };
  });


  const commit = db.transaction((job: QueuedJob, manifest: ReturnType<typeof publishManifestSchema.parse>, htmls: string[]) => {
    const now = Date.now();
    // 上传受理与提交之间可能撤销设备；最后一次检查必须和版本切换处于同一事务。
    if (!enabledDevice.get(job.deviceId)) {
      failed.run('DEVICE_REVOKED', '此设备的授权已撤销。', now, job.id);
      return;
    }
    // 接管后旧 epoch 的在途任务可以传完，但不得再切换线上版本（D100、D104）。
    const epoch = epochOf();
    if (job.deviceEpoch !== epoch) {
      failed.run('EPOCH_STALE', '自动发布设备已切换，请重新发布。', now, job.id);
      return;
    }
    const protection = checkProtection(db, manifest);
    if (protection) {
      failed.run(protection, protectionMessages[protection], now, job.id);
      return;
    }
    const automatic = manifest.protocol === AUTO_SHARE_PROTOCOL_VERSION;
    if (automatic) {
      const error = checkAutoShare(db, job.deviceId, epoch, manifest, now);
      if (error) {
        failed.run(error, error === 'DYNAMIC_SCOPE_EXPANDED'
          ? '动态内容新增了行、字段或来源，请预览确认后重新分享。网站保留上一版。'
          : '自动分享条件已变化，请重新核对。', now, job.id);
        return;
      }
    }
    if (manifest.shareChange) {
      const change = manifest.shareChange;
      if (!change) {
        failed.run('INVALID_MANIFEST', shareChangeErrorMessage('INVALID_MANIFEST'), now, job.id);
        return;
      }
      // 提交时在事务内再核对一次；受理后链接可能被更新、撤销或焚毁。
      const error = checkShareChange(db, job.deviceId, epoch, manifest, now);
      if (error) {
        failed.run(error, shareChangeErrorMessage(error), now, job.id);
        return;
      }
      const doc = manifest.documents[0]!;
      const current = getShareChangeTarget(db, change.publicationId, now);
      if (!current || current.revisionId !== manifest.baseRevisionId) {
        failed.run('BASE_CONFLICT', shareChangeErrorMessage('BASE_CONFLICT'), now, job.id);
        return;
      }
      const { members, hasDirectory, membersComplete } = readShareMembers(db, current.revisionId,
        current.rootDocumentId, current.title, current.directoryCount);
      if (!membersComplete) {
        failed.run('BASE_CONFLICT', shareChangeErrorMessage('BASE_CONFLICT'), now, job.id);
        return;
      }
      const rows = shareMemberRows.all(current.revisionId) as Array<{ documentId: string; position: number;
        title: string; treePath: string; html: string }>;
      const htmlByDocument = new Map(rows.map((row) => [row.documentId, row.html]));
      // 主文档以 revisions 为准，其他成员沿用当前版本的标题、路径和正文。
      const resultMembers = members.map((member) => ({
        documentId: member.documentId,
        title: member.documentId === current.rootDocumentId ? current.title : member.title,
        treePath: member.treePath as string | null,
        html: member.documentId === current.rootDocumentId ? current.html : htmlByDocument.get(member.documentId) ?? '',
      }));
      if (resultMembers.some((member) => !member.html)) {
        failed.run('BASE_CONFLICT', shareChangeErrorMessage('BASE_CONFLICT'), now, job.id);
        return;
      }
      const newHtml = htmls[0]!;
      let mainTitle = current.title;
      let mainHtml = current.html;
      let mainSummary = current.summary;
      let mainSourceUpdatedAt = current.sourceUpdatedAt;
      if (change.action === 'replace') {
        const index = resultMembers.findIndex((member) => member.documentId === doc.documentId);
        if (index < 0) {
          failed.run('NOT_FOUND', shareChangeErrorMessage('NOT_FOUND'), now, job.id);
          return;
        }
        resultMembers[index] = { ...resultMembers[index]!, title: doc.title, html: newHtml };
        if (doc.documentId === current.rootDocumentId) {
          mainTitle = doc.title;
          mainHtml = newHtml;
          mainSummary = doc.summary ?? null;
          mainSourceUpdatedAt = doc.sourceUpdatedAt;
        }
      } else {
        const creation = change.creation!;
        const root = resultMembers.find((member) => member.documentId === current.rootDocumentId);
        if (!root) {
          failed.run('BASE_CONFLICT', shareChangeErrorMessage('BASE_CONFLICT'), now, job.id);
          return;
        }
        // 旧单篇没有保存内部分布路径：能沿创建路径找到主文档时复用真实层级，
        // 整本跟随等不经过主文档的情况退回只含自身 ID 的稳定路径，不影响成员身份。
        if (!root.treePath) {
          const segments = creation.treePath.split('/').filter(Boolean);
          const rootIndex = segments.indexOf(current.rootDocumentId);
          root.treePath = rootIndex < 0 ? `/${current.rootDocumentId}`
            : `/${segments.slice(0, rootIndex + 1).join('/')}`;
        }
        // 已知 order 时按结果位置插入，主文档保持首位；缺省追加到末尾。
        const position = creation.order === undefined ? resultMembers.length
          : Math.min(Math.max(creation.order, 1), resultMembers.length);
        resultMembers.splice(position, 0, { documentId: doc.documentId, title: doc.title,
          treePath: creation.treePath, html: newHtml });
      }
      // 追加会把原来的单篇链接扩成目录；替换保持原形态。
      const hasDirectoryAfter = change.action === 'append' ? true : hasDirectory;
      const directoryCount = hasDirectoryAfter ? resultMembers.length : 0;
      const digestMembers = (hasDirectoryAfter ? resultMembers : resultMembers.slice(0, 1)).map((member, position) => ({
        documentId: member.documentId,
        position,
        title: member.title,
        treePath: hasDirectoryAfter ? member.treePath : null,
        html: createHash('sha256').update(member.html).digest('hex'),
      }));
      // 摘要覆盖结果清单、目标成员本体的资源与 AV 快照；只有这些内容完全相同才算 no-op。
      // 动态范围单独确认，不把相同正文的补确认变成新版本。
      const digestTarget = {
        documentId: doc.documentId,
        assets: doc.assets.map(({ path, hash }) => JSON.stringify([path, hash])).sort(),
        av: doc.av.map((snapshot) => JSON.stringify([snapshot.blockId, snapshot.avId, snapshot.viewType,
          snapshot.columns, snapshot.rows])).sort(),
      };
      const revisionDigest = createHash('sha256').update(JSON.stringify({
        shareChange: { publicationId: change.publicationId, action: change.action,
          creation: change.creation ? { at: change.creation.at, treePath: change.creation.treePath,
            ...(change.creation.order === undefined ? {} : { order: change.creation.order }) } : null },
        target: digestTarget,
        members: digestMembers,
        summary: mainSummary,
      })).digest('hex');
      const resultJson = JSON.stringify({ unchanged: false, documentCount: hasDirectoryAfter ? resultMembers.length : 1,
        hasDirectory: hasDirectoryAfter });
      // 整套发布和单篇替换的摘要格式不同，同一篇连续两种方式提交也不能制造新版本。
      const oldMember = members.find(member => member.documentId === doc.documentId);
      const oldHtml = doc.documentId === current.rootDocumentId ? current.html : htmlByDocument.get(doc.documentId);
      const sameMember = change.action === 'replace' && !doc.av.length && !db.prepare(`SELECT 1 FROM av_snapshots WHERE revision_id = ? AND av_id LIKE ?`).get(current.revisionId, doc.documentId + '/%') && oldMember?.title === doc.title &&
        oldHtml === newHtml && mainSummary === current.summary &&
        JSON.stringify((revisionAssetRows.all(current.revisionId) as Array<{ path: string; hash: string }>)
          .filter(ref => !hasDirectory || ref.path.startsWith(doc.documentId + '/'))
          .map(ref => JSON.stringify([hasDirectory ? ref.path.slice(doc.documentId.length + 1) : ref.path, ref.hash])).sort()) ===
          JSON.stringify(digestTarget.assets);
      if (current.digest === revisionDigest || sameMember) {
        // 同一内容重复提交只补确认范围，不新建版本，也不改动其他成员。
        saveShareDirectoryCount.run(directoryCount, current.revisionId);
        if (change.confirmedScope === true) saveShareDynamicScopes(db, current.revisionId, [doc]);
        done.run(current.publicationId, current.revisionId, JSON.stringify({ documentCount: hasDirectoryAfter ? resultMembers.length : 1,
          hasDirectory: hasDirectoryAfter, unchanged: true }), now, job.id);
        return;
      }
      const revisionId = randomUUID();
      createRevision.run(revisionId, current.publicationId, current.seq + 1, mainTitle, mainHtml, revisionDigest,
        mainSummary, mainSourceUpdatedAt ?? manifest.sourceUpdatedAt, now, job.deviceId, null, null);
      saveShareDirectoryCount.run(directoryCount, revisionId);
      if (hasDirectoryAfter) {
        for (const [position, member] of resultMembers.entries()) {
          if (!member.treePath) throw new Error('目录成员缺少内部路径。');
          saveShareDocument.run(revisionId, member.documentId, position, member.title, member.treePath, member.html);
        }
      }
      // 保留其他成员的线上资源；被替换成员旧的引用不再带入新版本。
      // 单篇升级成目录时旧引用都属于根文档，必须补上根 ID 前缀，后续替换根才能准确移除旧附件。
      if (hasDirectoryAfter) markMemberChanges(db, revisionId, current.revisionId);
      const upgradingToDirectory = !hasDirectory && hasDirectoryAfter;
      for (const reference of revisionAssetRows.all(current.revisionId) as Array<{ hash: string; path: string }>) {
        if (change.action === 'replace' &&
            (!hasDirectory || reference.path.startsWith(`${doc.documentId}/`))) continue;
        const path = upgradingToDirectory ? `${current.rootDocumentId}/${reference.path}` : reference.path;
        insertRevisionAsset.run(revisionId, reference.hash, path);
      }
      store.addReferences(revisionId, doc.assets.map((asset) => hasDirectoryAfter
        ? { ...asset, path: `${doc.documentId}/${asset.path}` } : asset));
      for (const snapshot of revisionAvSnapshots.all(current.revisionId) as Array<{ avId: string; viewType: string;
        columnsJson: string; rowsJson: string }>) {
        // 被替换成员的 AV 快照整体换成本次清单；其他成员原样保留。
        if (change.action === 'replace' && snapshot.avId.startsWith(`${doc.documentId}/`)) continue;
        insertRevisionAvSnapshot.run(revisionId, snapshot.avId, snapshot.viewType, snapshot.columnsJson, snapshot.rowsJson);
      }
      saveAvSnapshots(db, revisionId, doc.av, doc.documentId);
      // 普通保存继承原确认。作者明确核对后仅授权屏幕上所见的新快照，避免把新行与未展示的旧字段交叉授权。
      copyShareDynamicScopes(db, current.revisionId, revisionId);
      if (change.action === 'append' || change.confirmedScope === true) saveShareDynamicScopes(db, revisionId, [doc]);
      supersede.run(current.revisionId);
      switchRevision.run(revisionId, now, current.publicationId);
      done.run(current.publicationId, revisionId, resultJson, now, job.id);
      return;
    }
    const { documents, target, shareAccess } = manifest;
    const doc = documents.find(({ documentId }) => documentId === target.documentId);
    if (!doc) throw new Error('清单不包含目标文档。');
    const { title, summary } = doc;
    const revisionDigestFor = ({ title, digest, summary, assets, av, dynamicScope }: ManifestDocument, legacy: boolean) => {
      const assetDigests = assets.map(({ path, hash }) => JSON.stringify([path, hash])).sort();
      return { title, digest, summary, assetDigests, ...(av.length ? { av } : {}),
        ...(legacy && dynamicScope?.length ? { dynamicScope } : {}) };
    };
    // 确认范围独立于正文摘要，使相同快照重新发布时可补确认；同时兼容曾把范围写进摘要的旧版本。
    const computeDigest = (legacy: boolean) => createHash('sha256').update(JSON.stringify(target.scope === 'doc'
      ? revisionDigestFor(doc, legacy)
      : { scope: target.scope, documents: documents.map((item) => [item.documentId, item.treePath, revisionDigestFor(item, legacy)]) }
    )).digest('hex');
    const revisionDigest = computeDigest(false);
    // 新建不会修改已有分享；自动任务已在本事务严格核对当前基线。
    const base = manifest.baseRevisionId;
    const current = base === null ? undefined : currentShare.get(base, doc.documentId, now) as CurrentShare | undefined;
    if (base !== null && !current) {
      failed.run('NOT_FOUND', '找不到可更新的分享，请重新选择。', now, job.id);
      return;
    }
    if (!automatic && current && !checkManualShareExclusions(db, current.revisionId, documents)) {
      failed.run('EXCLUDED', shareChangeErrorMessage('EXCLUDED'), now, job.id);
      return;
    }
    const hasDirectory = target.scope !== 'doc';
    const directoryCount = hasDirectory ? documents.length : 0;
    // 任务结果跟随本次提交，后续更新、历史恢复或版本清理都不能改变本次成功提示的篇数。
    const resultJson = JSON.stringify({ documentCount: documents.length, hasDirectory });
    if (current && (current.digest === revisionDigest ||
        (documents.some((item) => item.dynamicScope?.length) && current.digest === computeDigest(true)))) {
      // 当前版本的相同正文可补录人工确认；旧基线 no-op 只返回结果，不能改写确认范围。
      if (!automatic && current.revisionId === base) {
        saveShareDirectoryCount.run(directoryCount, current.revisionId);
        saveShareDynamicScopes(db, current.revisionId, documents);
      }
      done.run(current.publicationId, current.revisionId, resultJson, now, job.id);
      return;
    }
    // 正文未变时已按 no-op 放行；其余任务只要基线不是当前版本就不能覆盖后来提交的内容。
    if (current && current.revisionId !== base) {
      failed.run('BASE_CONFLICT', '内容已被更新，请重新发布。', now, job.id);
      return;
    }

    const publicationId = current?.publicationId ?? randomUUID();
    if (!current) {
      ensureShareDocument.run(doc.documentId, target.notebookId, doc.title, doc.hpath, doc.sourceUpdatedAt, now, now);
      createPublication.run(publicationId, doc.documentId, now, now);
      createShare.run(publicationId, randomBytes(16).toString('base64url'), shareAccess?.visibility ?? 'link',
        shareAccess?.passwordHash ?? null, shareAccess?.expiresAt ?? null, shareAccess?.burnAfterRead ? 1 : 0, now);
    }
    const revisionId = randomUUID();
    createRevision.run(revisionId, publicationId, (current?.seq ?? 0) + 1, title, htmls[documents.indexOf(doc)]!, revisionDigest, summary ?? null,
      target.scope === 'doc' ? doc.sourceUpdatedAt : manifest.sourceUpdatedAt, now, job.deviceId, null, null);
    saveShareDirectoryCount.run(directoryCount, revisionId);
    if (automatic && current) copyShareDynamicScopes(db, current.revisionId, revisionId);
    else if (!automatic) saveShareDynamicScopes(db, revisionId, documents);
    for (const item of documents) saveAvSnapshots(db, revisionId, item.av, item.documentId);
    if (hasDirectory) {
      for (const [position, item] of documents.entries()) {
        saveShareDocument.run(revisionId, item.documentId, position, item.title, item.treePath!, htmls[position]!);
      }
    }
    if (hasDirectory) markMemberChanges(db, revisionId, current?.revisionId ?? null);
    // 附件授权按整个分享版本；不同文档的同名附件不能撞到同一个引用键。
    store.addReferences(revisionId, documents.flatMap((item) => item.assets.map((asset) => target.scope === 'doc'
      ? asset : { ...asset, path: `${item.documentId}/${asset.path}` })));
    if (current) supersede.run(current.revisionId);
    switchRevision.run(revisionId, now, publicationId);
    // 轮询看到 done 时，访客已经能读到该事务提交的版本。
    done.run(publicationId, revisionId, resultJson, now, job.id);
  });

  /**
   * 博客批次逐篇提交（D68）：单篇失败只保留该篇旧版，其他篇继续。
   * 事务边界放在单篇文档上，asset 已在此前写入内容库。
   */
  const commitPost = db.transaction((job: QueuedJob, manifest: ReturnType<typeof publishManifestSchema.parse>,
    doc: ReturnType<typeof publishManifestSchema.parse>['documents'][number], html: string,
    { hasBody, autoSummary, text }: ReturnType<typeof blogBodyMetadata>, restoreWithdrawn: boolean) => {
    const now = Date.now();
    if (!enabledDevice.get(job.deviceId)) return undefined;
    // 每篇都在自己的事务里再校验一次：接管发生在批次中途时，后续篇不得继续覆盖。
    if (job.deviceEpoch !== epochOf()) return 'stale' as const;
    const protection = checkProtection(db, manifest, [doc]);
    if (protection) return protection;
    if (isAutomaticPostProtocol(manifest.protocol)) {
      const error = checkAutoPost(db, job.deviceId, manifest.deviceEpoch, manifest.target, doc);
      if (error) return error === 'EPOCH_STALE' ? 'stale' as const : error === 'BASE_CONFLICT' ? 'conflict' as const
        : error === 'DYNAMIC_SCOPE_EXPANDED' ? 'dynamic-scope' as const : 'forbidden' as const;
    }
    const current = currentPost.get(doc.documentId) as CurrentPost | undefined;
    const tags = [...new Set(doc.tags.map((tag) => tag.trim()).filter(Boolean))].sort();
    const revisionDigest = postRevisionDigest(doc);
    // 基线是 job 级单值，只对清单目标文档生效；正文未变时下面按 no-op 处理，不产生覆盖。
    if (manifest.baseRevisionId !== null && doc.documentId === manifest.target.documentId &&
        current?.digest !== revisionDigest) {
      const base = basePostRevision.get(manifest.baseRevisionId, doc.documentId) as
        { revisionId: string; sourceUpdatedAt: number | null } | undefined;
      // 基线已不存在（文章被删或换了发布对象）无法安全覆盖。
      if (!base) return 'conflict' as const;
      // 当前版本已不是基线且比基线更新时，说明别处先发布了新内容（DESIGN 6.4）。
      if (current && current.revisionId !== base.revisionId &&
          current.sourceUpdatedAt !== null && base.sourceUpdatedAt !== null &&
          current.sourceUpdatedAt > base.sourceUpdatedAt) return 'conflict' as const;
    }
    const publicationId = current?.publicationId ?? randomUUID();
    // 未指定地址时沿用原地址；首次发布退回文档 ID，改标题或移动目录都不变（D26）。
    const alias = doc.alias ?? current?.alias ?? doc.documentId;
    // 已下线文章只能经作者确认的完整发布恢复；自动更新和「仅更新」都带 no-withdraw，不得把它重新公开。
    if (current?.status === 'withdrawn' && !restoreWithdrawn) {
      return { documentId: doc.documentId, alias, revisionId: current.revisionId, hasBody: Boolean(hasBody) };
    }

    saveDocument.run(doc.documentId, manifest.target.notebookId, doc.title, doc.hpath, doc.sourceUpdatedAt, now, now);
    if (!current) {
      createPostPublication.run(publicationId, doc.documentId, now, now);
      createPost.run(publicationId, alias, now, now);
    } else if (current.status !== 'active') {
      // 恢复父目录后重新发布：沿用原地址，保留首次发布时间。
      activatePost.run(publicationId);
    }
    if (current && current.alias !== alias) {
      savePostAlias.run(current.alias, publicationId, now);
      // 别名与他人冲突时 UNIQUE 抛错，整篇回滚，旧地址和正文都不受影响。
      setPostAlias.run(alias, publicationId);
    }
    // 只调整目录位置或顺序时保留当前正文版本和更新时间。
    if (doc.treePath || !current) savePostLocation.run(manifest.target.notebookId, doc.hpath,
      doc.treePath ?? null, doc.siblingOrder ?? null, publicationId);
    let revisionId = current?.revisionId;
    if (current?.digest !== revisionDigest) {
      revisionId = randomUUID();
      createRevision.run(revisionId, publicationId, (current?.seq ?? 0) + 1, doc.title, html, revisionDigest,
        doc.summary ?? null, doc.sourceUpdatedAt, now, job.deviceId, text, doc.titleImage ?? null);
      store.addReferences(revisionId, doc.assets);
      saveAvSnapshots(db, revisionId, doc.av, doc.documentId);
      if (current?.revisionId) supersede.run(current.revisionId);
      switchRevision.run(revisionId, now, publicationId);
      savePostContent.run(now, publicationId);
      saveRevisionTags.run(JSON.stringify(tags), revisionId);
      clearTags.run(publicationId);
      for (const tag of tags) {
        addTag.run(tag);
        linkTag.run(publicationId, tag);
      }
    } else if (current?.revisionId) {
      // 正文未变：之前被撤下的恢复当前版本，只换了题头图的更新封面字段，都不新建版本。
      if (current.status !== 'active') restoreRevision.run(current.revisionId);
      if ((doc.titleImage ?? null) !== (current.titleImage ?? null)) {
        // 摘要相同说明附件集合没变，题头图必然已被本版本引用，只改字段。
        saveTitleImage.run(doc.titleImage ?? null, current.revisionId);
      }
    }
    if (revisionId) saveDynamicScope(db, revisionId, doc.dynamicScope,
      isAutomaticPostProtocol(manifest.protocol) ? current?.revisionId ?? undefined : undefined);
    // 旧版首次重发即使正文未变，也补齐列表所需的版本信息。
    saveBodyMetadata.run(hasBody, autoSummary, revisionId);
    // 索引与版本同事务：正文、标题、标签任一变化都整体重建。
    saveSearchIndex(db, { publicationId, title: doc.title, text, tags });
    // 块索引与引用目标同样跟随当前版本；空文档或撤下内容不留反链数据。
    if (hasBody && (current?.digest !== revisionDigest || !hasInteractions.get(publicationId))) {
      saveInteractions(db, publicationId, html);
    } else if (!hasBody) {
      removeInteractions(db, publicationId);
    }
    return { documentId: doc.documentId, alias, revisionId: revisionId ?? null, hasBody: Boolean(hasBody), ...(manifest.review ? { unchanged: current?.revisionId === revisionId } : {}) };
  });

  /** 批次里没有的、仍在本根覆盖范围内的旧文章按下一次成功发布撤下（D13）。 */
  type PublishedPost = Exclude<ReturnType<typeof commitPost.immediate>, string | undefined>;
  const finishPosts = db.transaction((job: QueuedJob, manifest: ReturnType<typeof publishManifestSchema.parse>,
    posts: PublishedPost[], keepMissing: boolean) => {
    const now = Date.now();
    if (!enabledDevice.get(job.deviceId)) {
      failed.run('DEVICE_REVOKED', '此设备的授权已撤销。', now, job.id);
      return;
    }
    // 批次处理期间接管发生：保留线上内容，不再按旧清单撤下其余文章。
    if (job.deviceEpoch !== epochOf()) {
      failed.run('EPOCH_STALE', '自动发布设备已切换，请重新发布。', now, job.id);
      return;
    }
    const kept = new Set(manifest.documents.map((doc) => doc.documentId));
    const { notebookId } = manifest.target;
    // 自动更新与「仅更新」只提交新增和修改，清单外文章保留在线上等待作者确认撤下。
    for (const row of keepMissing ? [] : activePosts.all(notebookId) as Array<{ publicationId: string; revisionId: string | null;
      documentId: string; hpath: string; treePath: string | null }>) {
      // 与接管预览共用范围判定，避免预览和实际撤下不一致。
      if (kept.has(row.documentId) || !isPostInScope(row, manifest.target)) continue;
      withdrawPost.run(now, row.publicationId);
      if (row.revisionId) withdrawRevision.run(row.revisionId);
      removeSearchIndex(db, row.publicationId);
      removeInteractions(db, row.publicationId);
    }
    // 恢复历史仍读取 posts；来源只在有文章成功时记录，全草稿不会用掉首发确认。
    const blogSource = !isAutomaticPostProtocol(manifest.protocol) &&
      posts.some((post) => post.hasBody) && posts.length === manifest.documents.length &&
      manifest.target.scope !== 'doc' && manifest.target.treePath !== undefined
      ? { notebookId, path: manifest.target.treePath } : undefined;
    done.run(null, null, JSON.stringify({ posts, blogSource }), now, job.id);
    // 增量、旧式无路径记录和部分成功的批次，只能证明逐篇结果。
    if (blogSource && !keepMissing) snapshotBlog(db, job.id, retention.historyRetention);
  });

  /** 逐篇读取正文与附件；单篇读取失败不影响其他篇。 */
  async function preparePost(job: QueuedJob, manifest: ReturnType<typeof publishManifestSchema.parse>,
    folder: string, doc: ReturnType<typeof publishManifestSchema.parse>['documents'][number]) {
    if (!doc.htmlPath) throw new Error('博客批次缺少正文文件。');
    const body = await readFile(join(folder, doc.htmlPath));
    if (createHash('sha256').update(body).digest('hex') !== doc.digest) throw new Error('发布正文摘要不符。');
    for (const asset of doc.assets) await store.put(join(folder, asset.path), asset);
    return rewriteDocumentLinks(renderDynamicSnapshots(body.toString('utf8'), doc.av, manifest.target.notebookId), doc.assets);
  }

  async function executePosts(job: QueuedJob, manifest: ReturnType<typeof publishManifestSchema.parse>, folder: string) {
    const posts: PublishedPost[] = [];
    // 自动更新请求带此标记：只上线清单内文章，缺席文章留待作者确认。
    const keepMissing = Boolean(manifest.review) || isAutomaticPostProtocol(manifest.protocol) || existsSync(join(folder, 'no-withdraw'));
    let stale = false;
    let conflict = false;
    for (const doc of manifest.documents) {
      try {
        const html = await preparePost(job, manifest, folder, doc);
        const metadata = blogBodyMetadata(html);
        const result = commitPost.immediate(job, manifest, doc, html, metadata, !keepMissing);
        if (result === 'DOCUMENT_PAUSED' || result === 'HISTORY_PAUSED' || result === 'PROTECTION_STALE' || result === 'BASE_CONFLICT' || result === 'DYNAMIC_SCOPE_EXPANDED') {
          failed.run(result, protectionMessages[result], Date.now(), job.id);
          return;
        }
        if (result === 'stale') { stale = true; break; }
        if (result === 'conflict') { conflict = true; break; }
        if (result === 'dynamic-scope') {
          failed.run('DYNAMIC_SCOPE_EXPANDED', '动态内容新增了行、字段或来源，请预览确认后重新发布。网站保留上一版。', Date.now(), job.id);
          return;
        }
        if (result === 'forbidden') {
          failed.run('FORBIDDEN', '自动发布范围或暂停状态已变化。', Date.now(), job.id);
          return;
        }
        // 事务里发现设备已撤销：停止整批，已提交的篇保持生效。
        if (!result) break;
        posts.push(result);
      } catch (error) {
        // 单篇失败只保留该篇旧版；日志仍记录具体原因。
        app.log.error({ err: error, jobId: job.id, documentId: doc.documentId }, '博客单篇发布失败');
      }
    }
    // 已提交的篇保留（D104），其余不再覆盖，也不再按旧清单撤下。
    if (stale) {
      failed.run('EPOCH_STALE', '自动发布设备已切换，请重新发布。', Date.now(), job.id);
      return;
    }
    if (conflict) {
      failed.run('BASE_CONFLICT', '内容已被更新，请重新发布。', Date.now(), job.id);
      return;
    }
    if (manifest.documents.length && !posts.length) {
      const revoked = !enabledDevice.get(job.deviceId);
      if (revoked) failed.run('DEVICE_REVOKED', '此设备的授权已撤销。', Date.now(), job.id);
      else failed.run('EXPORT_FAILED', '这批文档都未能发布，请检查正文和附件后重试。', Date.now(), job.id);
      return;
    }
    // 失败篇仍在清单内，保有旧版，不能被当作“已移出”撤下。
    finishPosts.immediate(job, manifest, posts, keepMissing);
  }

  async function execute(job: QueuedJob) {
    const folder = join(dataDir, 'uploads', job.id);
    try {
      // 磁盘写满时先保留线上版本，任务失败等待作者清理后重试。
      if (await freeSpace(dataDir) < retention.minFreeSpace) {
        failed.run('SPACE_INSUFFICIENT', '磁盘空间不足，请清理后重试。', Date.now(), job.id);
        return;
      }
      if (job.payloadPath !== `uploads/${job.id}`) throw new Error('发布任务缺少已接收的上传。');
      const manifest = publishManifestSchema.parse(JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8')));
      const { jobId, ...contents } = manifest;
      // 接收阶段已验证路径及清单格式；摘要把重启后使用的文件绑定到原任务。
      if (jobId !== job.id || createHash('sha256').update(JSON.stringify(contents)).digest('hex') !== job.digest) {
        throw new Error('发布清单与已接收的任务不符。');
      }
      if (manifest.kind === 'post') {
        await executePosts(job, manifest, folder);
      } else {
        const htmls = [];
        for (const doc of manifest.documents) {
          if (!doc.htmlPath) throw new Error('普通分享缺少正文文件。');
          const body = await readFile(join(folder, doc.htmlPath));
          if (createHash('sha256').update(body).digest('hex') !== doc.digest) throw new Error('发布正文摘要不符。');
          for (const asset of doc.assets) await store.put(join(folder, asset.uploadPath ?? asset.path), asset);
          htmls.push(rewriteDocumentLinks(renderDynamicSnapshots(body.toString('utf8'), doc.av, manifest.target.notebookId), doc.assets));
        }
        // 只有每篇正文和附件都校验成功，才切换这个链接的整份版本。
        commit.immediate(job, manifest, htmls);
      }
    } catch (error) {
      // 文件系统异常可能带绝对路径，客户端只接收稳定错误码和通用说明。
      app.log.error({ err: error, jobId: job.id }, '发布任务失败');
      failed.run('INTERNAL_ERROR', '发布失败，请重新提交。', Date.now(), job.id);
    }
    // 失败或中断的任务保留上传内容，供作者手动重试；成功后才清理（M4-7 负责历史清理）。
    if (jobState.get(job.id) === 'done' && job.payloadPath === `uploads/${job.id}`) {
      try {
        await rm(folder, { force: true, recursive: true, maxRetries: 2 });
        clearPayload.run(job.id);
      } catch (error) {
        app.log.warn({ err: error, jobId: job.id }, '清理发布上传失败');
      }
    }
    // 每次任务结束后按保留数清理旧版本，当前版本始终保留。
    pruneHistory(db, retention.historyRetention);
  }

  let running: Promise<void> | undefined;
  let closing = false;
  function start() {
    if (running || closing) return;
    // 先让出事件循环，受理接口无需等待正文处理或资源入库。
    running = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
      while (!closing) {
        const job = next.get() as QueuedJob | undefined;
        if (!job) return;
        if (claim.run(Date.now(), job.id).changes) await execute(job);
      }
    }).catch((error: unknown) => {
      app.log.error({ err: error }, '执行发布队列失败');
    }).finally(() => { running = undefined; });
  }

  app.addHook('onReady', async () => {
    const now = Date.now();
    // 失败任务的上传内容只保留有限时间，避免长期占用磁盘。
    await pruneFailedUploads(db, dataDir);
    // 重启时正在执行的任务重放是幂等的：正文摘要相同不会新建版本，已提交的篇按 no-op 处理。
    // 只自动重排有限次数，反复崩溃的任务留给作者手动重试（D100）。
    db.prepare(`UPDATE publish_jobs SET state = 'queued', updated_at = ?
      WHERE state = 'running' AND attempts < 3`).run(now);
    db.prepare(`UPDATE publish_jobs SET state = 'interrupted', updated_at = ?, error_code = 'INTERNAL_ERROR',
      error_message = '发布被服务重启中断，请手动重试。' WHERE state = 'running'`).run(now);
    start();
  });
  app.addHook('onClose', async () => {
    closing = true;
    await running;
  });
  return start;
}
