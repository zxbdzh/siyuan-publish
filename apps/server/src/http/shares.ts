import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256HexSchema } from '@siyuan-publish/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import { prepareArticleHtml } from '../render/article-body.js';
import { renderArticlePage } from '../render/article-page.js';
import { contentSecurityPolicy } from '../render/page-security.js';
import type { StaticManifest } from '../static-assets.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';

const shortIdPattern = /^[A-Za-z0-9_-]{22}$/;
const inlineImages = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const shareRevisions = `FROM shares s JOIN publications p ON p.id = s.publication_id
  JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id`;
const canReadShare = `s.short_id = ? AND p.kind = 'share' AND s.visibility = 'link' AND r.state = 'active'
  AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)`;

/** 阅读页需要的主题与站点信息，由 app 启动时读一次清单后注入。 */
export type PageContext = {
  manifest: StaticManifest;
  theme: string;
  darkTheme: string;
  codeTheme: string;
  codeDarkTheme: string;
  siteName?: string | undefined;
};

function privateResponse(reply: FastifyReply) {
  return reply.header('cache-control', 'private, no-store').header('x-robots-tag', 'noindex')
    .header('referrer-policy', 'no-referrer').header('x-content-type-options', 'nosniff');
}

export function registerShareRoutes(app: FastifyInstance, db: AppDatabase, dataDir: string,
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>, page: PageContext) {
  const findPage = db.prepare(`SELECT r.title, r.html ${shareRevisions} WHERE ${canReadShare}`);
  const findAsset = db.prepare(`SELECT a.mime, a.storage_key AS storageKey, a.size ${shareRevisions}
    JOIN revision_assets ra ON ra.revision_id = r.id
    JOIN assets a ON a.hash = ra.asset_hash
    WHERE ${canReadShare} AND a.hash = ? LIMIT 1`);
  // 博客文章公开，只要资源仍被某篇在线文章当作当前版本引用就允许匿名读取。
  const findPostAsset = db.prepare(`SELECT a.mime, a.storage_key AS storageKey, a.size
    FROM assets a JOIN revision_assets ra ON ra.asset_hash = a.hash
    JOIN revisions r ON r.id = ra.revision_id AND r.state = 'active'
    JOIN publications p ON p.id = r.publication_id AND p.kind = 'post' AND p.current_revision_id = r.id
    JOIN posts po ON po.publication_id = p.id AND po.status = 'active'
    WHERE a.hash = ? LIMIT 1`);
  // 作者预览历史版本时，只按该版本引用的资源放行，不改变匿名读取的当前版本边界。
  const findRevisionAsset = db.prepare(`SELECT a.mime, a.storage_key AS storageKey, a.size
    FROM revision_assets ra JOIN assets a ON a.hash = ra.asset_hash
    WHERE ra.revision_id = ? AND a.hash = ? LIMIT 1`);
  const revoke = db.prepare('UPDATE shares SET revoked_at = COALESCE(revoked_at, ?) WHERE publication_id = ?');

  app.get<{ Params: { shortId: string } }>('/p/:shortId', async (request, reply) => {
    const { shortId } = request.params;
    const share = shortIdPattern.test(shortId) ? findPage.get(shortId, Date.now()) as { title: string; html: string } | undefined : undefined;
    const nonce = randomBytes(16).toString('base64');
    privateResponse(reply).type('text/html; charset=utf-8').header('content-security-policy', contentSecurityPolicy(nonce));
    if (!share) {
      return reply.code(404).send(renderArticlePage({
        title: '分享不可用', html: null, nonce, ...page, unavailableText: '请向分享者获取有效链接。',
      }));
    }
    const body = prepareArticleHtml(share.html, { share: shortId });
    return reply.send(renderArticlePage({
      title: share.title, html: body.html, features: body.features, nonce, ...page,
    }));
  });

  app.get<{ Params: { hash: string; filename: string }; Querystring: { share?: unknown; preview?: unknown } }>(
    '/assets/:hash/:filename', async (request, reply) => {
      const { hash, filename } = request.params;
      const { share, preview } = request.query;
      privateResponse(reply).header('content-security-policy', "default-src 'none'; sandbox");
      const missing = () => reply.code(404).type('text/plain; charset=utf-8').send('资源不可用');
      if (!sha256HexSchema.safeParse(hash).success) return missing();
      // 带凭据时只按分享授权，未撤销即拒绝；历史预览需要作者会话；不带凭据时按在线文章授权。
      const asset = typeof share === 'string'
        ? (shortIdPattern.test(share) ? findAsset.get(share, Date.now(), hash) : undefined)
        : typeof preview === 'string' && /^[0-9a-f-]{36}$/.test(preview) && authorAuth.getAuthor(request)
          ? findRevisionAsset.get(preview, hash)
          : findPostAsset.get(hash);
      const resolved = asset as { mime: string; storageKey: string; size: number } | undefined;
      if (!resolved) return missing();
      let file;
      try {
        file = await open(join(dataDir, resolved.storageKey), 'r');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missing();
        throw error;
      }
      // 用户上传的 HTML、SVG 等主动内容只能下载，文件名只用于下载提示。
      const inline = inlineImages.has(resolved.mime);
      const encoded = encodeURIComponent(filename).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
      return reply.type(inline ? resolved.mime : 'application/octet-stream').header('content-length', resolved.size)
        .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`)
        .send(file.createReadStream());
    });

  app.patch<{ Params: { id: string } }>('/api/shares/:id', { bodyLimit: 4096 }, async (request, reply) => {
    privateResponse(reply);
    const fail = (status: number, code: string, message: string) =>
      reply.code(status).send({ code, message, data: null, requestId: request.id });
    if (!authorAuth.getAuthor(request)) return fail(401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    if (!authorAuth.isSiteJsonWrite(request)) return fail(403, 'CSRF_CHECK_FAILED', '请从本站提交。');
    if (!z.object({ revoked: z.literal(true) }).strict().safeParse(request.body).success) {
      return fail(400, 'BAD_REQUEST', '请提供有效的撤销请求。');
    }
    if (!revoke.run(Date.now(), request.params.id).changes) return fail(404, 'NOT_FOUND', '找不到该分享。');
    return { code: 0, message: '', data: null, requestId: request.id };
  });
}
