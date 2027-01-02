import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { documentIdSchema, sha256HexSchema, sharePasswordSchema } from '@siyuan-publish/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import type { Config } from '../config.js';
import { BURN_SESSION_MS } from '../publish/burn.js';
import { readableBlogPost } from '../publish/blog-discovery.js';
import { shareReading } from '../publish/share-reading.js';
import { collectionView } from '../render/collection.js';
import { createTopics } from '../publish/topics.js';
import { recommendedReading } from '../render/topics.js';
import { hashToken } from './auth-tokens.js';
import { removeSearchIndex } from '../search/index.js';
import { prepareArticleHtml } from '../render/article-body.js';
import { escapeHtml, renderArticlePage } from '../render/article-page.js';
import { generatedCover } from '../render/share-image.js';
import { contentSecurityPolicy } from '../render/page-security.js';
import type { StaticManifest } from '../static-assets.js';
import { loadOrCreateBurnSessionKey } from '../share-session-key.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';
import { hashSharePassword, matchesSharePassword } from './publish-upload.js';
import { createRateLimit } from './rate-limit.js';

const shortIdPattern = /^[A-Za-z0-9_-]{22}$/;
const inlineImages = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const shareRevisions = `FROM shares s JOIN publications p ON p.id = s.publication_id
  LEFT JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id`;
const canReadShare = `s.short_id = ? AND p.kind = 'share'
  AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)`;
// 焚毁后正文版本仍在，但状态已改成 withdrawn；这里按当前版本关联，由 burned_at 决定能否阅读。
type ActiveShare = { publicationId: string; revisionId: string | null; documentId: string;
  visibility: 'link' | 'public' | 'password'; passwordHash: string | null;
  burnAfterRead: number; burnedAt: number | null; expiresAt: number | null; createdAt: number; seq: number; commentsEnabled: number };
const sessionSeconds = 12 * 60 * 60;
const lookupInput = z.object({
  documentId: documentIdSchema, offset: z.number().int().min(0).max(2000).default(0),
  query: z.string().trim().max(100).optional(), titlesOnly: z.boolean().optional(),
  since: z.number().int().positive().optional(), resume: documentIdSchema.optional(), check: z.boolean().optional(),
}).strict();
// 未配置站点名时的标题兜底，与博客端保持一致。
const defaultSiteName = '思源发布站';
const cookieName = (shortId: string) => `__Host-siyuan-read-${shortId}`;
const burnCookieName = (shortId: string) => `__Host-siyuan-burn-${shortId}`;

/** 阅读页需要的主题与站点信息，由 app 启动时读一次清单后注入。 */
export type PageContext = {
  manifest: StaticManifest;
  theme: string;
  darkTheme: string;
  codeTheme: string;
  codeDarkTheme: string;
  commentEmail?: boolean;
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
  const active = db.prepare(`SELECT p.id AS publicationId, r.id AS revisionId, p.document_id AS documentId,
    s.visibility, s.password_hash AS passwordHash, s.burn_after_read AS burnAfterRead,
    s.burned_at AS burnedAt, s.expires_at AS expiresAt, r.seq, r.created_at AS createdAt, p.comments_enabled AS commentsEnabled
    ${shareRevisions} WHERE ${canReadShare} AND (r.state = 'active' OR s.burned_at IS NOT NULL)`);
  const mainDocument = db.prepare('SELECT title, html, summary FROM revisions WHERE id = ?');
  const extraDocument = db.prepare('SELECT title, html FROM share_revision_documents WHERE revision_id = ? AND document_id = ?');
  const reading = shareReading(db);
  const topics = createTopics(db);
  const lookupLimit = createRateLimit(60, 60_000);
  const findAsset = db.prepare(`SELECT a.mime, a.storage_key AS storageKey, a.size
    FROM revision_assets ra JOIN assets a ON a.hash = ra.asset_hash
    WHERE ra.revision_id = ? AND a.hash = ? LIMIT 1`);
  const signingKey = randomBytes(32);
  // 焚毁阅读窗口跨服务重启仍有效；与密码会话的进程密钥分开，避免延长密码解锁期限。
  const burnSigningKey = loadOrCreateBurnSessionKey(dataDir);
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
  // 焚毁会话：cookie 绑定这次焚毁的时间戳，窗口内可继续翻多篇目录，窗口结束一律拦下。
  // 独立持久密钥只签焚毁会话；密码分享仍用每进程签名密钥，不跨重启延长解锁。
  const burnSign = (shortId: string, burnedAt: number, expiry: number) => createHmac('sha256', burnSigningKey)
    .update(JSON.stringify([shortId, `burn:${burnedAt}`, expiry])).digest();
  function burnSessionValid(request: FastifyRequest, shortId: string, burnedAt: number): boolean {
    const expiry = burnedAt + BURN_SESSION_MS;
    if (expiry <= Date.now()) return false;
    const prefix = `${burnCookieName(shortId)}=`;
    const cookies = request.headers.cookie?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(prefix));
    const match = cookies?.length === 1 ? /^(\d{10,13})\.([\w-]{43})$/.exec(cookies[0]!.slice(prefix.length)) : null;
    if (!match || Number(match[1]) !== expiry) return false;
    return timingSafeEqual(burnSign(shortId, burnedAt, expiry), Buffer.from(match[2]!, 'base64url'));
  }
  // 查询、附件和留言均逐次验证短链接、密码版本与焚毁会话。查询不会认领焚毁机会。
  function readable(request: FastifyRequest, shortId: string, documentId?: string) {
    const share = findShare(shortId);
    if (!share?.revisionId || !mayRead(request, shortId, share)) return;
    if (share.burnAfterRead && !share.burnedAt) return;
    if (share.burnedAt !== null && !burnSessionValid(request, shortId, share.burnedAt)) return;
    if (documentId !== undefined && documentId !== share.documentId && !reading.get(share.revisionId, documentId)) return;
    return { ...share, revisionId: share.revisionId };
  }

  app.post<{ Params: { shortId: string } }>('/p/:shortId/contents', { bodyLimit: 2048 }, async (request, reply) => {
    privateResponse(reply);
    const input = lookupInput.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ message: '请检查查找条件。' });
    const { shortId } = request.params;
    const share = readable(request, shortId, input.data.documentId);
    if (!share) return reply.code(404).send({ message: '无法继续阅读，请重新打开分享。' });
    if (input.data.check) return { seq: share.seq, mode: share.burnAfterRead ? 'burn' : share.visibility };
    if (input.data.query && !lookupLimit.allow(hashToken(request.ip))) {
      return reply.code(429).send({ message: '查找太频繁，请稍后再试。' });
    }
    const { resume } = input.data;
    const last = resume && !share.burnAfterRead ? reading.get(share.revisionId, resume) : undefined;
    const changes = reading.list(share.revisionId, input.data);
    return { ...changes, seq: share.seq, ...(last ? { resume: { title: last.title, documentId: last.documentId, seq: last.seq } } : {}) };
  });
  // 博客文章公开，只要资源仍被某篇在线文章当作当前版本引用就允许匿名读取。
  const findPostAsset = db.prepare(`SELECT a.mime, a.storage_key AS storageKey, a.size
    FROM assets a JOIN revision_assets ra ON ra.asset_hash = a.hash
    JOIN revisions r ON r.id = ra.revision_id AND r.state = 'active'
    JOIN publications p ON p.id = r.publication_id AND p.kind = 'post' AND p.current_revision_id = r.id
    JOIN posts po ON po.publication_id = p.id AND po.status = 'active'
    JOIN documents d ON d.id = p.document_id
    WHERE a.hash = ? AND ${readableBlogPost} LIMIT 1`);
  // 作者预览历史版本时，只按该版本引用的资源放行，不改变匿名读取的当前版本边界。
  const findRevisionAsset = db.prepare(`SELECT a.mime, a.storage_key AS storageKey, a.size
    FROM revision_assets ra JOIN assets a ON a.hash = ra.asset_hash
    JOIN revisions r ON r.id = ra.revision_id
    LEFT JOIN shares s ON s.publication_id = r.publication_id
    WHERE ra.revision_id = ? AND a.hash = ? AND s.burned_at IS NULL LIMIT 1`);
  const revoke = db.prepare('UPDATE shares SET revoked_at = COALESCE(revoked_at, ?) WHERE publication_id = ?');
  // 条件更新让同时确认的浏览器只有一个能成为首读者。
  const burnShareNow = db.prepare(`UPDATE shares SET burned_at = ? WHERE short_id = ? AND burned_at IS NULL
    AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`);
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

  /** 阅后即焚的确认页：正文和这唯一一次机会，都要等读者亲手点过按钮才给出。 */
  function burnConfirmPage(reply: FastifyReply, shortId: string, requested?: unknown) {
    const nonce = randomBytes(16).toString('base64');
    const docId = documentIdSchema.safeParse(requested);
    const destination = docId.success ? `<input type="hidden" name="doc" value="${docId.data}">` : '';
    privateResponse(reply).type('text/html; charset=utf-8')
      .header('content-security-policy', contentSecurityPolicy(nonce).replace("form-action 'none'", "form-action 'self'"));
    return reply.send(renderArticlePage({ ...page, title: '这份分享只能打开一次', html: null, nonce,
      trackVisits: false, homeHref, shareUnlock: `<form method="post" action="${sharePath(shortId)}/burn">
      <p id="share-burn-message">确认后正文立即打开。此后的 12 小时内，你可以在当前浏览器继续阅读、翻页和取附件；其他浏览器无法访问。窗口结束后，本站会清理这条分享的历史正文与附件（整站备份中可能仍有副本）。</p>
      <button type="submit">查看并焚毁</button>${destination}</form>`,
    }));
  }

  /** 已焚毁的链接单独给一页：让访客知道内容被读掉了，而不是链接本身失效。 */
  function burnedPage(reply: FastifyReply) {
    const nonce = randomBytes(16).toString('base64');
    privateResponse(reply).type('text/html; charset=utf-8').header('content-security-policy', contentSecurityPolicy(nonce));
    return reply.code(410).send(renderArticlePage({ ...page, title: '这份分享已被查看并焚毁', html: null, nonce,
      trackVisits: false, homeHref,
      unavailableText: '这条分享已被读者打开，阅读窗口已结束或不属于此浏览器。内容已从本站清理；需要再看，请让分享者重新发送。' }));
  }

  app.get<{ Params: { shortId: string }; Querystring: { doc?: unknown; part?: unknown } }>('/p/:shortId', async (request, reply) => {
    const { shortId } = request.params;
    const share = findShare(shortId);
    const requested = request.query.doc;
    if (share && !mayRead(request, shortId, share)) return passwordPage(reply, shortId, 401, '请输入分享者提供的密码。', requested);
    // 阅后即焚：确认之前只给说明页，抓取程序拿不到正文，也不会消耗这次机会。
    if (share?.burnAfterRead === 1 && share.burnedAt === null) return burnConfirmPage(reply, shortId, requested);
    // 已焚毁：只放行发起焚毁的那个浏览器会话；窗口结束后顺手补清正文与附件。
    if (share && share.burnedAt !== null && !burnSessionValid(request, shortId, share.burnedAt)) {
      return burnedPage(reply);
    }
    const selected = !share || share.revisionId === null ? undefined
      : requested === undefined || requested === share.documentId
        ? mainDocument.get(share.revisionId)
        : documentIdSchema.safeParse(requested).success ? extraDocument.get(share.revisionId, requested) : undefined;
    const document = selected as { title: string; html: string; summary?: string | null } | undefined;
    const nonce = randomBytes(16).toString('base64');
    privateResponse(reply).type('text/html; charset=utf-8').header('content-security-policy', contentSecurityPolicy(nonce));
    if (!share || !document) {
      return reply.code(404).send(renderArticlePage({
        title: '分享不可用', html: null, nonce, ...page, homeHref: share && requested ? sharePath(shortId) : homeHref,
        ...(share && requested ? { homeLabel: '返回资料集' } : {}),
        unavailableText: '请向分享者获取有效链接。',
      }));
    }
    const id = (requested ?? share.documentId) as string;
    const part = /^[1-9]\d{0,2}$/.test(String(request.query.part)) ? Number(request.query.part) : 0;
    const context = reading.context(share.revisionId!, id, part);
    const collection = collectionView(sharePath(shortId), context, part > 0);
    const updatedAt = context ? context.current.changedAt : share.createdAt;
    const memberSeq = context?.current.seq ?? share.seq;
    const end = share.burnedAt === null ? share.expiresAt : Math.min(share.expiresAt ?? Infinity, share.burnedAt + BURN_SESSION_MS);
    const date = (time: number) => new Date(time).toLocaleString('zh-CN', { hour12: false });
    const note = [updatedAt && ((memberSeq > 1 ? '最近更新 ' : '发布于 ') + date(updatedAt)),
      end && ((share.burnAfterRead ? '本浏览器可读至 ' : '有效期至 ') + date(end))].filter(Boolean).join(' · ');
    // 密码进度还绑定本次解锁的会话。密钥和原短码都不写入浏览器存储。
    const cookie = request.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith(cookieName(shortId) + '='));
    const sessionEnd = share.visibility === 'password' ? Number(cookie?.split('=')[1]?.split('.')[0]) : 0;
    const progressKey = hashToken('reader:' + share.publicationId + (share.visibility === 'password' ? ':' + cookie : ''));
    const info = `<div class="reading-info" data-reading data-doc="${escapeHtml(id)}" data-seq="${share.seq}" data-content-seq="${memberSeq}"
      data-collection="${context?.total ?? 1}" data-end="${sessionEnd ? Math.min(end ?? Infinity, sessionEnd) : (end ?? '')}" data-mode="${share.burnAfterRead ? 'burn' : share.visibility}"
      ${share.burnAfterRead ? '' : 'data-progress="' + progressKey + '"'}>${escapeHtml(note)}</div>`;
    const body = prepareArticleHtml(document.html, { share: shortId });
    // 只有设为公开的普通分享才输出分享卡；仅链接和密码分享保持无 og 标签（R1、AC2）。
    // 分域部署时分享页在分享域上，规范地址必须跟着分享域走。
    const siteUrl = (config.shareUrl ?? config.siteUrl)?.replace(/\/$/, '');
    const meta = share.visibility !== 'public' || share.burnAfterRead ? undefined : {
      description: document.summary ?? undefined,
      url: siteUrl ? `${siteUrl}${requested === undefined || requested === share.documentId
        ? sharePath(shortId) : documentPath(shortId, requested as string)}` : undefined,
      image: await coverOf(document, siteUrl, shortId, share.revisionId!),
      author: config.authorName ?? page.siteName,
    };
    return reply.send(renderArticlePage({
      title: document.title, html: body.html, features: body.features, headings: body.headings, sharePage: true, nonce, ...page, homeHref,
      ...(meta ? { meta } : {}),
      ...(collection ? { shareDirectory: collection.shareDirectory, beforeTitle: collection.breadcrumb } : {}),
      afterArticle: (collection?.footer ?? '') + (share.burnAfterRead ? '' :
        recommendedReading(topics.recommended(topics.target(share.publicationId)), config.siteUrl)),
      readingInfo: info,
      ...(share.commentsEnabled && !share.burnAfterRead ? { discussion: {
        publicationId: share.publicationId, documentId: id, seq: memberSeq, email: !!page.commentEmail,
      } } : {}),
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

    // 焚毁：先把状态落库（并发确认只有一个时间戳胜出），再发会话凭据跳回正文。
    routes.post<{ Params: { shortId: string }; Body: string }>('/p/:shortId/burn', { bodyLimit: 4096 }, async (request, reply) => {
      privateResponse(reply);
      const { shortId } = request.params;
      const share = findShare(shortId);
      // 设了密码的分享必须先解锁，否则一个 POST 就能绕过密码看到正文。
      if (!share || share.burnAfterRead !== 1 || !mayRead(request, shortId, share)) return reply.code(404).send('分享不可用');
      if (request.headers['sec-fetch-site'] === 'cross-site') return reply.code(403).send('请从分享页确认');
      const params = typeof request.body === 'string' ? new URLSearchParams(request.body) : new URLSearchParams();
      const docId = documentIdSchema.safeParse(params.get('doc'));
      const now = Date.now();
      if (share.burnedAt !== null && !burnSessionValid(request, shortId, share.burnedAt)) return burnedPage(reply);
      const claimed = share.burnedAt === null && burnShareNow.run(now, shortId, now).changes === 1;
      const burned = findShare(shortId);
      if (!burned?.burnedAt) return reply.code(404).send('分享不可用');
      // 只有原子认领成功的首位浏览器能建立会话；重复提交必须携带已有会话。
      if (!claimed && !burnSessionValid(request, shortId, burned.burnedAt)) return burnedPage(reply);
      if (claimed) removeSearchIndex(db, burned.publicationId);
      const expiry = burned.burnedAt + BURN_SESSION_MS;
      const value = `${expiry}.${burnSign(shortId, burned.burnedAt, expiry).toString('base64url')}`;
      return reply.header('set-cookie', `${burnCookieName(shortId)}=${value}; Path=/; HttpOnly; SameSite=Lax; Secure`)
        .redirect(docId.success ? documentPath(shortId, docId.data) : sharePath(shortId), 303);
    });
  });

  app.get<{ Params: { hash: string; filename: string }; Querystring: { share?: unknown; preview?: unknown; embed?: unknown } }>(
    '/assets/:hash/:filename', async (request, reply) => {
      const { hash, filename } = request.params;
      const { share, preview, embed } = request.query;
      privateResponse(reply).header('content-security-policy', "default-src 'none'; sandbox");
      const missing = () => reply.code(404).type('text/plain; charset=utf-8').send('资源不可用');
      if (!sha256HexSchema.safeParse(hash).success) return missing();
      // 带分享凭据的请求只按该分享授权，不能降级为博客公开附件或作者预览。
      const owner = typeof share === 'string' ? readable(request, share) : undefined;
      const asset = share !== undefined
        ? owner
          ? findAsset.get(owner.revisionId, hash) : undefined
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
      if (embed === '1' && resolved.mime === 'text/html') {
        return reply.type('text/html; charset=utf-8')
          .header('content-disposition', 'inline')
          .header('content-security-policy', "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: https: http:; font-src 'self' data: https:; media-src 'self' https: http:; connect-src 'none'; frame-src https: http:; form-action 'none'; base-uri 'none'")
          .send(file.createReadStream());
      }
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
  return readable;
}
