import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { load } from 'cheerio';
import { manifestDocumentSchema, REVIEW_IMAGE_CHUNK, reviewImageChunk, sha256HexSchema } from '@siyuan-publish/shared';
import { PROTOCOL_VERSION, SHARE_CHANGE_PROTOCOL_VERSION, publishManifestSchema, publishPreviewSchema } from '@siyuan-publish/shared';
import { reviewLifetime, reviewPublication, verifiedReview } from '../publish/review.js';
import { sameShareFiles } from '../publish/share-change.js';
import { checkProtection, protectionVersion } from '../publish/document-protection.js';
import { renderDynamicSnapshots } from '../publish/dynamic-snapshots.js';
import { rewriteDocumentLinks } from '../publish/html-link-rewriter.js';
import { prepareArticleHtml } from '../render/article-body.js';
import { previewLayout } from '../render/article-page.js';
import { publicTagFilter } from '../publish/blog-discovery.js';
import { blogBodyMetadata } from '../publish/blog-metadata.js';
import type { AppDatabase } from '../db.js';
import { computePostDiff } from '../publish/post-diff.js';
import { checkAutoPostDevice, getAutoPostBaseline, hasConfirmedAutoRoot } from '../publish/auto-post.js';
import { authenticateDevice } from './device-auth.js';
import { checkDynamicScope } from '../publish/dynamic-scope.js';

function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ code, message, data: null, requestId: request.id });
}

function matchesBody(html: string, digest: string) {
  return Buffer.byteLength(html) <= 4 * 1024 * 1024 && createHash('sha256').update(html).digest('hex') === digest;
}
function ok(request: FastifyRequest, data: unknown) {
  return { code: 0, message: '', data, requestId: request.id };
}

/**
 * 设备接管前的差异预览（D24）：只读、不入队，插件据此让作者确认一次。
 * 清单里的正文不必上传，服务端只用元数据与摘要比对当前版本。
 */
export function registerPublishPreviewRoutes(app: FastifyInstance, db: AppDatabase, dataDir: string, publicTags: readonly string[] = []): void {
  const currentEpoch = db.prepare('SELECT epoch FROM publish_state WHERE id = 1').pluck();
  const visibleTag = publicTagFilter(publicTags);
  const currentTags = db.prepare(`SELECT t.name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id
    WHERE pt.publication_id = ? ORDER BY t.name`).pluck();
  // 与上传接口的 withdraw 同义：0 表示这次提交不会撤下缺席文章，也不恢复已下线文章。
  const withdrawSchema = z.enum(['0', '1']).optional();

  // 首次分享只排版作者点开的这一篇，既不接收分享密码，也不生成可访问的地址或发布凭证。
  const shareInput = z.object({ doc: manifestDocumentSchema, html: z.string(), notebookId: z.string().min(1),
    collection: z.boolean() }).strict();
  app.post('/api/publish/review/share', { bodyLimit: 10 * 1024 * 1024 }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const auth = authenticateDevice(db, request.headers.authorization);
    if (auth.status !== 'authenticated') return fail(request, reply, 401, 'AUTH_REQUIRED', '请重新绑定发布设备。');
    const input = shareInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'INVALID_MANIFEST', '分享预览格式无效。');
    const { doc, html, notebookId, collection } = input.data;
    if (!doc.htmlPath || !matchesBody(html, doc.digest)) {
      return fail(request, reply, 400, 'INVALID_MANIFEST', '预览正文与清单不一致。');
    }
    try {
      const cleaned = rewriteDocumentLinks(renderDynamicSnapshots(html, doc.av, notebookId), doc.assets);
      const layout = previewLayout(false, collection);
      return ok(request, { html: layout.render(doc.title, prepareArticleHtml(cleaned)), layoutCss: layout.layoutCss });
    } catch {
      return fail(request, reply, 400, 'INVALID_MANIFEST', '无法生成可核对的预览。');
    }
  });
  const reviewInput = z.object({ manifest: publishManifestSchema, html: z.string() }).strict();
  app.post<{ Querystring: { check?: string } }>('/api/publish/review', { bodyLimit: 10 * 1024 * 1024 }, async (request, reply) => {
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
        !matchesBody(html, doc.digest)) {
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
      const { signature, expiresAt, expanded, current } = review;
      const mode = request.query.check;
      if (mode !== undefined) {
        if ((mode !== 'link' && mode !== 'password') || !review.share || review.share.visibility !== mode) {
          return fail(request, reply, 409, 'BASE_CONFLICT', '访问方式已变化，请刷新链接。');
        }
        if (manifest.protectionVersion !== protectionVersion(db)) {
          return fail(request, reply, 409, 'PROTECTION_STALE', '暂停状态已变化，请重新核对。');
        }
        // 未签名清单不能放行暂停中的手动更新；此时仍要生成完整预览供作者确认。
        if (!review.share.burn && !expanded && !checkProtection(db, { ...manifest, review: undefined })) {
          const revision = manifest.baseRevisionId!;
          // 旧目录、结构化快照或未保存的题图无法证明一致时，仍交给正常提交流程。
          const unchanged = current.collection != null && doc.title === current.title && current.html === cleaned &&
            (doc.summary ?? null) === current.summary && !doc.titleImage && !doc.tags.length && !doc.av.length &&
            review.share.scope === JSON.stringify(doc.dynamicScope) &&
            !db.prepare('SELECT 1 FROM av_snapshots WHERE revision_id = ? AND av_id LIKE ?').get(revision, doc.documentId + '/%') &&
            sameShareFiles(db, revision, doc, current.collection > 0);
          return ok(request, { signature, expiresAt, expanded, unchanged });
        }
      }
      const tags = blog ? [...new Set(doc.tags.map(tag => tag.trim()).filter(visibleTag))].sort() : [];
      const previousTags = current.publicationId ? (currentTags.all(current.publicationId) as string[]).filter(visibleTag) : [];
      const layout = previewLayout(blog, (current.collection ?? 0) > 1);
      return ok(request, { signature, expiresAt, expanded, ...(review.share && { burnAfterRead: review.share.burn }), layoutCss: layout.layoutCss,
        title: doc.title, html: layout.render(doc.title, prepareArticleHtml(cleaned)),
        summary: blog ? doc.summary?.trim() || metadata?.autoSummary || doc.title : doc.summary ?? '', tags,
        previousTitle: current.title, previousHtml: layout.render(current.title, prepareArticleHtml(current.html)),
        previousTags, previousSummary: current.summary ?? '', bodyChanged: current.html !== cleaned });
    } catch {
      return fail(request, reply, 400, 'INVALID_MANIFEST', '无法生成可核对的预览。');
    }
  });

  const imageInput = z.object({ manifest: publishManifestSchema, signature: sha256HexSchema,
    expiresAt: z.number().int().positive().safe(), hash: sha256HexSchema, offset: z.number().int().nonnegative().safe() }).strict();
  const findImage = db.prepare(`SELECT a.mime, a.size, a.storage_key AS storageKey FROM assets a
    JOIN revision_assets ra ON ra.asset_hash = a.hash WHERE ra.revision_id = ? AND a.hash = ? LIMIT 1`);
  app.post('/api/publish/review/image', { bodyLimit: 10 * 1024 * 1024 }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const auth = authenticateDevice(db, request.headers.authorization);
    const input = imageInput.safeParse(request.body);
    if (auth.status !== 'authenticated' || (input.success && input.data.manifest.deviceId !== auth.device.id)) {
      return fail(request, reply, 401, 'AUTH_REQUIRED', '请用发起核对的设备查看。');
    }
    if (!input.success) return fail(request, reply, 400, 'INVALID_MANIFEST', '旧图请求无效。');
    const { manifest, hash, offset } = input.data;
    const review = verifiedReview(db, manifest, input.data);
    if (!review) return fail(request, reply, 409, 'BASE_CONFLICT', '请重新核对这一处。');
    const missing = () => fail(request, reply, 404, 'NOT_FOUND', '原图暂不可用。');
    // 同套资料集共用版本号，仍须确认此图直接出现在当前篇的线上正文中。
    const $ = load(review.current.html, {}, false);
    if (!$('img[src^="/assets/' + hash + '/"]').length) return missing();
    const asset = findImage.get(manifest.baseRevisionId, hash) as { mime: string; size: number; storageKey: string } | undefined;
    if (!asset || !reviewImageChunk.shape.mime.safeParse(asset.mime).success || !reviewImageChunk.shape.size.safeParse(asset.size).success ||
        offset >= asset.size || offset % REVIEW_IMAGE_CHUNK !== 0) return missing();
    const file = await open(join(dataDir, asset.storageKey), 'r').catch(() => undefined);
    if (!file) return missing();
    try {
      const part = Buffer.allocUnsafe(Math.min(REVIEW_IMAGE_CHUNK, asset.size - offset));
      const { bytesRead } = await file.read(part, 0, part.length, offset);
      if (bytesRead !== part.length) return missing();
      return ok(request, { mime: asset.mime, size: asset.size, bytes: part.toString('base64') });
    } finally { await file.close(); }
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
