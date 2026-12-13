import { createHmac, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';
import { authenticateDevice } from './device-auth.js';
import { createRateLimit } from './rate-limit.js';

/** 访问统计默认保留 90 天（D112）。 */
export const DEFAULT_VISIT_RETENTION_DAYS = 90;
const MAX_PATH_LENGTH = 300;
const MAX_TOP_PATHS = 20;
// 只接受站点内的路径：允许中文别名和 URL 编码，拒绝协议、查询串和目录穿越。
const pathPattern = /^\/(?:[\p{L}\p{N}._~%\-]+\/?)*$/u;
const visitsInput = z.object({
  path: z.string().min(1).max(MAX_PATH_LENGTH),
  referrer: z.string().max(2_048).optional(),
}).strict();
// 每次启动随机加盐，IP 只用于当天去重，不写入数据库。
const hashSalt = randomBytes(32);

const dayString = (time: number) => new Date(time).toISOString().slice(0, 10);

function deviceClass(userAgent: string): 'bot' | 'tablet' | 'mobile' | 'desktop' {
  if (/bot|crawler|spider|slurp|headless/i.test(userAgent)) return 'bot';
  if (/ipad|tablet|playbook|silk/i.test(userAgent)) return 'tablet';
  if (/mobile|iphone|android/i.test(userAgent)) return 'mobile';
  return 'desktop';
}

function normalizePath(value: string): string | undefined {
  const path = value.split('?')[0]?.split('#')[0] ?? '';
  if (!path.startsWith('/') || path.includes('//') || path.includes('\\') || path.includes('..')
    || !pathPattern.test(path)) return undefined;
  return path.length > 1 ? path.replace(/\/$/, '') : path;
}

/** 只保存来源域名；站内跳转不算来源，原始 URL 不落库（D42）。 */
function referrerHost(value: string | undefined, siteHosts: readonly string[]): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    const host = url.hostname.toLowerCase();
    return siteHosts.includes(host) ? '' : host.slice(0, 255);
  } catch {
    return '';
  }
}

/** 删除超过保留期的按天聚合行，返回删除行数。 */
export function pruneVisits(db: AppDatabase, retentionDays: number, now = Date.now()): number {
  const cutoff = dayString(now - retentionDays * 24 * 60 * 60 * 1000);
  return db.prepare('DELETE FROM visits_daily WHERE day < ?').run(cutoff).changes;
}

export type VisitOptions = { retentionDays?: number | undefined; siteUrl?: string | undefined; shareUrl?: string | undefined };

export function registerVisitRoutes(app: FastifyInstance, db: AppDatabase,
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>, options: VisitOptions = {}): void {
  const retentionDays = options.retentionDays ?? DEFAULT_VISIT_RETENTION_DAYS;
  // 博客域与独立分享域之间的跳转仍算站内来源。
  const siteHosts = [options.siteUrl, options.shareUrl]
    .flatMap((value) => value ? [new URL(value).hostname.toLowerCase()] : []);
  const record = db.prepare(`INSERT INTO visits_daily (day, path, referrer_host, device_class, count)
    VALUES (?, ?, ?, ?, 1)
    ON CONFLICT (day, path, referrer_host, device_class) DO UPDATE SET count = count + 1`);
  // 当天已记录的访客路径；只在内存里保留，重启后去重窗口重新开始。
  const seen = new Map<string, number>();
  const limiter = createRateLimit(120, 60 * 1000);
  let lastPruneDay = dayString(Date.now());
  pruneVisits(db, retentionDays);

  function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
    reply.header('cache-control', 'no-store');
    return reply.code(status).send({ code, message, data: null, requestId: request.id });
  }

  app.post('/api/visits', { bodyLimit: 4096 }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    // 作者本人和已授权设备的访问不计入（D128）；预取请求也不是真实阅读。
    if (authorAuth.getAuthor(request)) return reply.code(204).send();
    if (authenticateDevice(db, request.headers.authorization).status === 'authenticated') return reply.code(204).send();
    const purpose = request.headers['sec-purpose'] ?? request.headers['x-moz'];
    if (typeof purpose === 'string' && purpose.includes('prefetch')) return reply.code(204).send();
    const input = visitsInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '访问上报格式无效。');
    const path = normalizePath(input.data.path);
    if (!path) return fail(request, reply, 400, 'BAD_REQUEST', '访问路径无效。');
    const agent = request.headers['user-agent'] ?? '';
    const device = deviceClass(agent);
    // 爬虫不进入统计，避免热门文章被机器人刷高。
    if (device === 'bot') return reply.code(204).send();
    const ipHash = createHmac('sha256', hashSalt).update(request.ip).digest('hex');
    if (!limiter.allow(ipHash)) return fail(request, reply, 429, 'RATE_LIMITED', '请求太频繁，请稍后再试。');
    const now = Date.now();
    const day = dayString(now);
    if (day !== lastPruneDay) {
      lastPruneDay = day;
      pruneVisits(db, retentionDays, now);
    }
    const key = `${day}:${path}:${ipHash}`;
    const expiry = seen.get(key);
    if (expiry !== undefined && expiry > now) return reply.code(204).send();
    // 同一访客同一天同一路径只记一次；键值以当天结束为过期时间。
    if (seen.size > 100_000) {
      for (const [entry, until] of seen) if (until <= now) seen.delete(entry);
    }
    seen.set(key, new Date(now).setUTCHours(24, 0, 0, 0));
    record.run(day, path, referrerHost(input.data.referrer, siteHosts), device);
    return reply.code(204).send();
  });

  app.get('/api/stats', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!authorAuth.getAuthor(request) && !authorAuth.hasPermission(request, 'stats')) return fail(request, reply, 401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    const requested = Number((request.query as { days?: unknown }).days ?? 30);
    const days = Number.isInteger(requested) ? Math.min(Math.max(requested, 1), 365) : 30;
    const since = dayString(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);
    const series = db.prepare(`SELECT day, SUM(count) AS count FROM visits_daily
      WHERE day >= ? GROUP BY day ORDER BY day`).all(since) as Array<{ day: string; count: number }>;
    const total = db.prepare('SELECT COALESCE(SUM(count), 0) FROM visits_daily WHERE day >= ?').pluck().get(since) as number;
    const paths = db.prepare(`SELECT path, SUM(count) AS count FROM visits_daily
      WHERE day >= ? GROUP BY path ORDER BY count DESC, path LIMIT ?`).all(since, MAX_TOP_PATHS);
    const referrers = db.prepare(`SELECT referrer_host AS host, SUM(count) AS count FROM visits_daily
      WHERE day >= ? AND referrer_host <> '' GROUP BY referrer_host ORDER BY count DESC, host LIMIT ?`)
      .all(since, MAX_TOP_PATHS);
    const devices = db.prepare(`SELECT device_class AS deviceClass, SUM(count) AS count FROM visits_daily
      WHERE day >= ? GROUP BY device_class ORDER BY count DESC`).all(since);
    return { code: 0, message: '', data: { days, since, total, series, paths, referrers, devices }, requestId: request.id };
  });
}
