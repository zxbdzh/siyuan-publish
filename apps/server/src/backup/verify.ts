import { randomBytes } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { buildApp } from '../app.js';
import type { Config } from '../config.js';
import { openDatabase } from '../db.js';
import { isSetupComplete } from '../http/setup.js';

export type RestoreCheck = { name: string; ok: boolean; detail: string };

/** 恢复目录必须在在线数据目录之外，避免覆盖正在使用的数据库和资源。 */
export function assertRestoreDestination(liveDataDir: string, restoreDir: string): void {
  const live = resolve(liveDataDir);
  const target = resolve(restoreDir);
  if (target === live || target.startsWith(`${live}${sep}`)) {
    throw new Error(`恢复目录不能位于在线数据目录内：${target}`);
  }
}

/**
 * 隔离实例自检：用恢复出来的数据启动临时应用，只发只读请求。
 * 覆盖 DESIGN 13.3 的检查项：首页、文章、搜索、评论、权限，以及插件发布是否关闭。
 */
export async function verifyRestoredDataDir(options: { dataDir: string; config: Config }): Promise<RestoreCheck[]> {
  const db = await openDatabase(options.dataDir);
  const app = buildApp({
    config: { ...options.config, dataDir: options.dataDir, restoreMode: true },
    db, setupToken: randomBytes(16).toString('base64url'), logger: false,
  });
  const checks: RestoreCheck[] = [];
  const record = async (name: string, run: () => Promise<{ ok: boolean; detail: string }>) => {
    try {
      checks.push({ name, ...(await run()) });
    } catch (error) {
      checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  };
  const expectStatus = async (name: string, method: 'GET' | 'POST', url: string, status: number) => {
    await record(name, async () => {
      const response = await app.inject({ method, url });
      return { ok: response.statusCode === status, detail: `HTTP ${response.statusCode}（期望 ${status}）` };
    });
  };

  try {
    await record('初始化状态', async () => ({
      ok: isSetupComplete(db), detail: isSetupComplete(db) ? '已初始化' : '备份中没有初始化标记',
    }));
    await record('首页', async () => {
      const response = await app.inject({ url: '/' });
      return { ok: response.statusCode === 200 && response.body.includes('<html'), detail: `HTTP ${response.statusCode}` };
    });
    await record('文章', async () => {
      const alias = db.prepare("SELECT alias FROM posts WHERE status = 'active' LIMIT 1").pluck().get() as string | undefined;
      if (!alias) return { ok: true, detail: '备份中没有已发布文章' };
      const response = await app.inject({ url: `/blog/${encodeURIComponent(alias)}` });
      return { ok: response.statusCode === 200, detail: `HTTP ${response.statusCode}` };
    });
    await record('搜索', async () => {
      const response = await app.inject({ url: '/search' });
      return { ok: response.statusCode === 200, detail: `HTTP ${response.statusCode}` };
    });
    await record('评论', async () => {
      const id = db.prepare('SELECT id FROM publications LIMIT 1').pluck().get() as string | undefined;
      if (!id) return { ok: true, detail: '备份中没有页面' };
      const response = await app.inject({ url: `/api/comments?publicationId=${encodeURIComponent(id)}` });
      // 评论未开启时公开接口返回 404，也说明路由和鉴权正常。
      return { ok: response.statusCode === 200 || response.statusCode === 404, detail: `HTTP ${response.statusCode}` };
    });
    await expectStatus('权限', 'GET', '/api/stats', 401);
    await expectStatus('插件发布关闭', 'POST', '/api/publish/jobs', 404);
    await record('恢复模式标记', async () => {
      const response = await app.inject({ url: '/healthz' });
      const body = response.json() as { restoreMode?: boolean };
      return { ok: response.statusCode === 200 && body.restoreMode === true, detail: `HTTP ${response.statusCode}` };
    });
  } finally {
    await app.close();
    db.close();
  }
  return checks;
}
