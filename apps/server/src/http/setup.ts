import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.js';
import type { AppDatabase } from '../db.js';

export const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9-]{1,39}$/;
export const SETUP_COMPLETE_PAGE = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>初始化完成</title><h1>初始化完成</h1><p><a href="/auth/github">使用 GitHub 登录</a></p></html>';

export function registerSetupRoutes(app: FastifyInstance, db: AppDatabase, config: Config, setupToken: string): void {
  app.get('/setup', async (_request, reply) => {
    if (isSetupComplete(db)) return reply.redirect('/setup/complete', 303);
    return reply.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>初始化</title><h1>初始化发布站</h1>
<form id="setup"><label>GitHub 登录名 <input name="githubLogin" required maxlength="39" autocomplete="username"></label>
<label>Setup 令牌 <input name="setupToken" required autocomplete="off"></label><button>完成初始化</button></form><p id="result" role="status"></p>
<script>
document.querySelector('#setup').addEventListener('submit', async (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(event.currentTarget));
  const response = await fetch('/api/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fields) });
  if (response.redirected) { location.assign(response.url); return; }
  const result = await response.json().catch(() => null);
  document.querySelector('#result').textContent = result?.message || '提交失败，请检查令牌';
});
</script></html>`);
  });

  app.get('/setup/complete', async (_request, reply) => {
    if (!isSetupComplete(db)) return reply.code(404).send();
    return reply.type('text/html; charset=utf-8').send(SETUP_COMPLETE_PAGE);
  });

  app.post<{ Body: unknown }>('/api/setup', async (request, reply) => {
    if (isSetupComplete(db)) return reply.code(409).send({ code: 'SETUP_COMPLETE', message: '初始化已完成' });
    if (!isSetupPayload(request.body)) return reply.code(403).send({ code: 'SETUP_TOKEN_INVALID', message: 'Setup 令牌无效或已过期' });
    if (typeof request.body.githubLogin !== 'string' || !GITHUB_LOGIN_PATTERN.test(request.body.githubLogin)) {
      return reply.code(400).send({ code: 'INVALID_GITHUB_LOGIN', message: 'GitHub 登录名格式无效' });
    }
    if (!config.siteUrl || !config.githubClientId || !config.githubClientSecret) {
      return reply.code(400).send({ code: 'OAUTH_CONFIG_REQUIRED', message: '请配置 SITE_URL、GITHUB_CLIENT_ID 和 GITHUB_CLIENT_SECRET' });
    }
    if (config.nodeEnv === 'production' && new URL(config.siteUrl).protocol !== 'https:') {
      return reply.code(400).send({ code: 'HTTPS_REQUIRED', message: '生产环境的 SITE_URL 必须使用 HTTPS' });
    }

    const githubLogin = request.body.githubLogin;
    db.transaction(() => {
      const now = Date.now();
      db.prepare("INSERT INTO site_settings (key, value, updated_at) VALUES ('author_github_login', ?, ?)").run(githubLogin, now);
      db.prepare("INSERT INTO site_settings (key, value, updated_at) VALUES ('setup_complete', 'true', ?)").run(now);
    })();
    return reply.redirect('/setup/complete', 303);
  });

  function isSetupPayload(body: unknown): body is { setupToken: string; githubLogin: unknown } {
    if (!body || typeof body !== 'object' || !('setupToken' in body) || typeof body.setupToken !== 'string') return false;
    const candidate = Buffer.from(body.setupToken);
    const expected = Buffer.from(setupToken);
    // 仅初始化期间接受当前启动令牌；服务重启会轮换令牌，等长比较使用恒定时间算法。
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  }
}

export function isSetupComplete(db: AppDatabase): boolean {
  return db.prepare("SELECT 1 FROM site_settings WHERE key = 'setup_complete' AND value = 'true'").get() !== undefined;
}
