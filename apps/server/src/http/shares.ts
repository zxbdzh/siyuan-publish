import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { documentIdSchema, sha256HexSchema, sharePasswordSchema } from '@siyuan-publish/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import type { Config } from '../config.js';
import { prepareArticleHtml } from '../render/article-body.js';
import { escapeHtml, renderArticlePage } from '../render/article-page.js';
import { generatedCover } from '../render/share-image.js';
import { contentSecurityPolicy } from '../render/page-security.js';
import type { StaticManifest } from '../static-assets.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';
import { hashSharePassword, matchesSharePassword } from './publish-upload.js';
import { createRateLimit } from './rate-limit.js';

const shortIdPattern = /^[A-Za-z0-9_-]{22}$/;
const inlineImages = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const shareRevisions = `FROM shares s JOIN publications p ON p.id = s.publication_id
  JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id`;
const canReadShare = `s.short_id = ? AND p.kind = 'share' AND r.state = 'active'
  AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)`;
type ActiveShare = { revisionId: string; documentId: string; visibility: 'link' | 'public' | 'password'; passwordHash: string | null };
const sessionSeconds = 12 * 60 * 60;
// 未配置站点名时的标题兜底，与博客端保持一致。
const defaultSiteName = '思源发布站';
const cookieName = (shortId: string) => `__Host-siyuan-read-${shortId}`;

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

/**
 * 公开分享的封面取正文首图。站内资源必须带分享短码，匿名请求才能通过授权；
 * 外部图片直接可用，相对路径和数据地址一律放弃（R1）。
 */
function shareCover(html: string, siteUrl: string | undefined, shortId: string): string | undefined {
  const src = /<img\b[^>]*\bsrc="([^"]+)"/i.exec(html)?.[1];
  if (!src) return undefined;
  if (/^https?:\/\//i.test(src)) return src;
  return src.startsWith('/') && siteUrl
    ? `${siteUrl}${src}${src.includes('?') ? '&' : '?'}share=${shortId}` : undefined;
}

export function registerShareRoutes(app: FastifyInstance, db: AppDatabase, dataDir: string,
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>, page: PageContext,
  config: Pick<Config, 'siteUrl' | 'shareUrl' | 'authorName'>, homeHref = '/') {
  const active = db.prepare(`SELECT r.id AS revisionId, p.document_id AS documentId, s.visibility,
    s.password_hash AS passwordHash ${shareRevisions} WHERE ${canReadShare}`);
  const mainDocument = db.prepare('SELECT title, html, summary FROM revisions WHERE id = ?');
  const extraDocument = db.prepare('SELECT title, html FROM share_revision_documents WHERE revision_id = ? AND document_id = ?');
  const directory = db.prepare(`SELECT document_id AS documentId, title, tree_path AS treePath FROM share_revision_documents
    WHERE revision_id = ? ORDER BY position`);
  const findAsset = db.prepare(`SELECT a.mime, a.storage_key AS storageKey, a.size
    FROM revision_assets ra JOIN assets a ON a.hash = ra.asset_hash
    WHERE ra.revision_id = ? AND a.hash = ? LIMIT 1`);
  const signingKey = randomBytes(32);
  const visitorLimit = createRateLimit(10, 60_000);
  const linkLimit = createRateLimit(60, 60_000);
  let verifying = 0;
  const findShare = (shortId: string) => shortIdPattern.test(shortId)
    ? active.get(shortId, Date.now()) as ActiveShare | undefined : undefined;
  // 签名绑定当前密码摘要；改密无需清理会话表，之前的凭据立即无效。
  const sign = (shortId: string, hash: string, expiry: number) => createHmac('sha256', signingKey)
    .update(JSON.stringify([shortId, hash, expiry])).digest();
  function mayRead(request: FastifyRequest, shortId: string, share: ActiveShare): boolean {
    if (share.visibility !== 'password') return true;
    if (!share.passwordHash) return false;
    const prefix = `${cookieName(shortId)}=`;
    const cookies = request.headers.cookie?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(prefix));
    const match = cookies?.length === 1 ? /^(\d{10,13})\.([\w-]{43})$/.exec(cookies[0]!.slice(prefix.length)) : null;
    if (!match || Number(match[1]) <= Date.now()) return false;
    return timingSafeEqual(sign(shortId, share.passwordHash, Number(match[1])), Buffer.from(match[2]!, 'base64url'));
  }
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
  const changePassword = db.prepare(`UPDATE shares SET visibility = 'password', password_hash = ?
    WHERE publication_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`);
  const sharePath = (shortId: string) => `/p/${shortId}`;
  const documentPath = (shortId: string, documentId: string) => `${sharePath(shortId)}?doc=${encodeURIComponent(documentId)}`;
  /** 封面依次取正文首图、生成的标题卡；分享没有题头图，版本号用当前修订。 */
  const coverOf = async (document: { title: string; html: string }, siteUrl: string | undefined,
    shortId: string, revisionId: string) => {
    const first = shareCover(document.html, siteUrl, shortId);
    if (first || !siteUrl) return first;
    const generated = await generatedCover(dataDir, { title: document.title,
      siteName: page.siteName ?? defaultSiteName, siteUrl, version: revisionId });
    return generated ? `${siteUrl}/static/${generated}` : undefined;
  };

  function passwordPage(reply: FastifyReply, shortId: string, status: number, message: string, requested?: unknown) {
    const nonce = randomBytes(16).toString('base64');
    const docId = documentIdSchema.safeParse(requested);
    const destination = docId.success ? `<input type="hidden" name="doc" value="${docId.data}">` : '';
    privateResponse(reply).type('text/html; charset=utf-8')
      .header('content-security-policy', contentSecurityPolicy(nonce).replace("form-action 'none'", "form-action 'self'"));
    return reply.code(status).send(renderArticlePage({ ...page, title: '此分享需要密码', html: null, nonce,
      trackVisits: false, homeHref, shareUnlock: `<form method="post" action="${sharePath(shortId)}/unlock">
      <p id="share-password-message"${status === 401 && message === '请输入分享者提供的密码。' ? '' : ' role="alert"'}>${escapeHtml(message)}</p>
      <label for="share-password">分享密码</label>
      <input id="share-password" name="password" type="password" autocomplete="current-password"
        aria-describedby="share-password-message" required maxlength="128">${destination}
      <button type="submit">打开分享</button></form>`,
    }));
  }

  app.get<{ Params: { shortId: string }; Querystring: { doc?: unknown } }>('/p/:shortId', async (request, reply) => {
    const { shortId } = request.params;
    const share = findShare(shortId);
    const requested = request.query.doc;
    if (share && !mayRead(request, shortId, share)) return passwordPage(reply, shortId, 401, '请输入分享者提供的密码。', requested);
    const selected = !share ? undefined : requested === undefined || requested === share.documentId
      ? mainDocument.get(share.revisionId)
      : documentIdSchema.safeParse(requested).success ? extraDocument.get(share.revisionId, requested) : undefined;
    const document = selected as { title: string; html: string; summary?: string | null } | undefined;
    const nonce = randomBytes(16).toString('base64');
    privateResponse(reply).type('text/html; charset=utf-8').header('content-security-policy', contentSecurityPolicy(nonce));
    if (!share || !document) {
      return reply.code(404).send(renderArticlePage({
        title: '分享不可用', html: null, nonce, ...page, homeHref,
        unavailableText: '请向分享者获取有效链接。',
      }));
    }
    const entries = directory.all(share.revisionId) as Array<{ documentId: string; title: string; treePath: string }>;
    const paths = new Set(entries.map((entry) => entry.treePath));
    const navigation = entries.length > 1 ? `<nav class="share-directory" aria-label="分享文档">
      <details open><summary>分享文档 <span>${entries.length}</span></summary><ul>${entries.map((entry) => {
        // 用内部 ID 路径统计已分享的祖先，不向访客发送范围外标题。深层条目仍保留标题宽度。
        let depth = 0;
        let path = entry.treePath;
        while (path.lastIndexOf('/') > 0) {
          path = path.slice(0, path.lastIndexOf('/'));
          if (paths.has(path)) depth++;
        }
        return `<li><a class="share-depth-${Math.min(depth, 4)}" href="${documentPath(shortId, entry.documentId)}"
          title="${escapeHtml(entry.title)}"${entry.documentId === (requested ?? share.documentId) ? ' aria-current="page"' : ''}>${escapeHtml(entry.title)}</a></li>`;
      }).join('')}</ul></details></nav>` : '';
    const body = prepareArticleHtml(document.html, { share: shortId });
    // 只有设为公开的普通分享才输出分享卡；仅链接和密码分享保持无 og 标签（R1、AC2）。
    // 分域部署时分享页在分享域上，规范地址必须跟着分享域走。
    const siteUrl = (config.shareUrl ?? config.siteUrl)?.replace(/\/$/, '');
    const meta = share.visibility !== 'public' ? undefined : {
      description: document.summary ?? undefined,
      url: siteUrl ? `${siteUrl}${requested === undefined || requested === share.documentId
        ? sharePath(shortId) : documentPath(shortId, requested as string)}` : undefined,
      image: await coverOf(document, siteUrl, shortId, share.revisionId),
      author: config.authorName ?? page.siteName,
    };
    return reply.send(renderArticlePage({
      title: document.title, html: body.html, features: body.features, nonce, ...page, homeHref,
      ...(meta ? { meta } : {}),
      ...(navigation ? { shareDirectory: navigation } : {}),
    }));
  });

  app.register(async (routes) => {
    routes.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 },
      (_request, body, done) => done(null, body));
    routes.post<{ Params: { shortId: string }; Body: string }>('/p/:shortId/unlock', { bodyLimit: 4096 }, async (request, reply) => {
      privateResponse(reply);
      const { shortId } = request.params;
      const share = findShare(shortId);
      if (!share || share.visibility !== 'password' || !share.passwordHash) return reply.code(404).send('分享不可用');
      if (request.headers['sec-fetch-site'] === 'cross-site') return reply.code(403).send('请从分享页提交密码');
      const params = typeof request.body === 'string' ? new URLSearchParams(request.body) : new URLSearchParams();
      const passwords = params.getAll('password');
      const requested = params.get('doc');
      const password = sharePasswordSchema.safeParse(passwords.length === 1 ? passwords[0] : undefined);
      if (!password.success) return passwordPage(reply, shortId, 400, '请输入有效的分享密码。', requested);
      if (verifying >= 4 || !visitorLimit.allow(request.ip) || !linkLimit.allow(shortId)) {
        return passwordPage(reply.header('retry-after', '60'), shortId, 429, '尝试次数过多，请稍后再试。', requested);
      }
      verifying++;
      try {
        if (!await matchesSharePassword(password.data, share.passwordHash)) {
          return passwordPage(reply, shortId, 401, '密码不正确。', requested);
        }
      } finally { verifying--; }
      // 异步校验期间也可能改密、撤销或过期。只给仍有效的当前密码发凭据。
      if (findShare(shortId)?.passwordHash !== share.passwordHash) return reply.code(404).send('分享不可用');
      const expiry = Date.now() + sessionSeconds * 1000;
      const value = `${expiry}.${sign(shortId, share.passwordHash, expiry).toString('base64url')}`;
      // 阅读页与 /assets 共用；不写 Max-Age，浏览器会话结束即不再保留。
      const docId = documentIdSchema.safeParse(requested);
      return reply.header('set-cookie', `${cookieName(shortId)}=${value}; Path=/; HttpOnly; SameSite=Lax; Secure`)
        .redirect(docId.success ? documentPath(shortId, docId.data) : sharePath(shortId), 303);
    });
  });

  app.get<{ Params: { hash: string; filename: string }; Querystring: { share?: unknown; preview?: unknown } }>(
    '/assets/:hash/:filename', async (request, reply) => {
      const { hash, filename } = request.params;
      const { share, preview } = request.query;
      privateResponse(reply).header('content-security-policy', "default-src 'none'; sandbox");
      const missing = () => reply.code(404).type('text/plain; charset=utf-8').send('资源不可用');
      if (!sha256HexSchema.safeParse(hash).success) return missing();
      // 带分享凭据的请求只按该分享授权，不能降级为博客公开附件或作者预览。
      const owner = typeof share === 'string' ? findShare(share) : undefined;
      const asset = share !== undefined
        ? typeof share === 'string' && owner && mayRead(request, share, owner) ? findAsset.get(owner.revisionId, hash) : undefined
        : preview !== undefined
          ? typeof preview === 'string' && /^[0-9a-f-]{36}$/.test(preview) && authorAuth.getAuthor(request)
            ? findRevisionAsset.get(preview, hash) : undefined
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
    const input = z.union([z.object({ revoked: z.literal(true) }).strict(),
      z.object({ password: sharePasswordSchema }).strict()]).safeParse(request.body);
    if (!input.success) return fail(400, 'BAD_REQUEST', '请提供有效的撤销或改密请求。');
    const changed = 'revoked' in input.data ? revoke.run(Date.now(), request.params.id)
      : changePassword.run(await hashSharePassword(input.data.password), request.params.id, Date.now());
    if (!changed.changes) return fail(404, 'NOT_FOUND', '找不到该分享。');
    return { code: 0, message: '', data: null, requestId: request.id };
  });
}
