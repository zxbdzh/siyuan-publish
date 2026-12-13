import { createHash } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import { authenticateDevice } from './device-auth.js';
import { freeSpace, pruneHistory, type RetentionOptions } from '../publish/retention.js';
import { MAX_UPLOAD, receivePublishUpload, UploadError } from './publish-upload.js';
import { shareLink, shareOriginOf } from '../share-links.js';
import { AUTO_SHARE_PROTOCOL_VERSION, isAutomaticPostProtocol } from '@siyuan-publish/shared';
import { checkAutoPost } from '../publish/auto-post.js';
import { checkAutoShare } from '../publish/auto-share.js';
import { checkShareChange, shareChangeErrorMessage, shareChangeErrorStatus } from '../publish/share-change.js';
import { checkProtection, protectionMessages } from '../publish/document-protection.js';

const jobIdSchema = z.string().uuid();
const keySchema = z.string().regex(/^[A-Za-z0-9._~-]{1,128}$/);
const previewEpochSchema = z.string().regex(/^(0|[1-9]\d*)$/).transform(Number)
  .refine(Number.isSafeInteger).optional();
// 自动更新只上线新增和修改；显式传 0 表示清单外的旧文章保留待确认。
const withdrawSchema = z.enum(['0', '1']).optional();
type Job = { jobId: string; state: string; digest: string | null };
type JobStatus = Job & { publicationId: string | null; revisionId: string | null; shortId: string | null;
  resultJson: string | null; burnAfterRead: number | null; legacyDocumentCount: number | null; errorCode: string | null; errorMessage: string | null };
const ok = (request: FastifyRequest, { jobId, state }: Job) => ({ code: 0, message: '', data: { jobId, state }, requestId: request.id });
function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
  reply.code(status);
  return { code, message, data: null, requestId: request.id };
}

export function registerPublishJobRoutes(app: FastifyInstance, db: AppDatabase, dataDir: string,
  siteUrl: string | undefined, shareUrl: string | undefined, startJobs: () => void,
  retention: RetentionOptions): void {
  const root = join(dataDir, 'uploads');
  const byId = db.prepare('SELECT id AS jobId, state, digest FROM publish_jobs WHERE id = ?');
  const byOwner = db.prepare(`SELECT j.id AS jobId, j.state, j.digest, j.publication_id AS publicationId,
    s.burn_after_read AS burnAfterRead,
    j.revision_id AS revisionId, j.result_json AS resultJson, s.short_id AS shortId,
    CASE WHEN r.id IS NOT NULL THEN MAX(1, (SELECT COUNT(*) FROM share_revision_documents d WHERE d.revision_id = r.id)) END AS legacyDocumentCount,
    j.error_code AS errorCode, j.error_message AS errorMessage
    FROM publish_jobs j LEFT JOIN shares s ON s.publication_id = j.publication_id
    LEFT JOIN revisions r ON r.id = j.revision_id AND r.publication_id = j.publication_id
    WHERE j.id = ? AND j.device_id = ?`);
  const byKey = db.prepare('SELECT id AS jobId, state, digest FROM publish_jobs WHERE device_id = ? AND idempotency_key = ?');
  const retryTarget = db.prepare('SELECT state, payload_path AS payloadPath FROM publish_jobs WHERE id = ? AND device_id = ?');
  const retry = db.prepare(`UPDATE publish_jobs SET state = 'queued', error_code = NULL, error_message = NULL,
    updated_at = ? WHERE id = ? AND device_id = ? AND state IN ('failed', 'interrupted')`);
  const insert = db.prepare(`INSERT INTO publish_jobs (id, publication_id, document_id, device_id, device_epoch,
    base_revision_id, source_updated_at, digest, payload_path, state, created_at, updated_at, idempotency_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`);
  // 入队时只关联能确认归属的分享：目标文档、当前基线、链接状态三者必须同时对上，不能跨链接猜测。
  const sharePublicationByBase = db.prepare(`SELECT p.id FROM publications p JOIN shares s ON s.publication_id = p.id
    WHERE p.kind = 'share' AND p.document_id = ? AND p.current_revision_id = ?
      AND s.revoked_at IS NULL AND s.burned_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)`).pluck();
  // 手动发布盖当前版本；自动请求必须携带同一轮次才能入队。
  const siteEpoch = db.prepare('SELECT epoch FROM publish_state WHERE id = 1').pluck();

  function requireDevice(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'no-store');
    const auth = authenticateDevice(db, request.headers.authorization);
    return auth.status === 'authenticated' ? { deviceId: auth.device.id } : { error: authFailure(request, reply, auth.status) };
  }

  function authFailure(request: FastifyRequest, reply: FastifyReply, status: 'revoked' | 'missing') {
    return status === 'revoked' ? fail(request, reply, 401, 'DEVICE_REVOKED', '此设备的授权已撤销。')
      : fail(request, reply, 401, 'AUTH_REQUIRED', '请提供有效的设备令牌。');
  }

  app.register(async (routes) => {
    routes.addContentTypeParser('multipart/form-data', (_request, payload, done) => done(null, payload));
    routes.post<{ Querystring: { previewEpoch?: unknown; withdraw?: unknown } }>('/api/publish/jobs', async (request, reply) => {
      const auth = requireDevice(request, reply);
      if (auth.error) return auth.error;
      const { deviceId } = auth;
      const contentType = request.headers['content-type'];
      if (!contentType || !/^multipart\/form-data\s*(?:;|$)/i.test(contentType)) {
        return fail(request, reply, 415, 'INVALID_MANIFEST', '请用 multipart/form-data 提交清单与文件。');
      }
      if (Number(request.headers['content-length']) > MAX_UPLOAD) {
        return fail(request, reply, 413, 'UPLOAD_TOO_LARGE', '上传超过允许的大小。');
      }
      const key = keySchema.optional().safeParse(request.headers['idempotency-key']);
      if (!key.success) return fail(request, reply, 400, 'INVALID_MANIFEST', '幂等键格式无效。');
      const previewEpoch = previewEpochSchema.safeParse(request.query.previewEpoch);
      if (!previewEpoch.success) return fail(request, reply, 400, 'INVALID_MANIFEST', '预览轮次格式无效。');
      const withdraw = withdrawSchema.safeParse(request.query.withdraw);
      if (!withdraw.success) return fail(request, reply, 400, 'INVALID_MANIFEST', '撤下选项格式无效。');

      // 先清理超出保留数的历史；仍不足时拒绝受理，线上版本不受影响（D66、D91）。
      if (await freeSpace(dataDir) < retention.minFreeSpace) {
        pruneHistory(db, retention.historyRetention);
        if (await freeSpace(dataDir) < retention.minFreeSpace) {
          return fail(request, reply, 507, 'SPACE_INSUFFICIENT', '磁盘空间不足，请清理后重试。');
        }
      }

      await mkdir(root, { recursive: true });
      const staging = await mkdtemp(join(root, '.receiving-'));
      let moved: string | undefined;
      let committed = false;
      try {
        const manifest = await receivePublishUpload(request.body as Readable, contentType, staging, deviceId, key.data);
        const { jobId, ...contents } = manifest;
        // 清单经共享 schema 归一化，设备可用新的请求 ID 重试原内容。
        const digest = createHash('sha256').update(JSON.stringify(contents)).digest('hex');
        await writeFile(join(staging, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
        // 标记随上传目录一起改名；处理任务据此跳过撤下，重试沿用同一目录仍生效。
        const automatic = isAutomaticPostProtocol(manifest.protocol);
        if (automatic || withdraw.data === '0') await writeFile(join(staging, 'no-withdraw'), '');
        const result = db.transaction(() => {
          // 上传可能耗时；受理时再次确认令牌没有在上传期间撤销。
          const auth = authenticateDevice(db, request.headers.authorization);
          if (auth.status !== 'authenticated') return { auth };
          const existing = key.data === undefined ? undefined : byKey.get(deviceId, key.data) as Job | undefined;
          if (existing?.digest === digest) return { job: existing };
          const destination = join(root, jobId);
          if (existing || byId.get(jobId) || existsSync(destination)) return {};
          const epoch = (siteEpoch.get() as number | undefined) ?? 0;
          // 校验和入队在同一事务里，避免上传期间切换设备让旧预览以新轮次受理。
          // 未发送预览轮次的旧客户端仍由服务端在受理时盖章（DESIGN 6.4）。
          if (previewEpoch.data !== undefined && previewEpoch.data !== epoch) return { stale: true };
          const protection = checkProtection(db, manifest);
          if (protection) return { protection };
          const autoError = manifest.protocol === AUTO_SHARE_PROTOCOL_VERSION
            ? checkAutoShare(db, deviceId, epoch, manifest, Date.now())
            : automatic ? checkAutoPost(db, deviceId, manifest.deviceEpoch, manifest.target, manifest.documents[0]!) : undefined;
          if (autoError) return { autoError };
          // 部分更新在受理时就核对身份、轮次、链接状态和基线，避免过期请求占用上传目录。
          const shareError = manifest.shareChange
            ? checkShareChange(db, deviceId, epoch, manifest, Date.now()) : undefined;
          if (shareError) return { shareError };
          const now = Date.now();
          // 单篇任务能准确指出失败文档；多篇分享失败时无法定位到某篇，保持为空。
          const documentId = manifest.documents.length === 1 ? manifest.documents[0]!.documentId : null;
          const publicationId = manifest.kind !== 'share' ? null
            : manifest.shareChange
              ? manifest.shareChange!.publicationId
              : manifest.baseRevisionId
                ? (sharePublicationByBase.get(manifest.target.documentId, manifest.baseRevisionId, now) as string | undefined) ?? null
                : null;
          // 先使完整目录可用再提交队列；事务失败由外层清除已经改名的目录。
          insert.run(jobId, publicationId, documentId, deviceId, epoch, manifest.baseRevisionId,
            manifest.sourceUpdatedAt, digest, `uploads/${jobId}`, now, now, key.data ?? null);
          renameSync(staging, destination);
          moved = destination;
          return { job: { jobId, state: 'queued', digest } };
        }).immediate();
        if (result.auth) return authFailure(request, reply, result.auth.status);
        if (result.protection) return fail(request, reply, 409, result.protection, protectionMessages[result.protection]);
        if (result.autoError) {
          const status = result.autoError === 'FORBIDDEN' ? 403 : result.autoError === 'NOT_FOUND' ? 404
            : result.autoError === 'DEVICE_REVOKED' ? 401 : 409;
          return fail(request, reply, status, result.autoError, '自动发布条件已变化，请重新核对。');
        }
        if (result.shareError) {
          return fail(request, reply, shareChangeErrorStatus(result.shareError), result.shareError,
            shareChangeErrorMessage(result.shareError));
        }
        if (result.stale) return fail(request, reply, 409, 'EPOCH_STALE', '自动发布设备已切换，请重新发布。');
        if (!result.job) return fail(request, reply, 409, 'PUBLISH_JOB_CONFLICT', '任务 ID 或幂等键已用于另一条请求。');
        committed = true;
        startJobs();
        reply.code(202);
        return ok(request, result.job);
      } catch (error) {
        if (!(error instanceof UploadError)) throw error;
        return fail(request, reply, error.status, error.status === 413 ? 'UPLOAD_TOO_LARGE' : 'INVALID_MANIFEST', error.message);
      } finally {
        // 返回响应对象而不提前 send，确保客户端重试前已清理临时目录。
        if (!moved || !committed) await rm(moved ?? staging, { recursive: true, force: true, maxRetries: 2 });
      }
    });

    routes.get<{ Params: { id: string } }>('/api/publish/jobs/:id', async (request, reply) => {
      const auth = requireDevice(request, reply);
      if (auth.error) return auth.error;
      const { deviceId } = auth;
      const id = jobIdSchema.safeParse(request.params.id);
      const job = id.success ? byOwner.get(id.data.toLowerCase(), deviceId) as JobStatus | undefined : undefined;
      if (!job) return fail(request, reply, 404, 'NOT_FOUND', '发布任务不存在。');
      const response = ok(request, job);
      if (job.state === 'done' && job.shortId) {
        // 旧任务只从自己提交的历史版本恢复篇数；该版本已清理时返回未知，不能用后来更新的版本替代。
        const result = job.resultJson ? JSON.parse(job.resultJson) as { documentCount?: number; unchanged?: boolean } : undefined;
        return { ...response, data: { ...response.data, publicationId: job.publicationId, revisionId: job.revisionId,
          ...(result?.unchanged === undefined ? {} : { unchanged: result.unchanged }),
          documentCount: result?.documentCount ?? job.legacyDocumentCount,
          ...(job.burnAfterRead === 1 ? { burnAfterRead: true } : {}),
          shareUrl: shareLink(shareUrl, job.shortId), shareOrigin: shareOriginOf(shareUrl) } };
      }
      if (job.state === 'done' && job.resultJson) {
        // 博客批次逐篇返回结果，地址由站点前缀决定，插件无需自行拼接。
        const { posts } = JSON.parse(job.resultJson) as { posts: Array<{ documentId: string; alias: string }> };
        const prefix = siteUrl ? new URL('/', siteUrl).href.replace(/\/$/, '') : '';
        return { ...response, data: { ...response.data,
          posts: posts.map((post) => ({ ...post, url: `${prefix}/blog/${post.alias}` })) } };
      }
      if (job.errorCode) {
        return { ...response, data: { ...response.data, errorCode: job.errorCode, errorMessage: job.errorMessage } };
      }
      return response;
    });

    routes.post<{ Params: { id: string } }>('/api/publish/jobs/:id/retry', async (request, reply) => {
      const auth = requireDevice(request, reply);
      if (auth.error) return auth.error;
      const id = jobIdSchema.safeParse(request.params.id);
      if (!id.success) return fail(request, reply, 404, 'NOT_FOUND', '发布任务不存在。');
      const jobIdValue = id.data.toLowerCase();
      const result = db.transaction(() => {
        const job = retryTarget.get(jobIdValue, auth.deviceId) as { state: string; payloadPath: string | null } | undefined;
        if (!job) return 'missing';
        // 已排队或运行中的任务重复点击重试是幂等的。
        if (job.state === 'queued' || job.state === 'running') return 'queued';
        if (job.state === 'done') return 'done';
        // 上传内容已被清理时无法重放，客户端需要重新导出。
        if (!job.payloadPath) return 'expired';
        retry.run(Date.now(), jobIdValue, auth.deviceId);
        return 'retried';
      }).immediate();
      if (result === 'missing' || result === 'expired') return fail(request, reply, 404, 'NOT_FOUND', '找不到可重试的上传。');
      if (result === 'done') return fail(request, reply, 409, 'PUBLISH_JOB_CONFLICT', '任务已完成，不能重试。');
      startJobs();
      reply.code(202);
      return { code: 0, message: '', data: { jobId: jobIdValue, state: 'queued' }, requestId: request.id };
    });
  });
}
