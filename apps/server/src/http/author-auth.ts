import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ManagementScope } from '@siyuan-publish/shared';
import type { Config } from '../config.js';
import type { AppDatabase } from '../db.js';
import { hashToken, randomToken, TOKEN_PATTERN } from './auth-tokens.js';
import { blogRootSourceQuery, readBlogRootSource } from './blog-source.js';
import { adminCss } from './device-page.js';
import { mobilePlatform } from './device-auth.js';
import { GITHUB_LOGIN_PATTERN } from './setup.js';

export const GITHUB_CALLBACK_PATH = '/auth/github/callback';
const STATE_TTL_SECONDS = 600;
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_PENDING_LOGINS = 1024;
// 单个来源最多同时挂起的登录请求；否则匿名请求可刷满全局上限，让正常登录一直 503。
const MAX_PENDING_LOGINS_PER_IP = 8;
const githubToken = z.object({ access_token: z.string().min(1) });
const githubUser = z.object({
  id: z.number().int().positive().safe(),
  login: z.string().regex(GITHUB_LOGIN_PATTERN),
});
type Author = { githubId: string; login: string };

// 作者管理首页只补入口列表，其余沿用设备页建立的浅色后台基线。
const adminPageCss = `
.links { list-style: none; margin: 8px 0 0; padding: 0; }
.links a { display: flex; align-items: center; min-height: 44px; padding: 12px 0; border-bottom: 1px solid var(--line); font-weight: 600; }
.links li:last-child a { border-bottom: 0; }
`;

function readToken(request: FastifyRequest, name: string): string | undefined {
  const matches = request.headers.cookie?.split(';').map((entry) => entry.trim()).filter((entry) => entry.startsWith(`${name}=`));
  const value = matches?.length === 1 ? matches[0]?.slice(name.length + 1) : undefined;
  return value && TOKEN_PATTERN.test(value) ? value : undefined;
}

export function registerAuthorAuthRoutes(app: FastifyInstance, db: AppDatabase, config: Config, githubFetch: typeof fetch) {
  const siteUrl = config.siteUrl ? new URL(config.siteUrl) : undefined;
  const secure = siteUrl?.protocol === 'https:';
  const sessionCookie = secure ? '__Host-siyuan-session' : 'siyuan-session';
  const stateCookie = secure ? '__Host-siyuan-oauth' : 'siyuan-oauth';
  // 单实例只保留短期登录请求，重启后须重新发起；限制数量避免匿名入口无限占用内存。
  // ipKey 只存摘要，用于按来源限额，不保留原始 IP。
  const pending = new Map<string, { verifierHash: string; expiresAt: number; destination: string; ipKey: string }>();

  function setCookie(reply: FastifyReply, name: string, value: string, maxAge: number): void {
    reply.header('set-cookie', `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
  }

  const configured = siteUrl && (secure || (config.nodeEnv !== 'production' && siteUrl.protocol === 'http:'))
    && config.githubClientId && config.githubClientSecret
    ? { callbackUrl: new URL(GITHUB_CALLBACK_PATH, siteUrl).href, clientId: config.githubClientId, clientSecret: config.githubClientSecret }
    : undefined;

  function noStore(reply: FastifyReply): FastifyReply {
    return reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
  }

  function authError(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
    return reply.code(status).send({ code, message, data: null, requestId: request.id });
  }

  function getAuthor(request: FastifyRequest): Author | undefined {
    const token = readToken(request, sessionCookie);
    if (!token) return undefined;
    return db.prepare(`SELECT author.github_id AS githubId, author.login
      FROM admin_sessions AS session CROSS JOIN author_account AS author
      WHERE session.token_hash = ? AND session.expires_at > ? AND author.id = 1`)
      .get(hashToken(token), Date.now()) as Author | undefined;
  }

  function isSiteJsonWrite(request: FastifyRequest): boolean {
    // 浏览器写请求以部署配置为准，不能按请求的 Host 判断来源。
    const contentType = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    return !!siteUrl && request.headers.origin === siteUrl.origin && contentType === 'application/json';
  }

  const createSession = db.transaction((user: z.infer<typeof githubUser>, token: string) => {
    const githubId = String(user.id);
    const now = Date.now();
    const author = db.prepare('SELECT github_id AS githubId FROM author_account WHERE id = 1').get() as Pick<Author, 'githubId'> | undefined;
    if (author) {
      // 绑定后只认稳定的 GitHub ID，改名或旧登录名被其他人使用都不会改变归属。
      if (author.githubId !== githubId) return false;
      db.prepare('UPDATE author_account SET login = ? WHERE id = 1').run(user.login);
    } else {
      const expected = db.prepare("SELECT value FROM site_settings WHERE key = 'author_github_login'").pluck().get() as string | undefined;
      if (expected?.toLowerCase() !== user.login.toLowerCase()) return false;
      db.prepare('INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, ?, ?, ?)').run(githubId, user.login, now);
    }
    db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(now);
    db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), hashToken(token), now, now + SESSION_TTL_SECONDS * 1000, now);
    return true;
  });

  app.get<{ Querystring: Record<string, unknown> }>('/auth/github', async (request, reply) => {
    noStore(reply);
    if (!configured) {
      return authError(request, reply, 503, 'OAUTH_CONFIG_REQUIRED', 'GitHub 登录配置无效，请检查 SITE_URL 和 OAuth App 凭据。');
    }
    const now = Date.now();
    const ipKey = hashToken(request.ip);
    let sameIp = 0;
    for (const [state, attempt] of pending) {
      if (attempt.expiresAt <= now) pending.delete(state);
      else if (attempt.ipKey === ipKey) sameIp++;
    }
    if (sameIp >= MAX_PENDING_LOGINS_PER_IP || pending.size >= MAX_PENDING_LOGINS) {
      return reply.code(503).type('text/plain; charset=utf-8').send('登录请求过多，请稍后重试。');
    }

    const state = randomToken();
    const verifier = randomToken();
    const verifierHash = hashToken(verifier);
    // 只允许回到站内固定页面，回调不接受任意跳转地址；博客根目录页只放行校验过的来源参数。
    const source = readBlogRootSource(request.query);
    const publication = z.string().uuid().safeParse(request.query.publication);
    const destination = request.query.next === 'devices' ? '/admin/devices'
      : request.query.next === 'history-batches' ? '/admin/history?batches'
      : request.query.next === 'history' ? '/admin/history' + (publication.success ? '?publication=' + publication.data : '')
      : request.query.next === 'blog-roots'
        ? `/admin/blog-roots${source ? `?${blogRootSourceQuery(source)}` : ''}` : '/admin';
    pending.set(hashToken(state), { verifierHash, expiresAt: now + STATE_TTL_SECONDS * 1000, destination, ipKey });
    setCookie(reply, stateCookie, verifier, STATE_TTL_SECONDS);

    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.search = new URLSearchParams({
      client_id: configured.clientId,
      redirect_uri: configured.callbackUrl,
      state,
      code_challenge: verifierHash,
      code_challenge_method: 'S256',
      scope: '',
      allow_signup: 'false',
    }).toString();
    return reply.redirect(authorize.href);
  });

  app.get<{ Querystring: Record<string, unknown> }>(GITHUB_CALLBACK_PATH, async (request, reply) => {
    noStore(reply);
    const { state, code, error } = request.query;
    const stateKey = typeof state === 'string' && TOKEN_PATTERN.test(state) ? hashToken(state) : undefined;
    const attempt = stateKey ? pending.get(stateKey) : undefined;
    const verifier = readToken(request, stateCookie);
    if (!stateKey || !attempt || attempt.expiresAt <= Date.now() || !verifier || hashToken(verifier) !== attempt.verifierHash) {
      return authError(request, reply, 400, 'OAUTH_STATE_INVALID', '登录请求无效或已过期，请返回首页重新登录。');
    }
    // 在调用 GitHub 前消费 state，避免重复回调或并发请求沿用同一次登录。
    pending.delete(stateKey);
    setCookie(reply, stateCookie, '', 0);
    if (error === 'access_denied') return reply.redirect('/', 303);
    if (!configured || typeof code !== 'string' || !code || error !== undefined) {
      return authError(request, reply, 400, 'OAUTH_CALLBACK_INVALID', 'GitHub 未完成授权，请重新登录。');
    }

    let user: z.infer<typeof githubUser>;
    try {
      const exchanged = await githubFetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json' },
        body: new URLSearchParams({
          client_id: configured.clientId, client_secret: configured.clientSecret, code,
          redirect_uri: configured.callbackUrl, code_verifier: verifier,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!exchanged.ok) throw new Error('GitHub token exchange failed');
      const { access_token: accessToken } = githubToken.parse(await exchanged.json());
      const identity = await githubFetch('https://api.github.com/user', {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${accessToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!identity.ok) throw new Error('GitHub user lookup failed');
      user = githubUser.parse(await identity.json());
    } catch {
      // 上游响应可能含凭据，日志只写固定提示。
      request.log.warn('GitHub OAuth exchange or identity lookup failed');
      return authError(request, reply, 502, 'GITHUB_OAUTH_FAILED', 'GitHub 登录失败，请返回首页重试。');
    }

    const token = randomToken();
    if (!createSession.immediate(user, token)) {
      return authError(request, reply, 403, 'AUTHOR_ACCOUNT_REQUIRED', '此 GitHub 账号不是本站作者，请切换账号后重试。');
    }
    setCookie(reply, sessionCookie, token, SESSION_TTL_SECONDS);
    return reply.redirect(attempt.destination, 303);
  });

  app.get('/api/auth/session', async (request, reply) => {
    noStore(reply);
    const author = getAuthor(request);
    if (!author) return authError(request, reply, 401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    return { code: 0, message: '', data: author, requestId: request.id };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    noStore(reply);
    if (!isSiteJsonWrite(request)) {
      return authError(request, reply, 403, 'CSRF_CHECK_FAILED', '请从本站管理页退出登录。');
    }
    const token = readToken(request, sessionCookie);
    if (token) db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hashToken(token));
    setCookie(reply, sessionCookie, '', 0);
    return { code: 0, message: '', data: null, requestId: request.id };
  });

  app.get('/admin', async (request, reply) => {
    noStore(reply);
    const author = getAuthor(request);
    if (!author) return reply.redirect('/');
    const nonce = randomToken();
    reply.header('content-security-policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`);
    return reply.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>作者管理</title>
<style nonce="${nonce}">${adminCss}${adminPageCss}</style>
<header><a href="/">返回站点</a></header>
<main>
<h1>作者管理</h1>
<p class="muted">已登录 GitHub：${author.login}</p>
<section aria-labelledby="manage-title">
<h2 id="manage-title">管理</h2>
<ul class="links">
<li><a href="/admin/devices">设备授权与管理</a></li>
<li><a href="/admin/blog-roots">博客根目录</a></li>
<li><a href="/admin/history">发布历史</a></li>
</ul>
</section>
<section aria-labelledby="account-title">
<h2 id="account-title">账号</h2>
<div class="actions"><button id="logout" type="button">退出登录</button></div>
<p id="result" role="status"></p>
</section>
</main>
<script nonce="${nonce}">
const button = document.querySelector('#logout');
button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    const response = await fetch('/api/auth/logout', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    });
    if (response.ok) { location.replace('/'); return; }
  } catch {}
  document.querySelector('#result').textContent = '退出失败，请重试。';
  button.disabled = false;
});
</script>
</html>`);
  });

  // 发布令牌也用于后台同步。管理操作只认作者另行批准的专用凭据，撤权后立即生效。
  function hasPermission(request: FastifyRequest, scope: ManagementScope, desktopOnly: boolean): boolean {
    if (config.restoreMode) return false;
    const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
    if (!token) return false;
    const platform = db.prepare(`SELECT d.platform FROM device_permissions g JOIN devices d ON d.id = g.device_id
      WHERE g.token_hash = ? AND g.scope = ? AND g.approved_at IS NOT NULL AND d.revoked_at IS NULL`)
      .pluck().get(hashToken(token), scope);
    return typeof platform === 'string' && (!desktopOnly || !mobilePlatform.test(platform));
  }
  function requireManagement(request: FastifyRequest, reply: FastifyReply, scope: ManagementScope, desktopOnly = false) {
    noStore(reply);
    // 显式提供了管理凭据时不能借浏览器里残留的作者会话绕过撤权。
    if (request.headers.authorization) {
      if (hasPermission(request, scope, desktopOnly)) return;
    } else if (getAuthor(request)) {
      if (request.method === 'GET' || isSiteJsonWrite(request)) return;
      return authError(request, reply, 403, 'CSRF_CHECK_FAILED', '请从本站提交。');
    }
    return authError(request, reply, 401, 'AUTH_REQUIRED', '请重新核对管理权限。');
  }
  return { getAuthor, isSiteJsonWrite, requireManagement };
}
