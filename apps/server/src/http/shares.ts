import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { load } from 'cheerio';
import { sha256HexSchema } from '@siyuan-publish/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';

const shortIdPattern = /^[A-Za-z0-9_-]{22}$/;
const inlineImages = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const shareRevisions = `FROM shares s JOIN publications p ON p.id = s.publication_id
  JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id`;
const canReadShare = `s.short_id = ? AND p.kind = 'share' AND s.visibility = 'link' AND r.state = 'active'
  AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)`;
const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function privateResponse(reply: FastifyReply) {
  return reply.header('cache-control', 'private, no-store').header('x-robots-tag', 'noindex')
    .header('referrer-policy', 'no-referrer').header('x-content-type-options', 'nosniff');
}

function page(title: string, body: string, nonce: string) {
  const text = title.replace(/[&<>]/g, (value) => escapes[value]!);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text}</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; font: 100%/1.75 system-ui, sans-serif; }
  body { margin: 0; color: CanvasText; background: Canvas; }
  main { max-inline-size: 46rem; margin: auto; padding: clamp(1rem, 5vw, 3rem); overflow-wrap: anywhere; }
  main > h1 { margin-block: 0 1.5rem; line-height: 1.25; }
  article { border-block-start: 1px solid color-mix(in srgb, CanvasText 20%, Canvas); padding-block-start: 1rem; }
  article img { max-inline-size: 100%; height: auto; }
  article pre, article table { display: block; max-inline-size: 100%; overflow-x: auto; }
  article pre, article blockquote { margin-inline: 0; padding: .75rem 1rem; background: color-mix(in srgb, CanvasText 6%, Canvas); }
  article th, article td { padding: .25rem .5rem; border: 1px solid color-mix(in srgb, CanvasText 20%, Canvas); }
  article .ref-unavailable { text-decoration: underline dotted; }
</style>
</head>
<body><main><h1>${text}</h1>${body}</main></body>
</html>`;
}

function shareBody(html: string, shortId: string) {
  const $ = load(html, {}, false);
  // 附件地址必须携带当前分享凭据，内容哈希本身不代表访问权限。
  for (const [tag, attr] of [['img', 'src'], ['a', 'href']] as const) {
    $(`${tag}[${attr}^="/assets/"]`).each((_, element) => {
      const node = $(element);
      node.attr(attr, `${node.attr(attr)}?share=${shortId}`);
    });
  }
  return `<article>${$.html()}</article>`;
}

export function registerShareRoutes(app: FastifyInstance, db: AppDatabase, dataDir: string,
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>) {
  const findPage = db.prepare(`SELECT r.title, r.html ${shareRevisions} WHERE ${canReadShare}`);
  const findAsset = db.prepare(`SELECT a.mime, a.storage_key AS storageKey, a.size ${shareRevisions}
    JOIN revision_assets ra ON ra.revision_id = r.id
    JOIN assets a ON a.hash = ra.asset_hash
    WHERE ${canReadShare} AND a.hash = ? LIMIT 1`);
  const revoke = db.prepare('UPDATE shares SET revoked_at = COALESCE(revoked_at, ?) WHERE publication_id = ?');

  app.get<{ Params: { shortId: string } }>('/p/:shortId', async (request, reply) => {
    const { shortId } = request.params;
    const share = shortIdPattern.test(shortId) ? findPage.get(shortId, Date.now()) as { title: string; html: string } | undefined : undefined;
    const nonce = randomBytes(16).toString('base64');
    privateResponse(reply).type('text/html; charset=utf-8').header('content-security-policy',
      `default-src 'none'; img-src 'self' https: http:; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    if (!share) return reply.code(404).send(page('分享不可用', '<p>请向分享者获取有效链接。</p>', nonce));
    return reply.send(page(share.title, shareBody(share.html, shortId), nonce));
  });

  app.get<{ Params: { hash: string; filename: string }; Querystring: { share?: unknown } }>(
    '/assets/:hash/:filename', async (request, reply) => {
      const { hash, filename } = request.params;
      const { share } = request.query;
      privateResponse(reply).header('content-security-policy', "default-src 'none'; sandbox");
      const missing = () => reply.code(404).type('text/plain; charset=utf-8').send('资源不可用');
      if (typeof share !== 'string' || !shortIdPattern.test(share) || !sha256HexSchema.safeParse(hash).success) return missing();
      const asset = findAsset.get(share, Date.now(), hash) as { mime: string; storageKey: string; size: number } | undefined;
      if (!asset) return missing();
      let file;
      try {
        file = await open(join(dataDir, asset.storageKey), 'r');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missing();
        throw error;
      }
      // 用户上传的 HTML、SVG 等主动内容只能下载，文件名只用于下载提示。
      const inline = inlineImages.has(asset.mime);
      const encoded = encodeURIComponent(filename).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
      return reply.type(inline ? asset.mime : 'application/octet-stream').header('content-length', asset.size)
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
