import { randomBytes } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import Database from 'better-sqlite3';
import { liveBlogPost, readableBlogPost } from '../publish/blog-discovery.js';
import { buildApp } from '../app.js';
import type { Config } from '../config.js';
import { openDatabase } from '../db.js';
import { isSetupComplete } from '../http/setup.js';

export type RestoreCheck = { name: string; ok: boolean; detail: string };

/** 恢复目录必须在在线数据目录之外，避免覆盖正在使用的数据库和资源。 */
export function assertRestoreDestination(liveDataDir: string, restoreDir: string): void {
  const target = resolve(restoreDir);
  const fromLive = relative(liveDataDir, target);
  if (!isAbsolute(fromLive) && fromLive !== '..' && !fromLive.startsWith('..' + sep)) {
    throw new Error(`恢复目录不能位于在线数据目录内：${target}`);
  }
}

/** 只比较两边的记录，不运行原站迁移，不把短码、授权凭据或正文写入报告。 */
export function compareRestoreAccess(liveDir: string, restoreDir: string): RestoreCheck {
  const name = '回切前差异';
  let connection: Database.Database | undefined;
  try {
    assertRestoreDestination(liveDir, restoreDir);
    const db = connection = new Database(resolve(liveDir, 'db.sqlite'), { readonly: true, fileMustExist: true });
    db.pragma('query_only = ON');
    db.prepare('ATTACH DATABASE ? AS restored').run(resolve(restoreDir, 'db.sqlite'));
    const count = (sql: string) => db.prepare('SELECT count(*) FROM (' + sql + ')').pluck().get() as number;
    // 旧站缺少新权限表时，不能默认其批准过备份中的任何管理授权。
    const has = (table: string) => db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const changes = db.transaction(() => {
      const different = (fields: string, table: string, where = '') =>
        count(`SELECT ${fields} FROM restored.${table} ${where}` +
          (has(table) ? ` EXCEPT SELECT ${fields} FROM main.${table} ${where}` : ''));
      return [
        ['分享', different('publication_id, short_id, visibility, password_hash, expires_at, burn_after_read, burned_at',
          'shares', 'WHERE revoked_at IS NULL')],
        ['设备', different('id, token_hash, auto_publish, epoch', 'devices', 'WHERE revoked_at IS NULL')],
        ['管理授权', different('device_id, scope, token_hash', 'device_permissions', 'WHERE approved_at IS NOT NULL')],
        ['作者登录', different('token_hash, expires_at', 'admin_sessions', 'WHERE expires_at > ' + Date.now())],
        ['未领取授权', different('device_code_hash, expires_at', 'device_authorizations',
          'WHERE claimed_device_id IS NULL AND approved_at IS NOT NULL AND expires_at > ' + Date.now())],
        // 防止旧备份没有新设的暂停，导致切回后自动发出内部改稿。
        ['文档暂停', has('document_protection') ? count(`SELECT document_id FROM main.document_protection WHERE paused = 1
          EXCEPT SELECT document_id FROM restored.document_protection WHERE paused = 1`) : 0],
        ['历史暂停', has('history_pauses') ? count(`SELECT scope FROM main.history_pauses WHERE paused = 1
          EXCEPT SELECT scope FROM restored.history_pauses WHERE paused = 1`) : 0],
        ['博客文章', different('publication_id, alias, discoverable, indexable, auto_update_paused', 'posts', "WHERE status = 'active'")],
        ['启用目录', different('id, notebook_id, path', 'blog_roots', 'WHERE enabled = 1')],
        ['公开留言', different('id, publication_id', 'comments', "WHERE status = 'approved'")],
        ['发布版本', different('id, current_revision_id, comments_enabled', 'publications')],
        ['原站新增去向', count('SELECT id FROM main.publications EXCEPT SELECT id FROM restored.publications')],
      ] as const;
    })().filter(([, n]) => n > 0);
    return { name, ok: !changes.length, detail: changes.length
      ? changes.map(([label, n]) => label + ' ' + n).join('、')
      : '已比对的范围内未发现差异，仍须在停写后核对授权与新增内容。' };
  } catch {
    return { name, ok: false, detail: '无法与原站数据核对。请保留隔离，另行核实撤权、焚毁、暂停和新增内容。' };
  } finally {
    connection?.close();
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
      // 目录节点和停用目录内的文章本就不应对读者返回 200。
      const alias = db.prepare(`SELECT po.alias ${liveBlogPost} AND r.has_body = 1 AND ${readableBlogPost} LIMIT 1`)
        .pluck().get() as string | undefined;
      if (!alias) return { ok: true, detail: '备份中没有可供读者访问的文章' };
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
