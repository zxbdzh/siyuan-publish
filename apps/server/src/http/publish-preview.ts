import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { PROTOCOL_VERSION, SHARE_CHANGE_PROTOCOL_VERSION, publishManifestSchema, publishPreviewSchema } from '@siyuan-publish/shared';
import { reviewLifetime, reviewPublication } from '../publish/review.js';
import { protectionVersion } from '../publish/document-protection.js';
import { renderDynamicSnapshots } from '../publish/dynamic-snapshots.js';
import { rewriteDocumentLinks } from '../publish/html-link-rewriter.js';
import { prepareArticleHtml } from '../render/article-body.js';
import { blogBodyMetadata } from '../publish/blog-metadata.js';
import type { AppDatabase } from '../db.js';
import { computePostDiff } from '../publish/post-diff.js';
import { checkAutoPostDevice, getAutoPostBaseline, hasConfirmedAutoRoot } from '../publish/auto-post.js';
import { authenticateDevice } from './device-auth.js';
import { checkDynamicScope } from '../publish/dynamic-scope.js';

function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ code, message, data: null, requestId: request.id });
}

function ok(request: FastifyRequest, data: unknown) {
  return { code: 0, message: '', data, requestId: request.id };
}

/**
 * 设备接管前的差异预览（D24）：只读、不入队，插件据此让作者确认一次。
 * 清单里的正文不必上传，服务端只用元数据与摘要比对当前版本。
 */
export function registerPublishPreviewRoutes(app: FastifyInstance, db: AppDatabase, publicTags: readonly string[] = []): void {
  const currentEpoch = db.prepare('SELECT epoch FROM publish_state WHERE id = 1').pluck();
  // 与上传接口的 withdraw 同义：0 表示这次提交不会撤下缺席文章，也不恢复已下线文章。
  const withdrawSchema = z.enum(['0', '1']).optional();

  const reviewInput = z.object({ manifest: publishManifestSchema, html: z.string() }).strict();
  app.post('/api/publish/review', { bodyLimit: 10 * 1024 * 1024 }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const auth = authenticateDevice(db, request.headers.authorization);
    if (auth.status !== 'authenticated') return fail(request, reply, 401, 'AUTH_REQUIRED', '请重新绑定发布设备。');
    const input = reviewInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'INVALID_MANIFEST', '预览清单无效。');
    const { manifest, html } = input.data;
    const doc = manifest.documents[0];
    if (!doc || !doc.htmlPath || manifest.deviceId !== auth.device.id ||
        manifest.protocol !== (manifest.kind === 'share' ? SHARE_CHANGE_PROTOCOL_VERSION : PROTOCOL_VERSION) ||
        manifest.protectionVersion === undefined || manifest.protectionVersion > protectionVersion(db) ||
        Buffer.byteLength(html) > 4 * 1024 * 1024 || createHash('sha256').update(html).digest('hex') !== doc.digest) {
      return fail(request, reply, 400, 'INVALID_MANIFEST', '预览正文与清单不一致。');
    }
    const review = reviewPublication(db, manifest, Date.now() + reviewLifetime);
    if (!review) return fail(request, reply, 409, 'BASE_CONFLICT', '该去向或发布条件已变化。');
    try {
      // 与入库共用清洗逻辑，预览不会写入公开资源或消耗焚毁机会。
      const cleaned = rewriteDocumentLinks(renderDynamicSnapshots(html, doc.av, manifest.target.notebookId), doc.assets);
      const blog = manifest.kind === 'post';
      const metadata = blog ? blogBodyMetadata(cleaned) : undefined;
      if (metadata && !metadata.hasBody) return fail(request, reply, 400, 'INVALID_MANIFEST', '不能用空白目录替换文章。');
      const tags = blog ? [...new Set(doc.tags.map(tag => tag.trim()))].filter(name => publicTags.some(rule =>
        rule.endsWith('/*') ? name.startsWith(rule.slice(0, -1)) : name === rule)) : [];
      const { signature, expiresAt, expanded, current } = review;
      return ok(request, { signature, expiresAt, expanded, html: prepareArticleHtml(cleaned).html,
        title: doc.title, summary: doc.summary ?? metadata?.autoSummary ?? '', tags,
        previousTitle: current.title, previousHtml: prepareArticleHtml(current.html).html,
        previousSummary: current.summary ?? '', bodyChanged: current.html !== cleaned });
    } catch {
      return fail(request, reply, 400, 'INVALID_MANIFEST', '无法生成可核对的预览。');
    }
  });

  app.post<{ Querystring: { withdraw?: unknown; automatic?: unknown; metadata?: unknown } }>('/api/publish/preview', { bodyLimit: 1_048_576 },
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const auth = authenticateDevice(db, request.headers.authorization);
      if (auth.status === 'revoked') return fail(request, reply, 401, 'DEVICE_REVOKED', '设备授权已撤销。');
      if (auth.status !== 'authenticated') return fail(request, reply, 401, 'AUTH_REQUIRED', '请提供有效的设备令牌。');
      const withdraw = withdrawSchema.safeParse(request.query.withdraw);
      if (!withdraw.success) return fail(request, reply, 400, 'INVALID_MANIFEST', '撤下选项格式无效。');
      const input = publishPreviewSchema.safeParse(request.body);
      if (!input.success) return fail(request, reply, 400, 'INVALID_MANIFEST', '文档清单格式无效。');
      const { target, documents } = input.data;
      // 与发布提交使用相同的范围规则；越界清单会让“撤下”清单失真，直接拒绝。
      const outOfScope = documents.some((doc) => {
        if (target.scope === 'doc' && doc.documentId !== target.documentId) return true;
        if (target.treePath === undefined) return doc.treePath !== undefined;
        if (!doc.treePath || !doc.treePath.endsWith(`/${doc.documentId}`)) return true;
        return !(target.treePath === '/' || target.treePath === doc.treePath ||
          doc.treePath.startsWith(`${target.treePath}/`));
      });
      if (outOfScope) return fail(request, reply, 400, 'INVALID_MANIFEST', '文档不在本次发布范围内。');
      const epoch = Number(currentEpoch.get() ?? 0);
      if (request.query.automatic === '1') {
        const error = checkAutoPostDevice(db, auth.device.id, epoch);
        if (error) return fail(request, reply, 403, error, '当前设备不能自动发布。');
        if (!hasConfirmedAutoRoot(db, auth.device.id, epoch, target)) {
          return fail(request, reply, 403, 'FORBIDDEN', '请先确认当前设备的目录发布。');
        }
        const baselines = documents.flatMap((doc) => {
          const baseline = getAutoPostBaseline(db, target, doc);
          if (baseline && checkDynamicScope(db, baseline.expectedRevisionId, doc.dynamicScope)) return [];
          return baseline === undefined ? [] : [{ documentId: doc.documentId, ...baseline }];
        });
        const blocked = documents.flatMap((doc) => {
          const baseline = getAutoPostBaseline(db, target, doc);
          return baseline && checkDynamicScope(db, baseline.expectedRevisionId, doc.dynamicScope)
            ? [{ documentId: doc.documentId, code: 'DYNAMIC_SCOPE_EXPANDED' }] : [];
        });
        return ok(request, { epoch, ...computePostDiff(db, target, documents, false, true), baselines, blocked });
      }
      return ok(request, { epoch, ...computePostDiff(db, target, documents, withdraw.data !== '0', request.query.metadata === '1') });
    });
}
