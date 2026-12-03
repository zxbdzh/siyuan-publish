import { randomUUID } from 'node:crypto';
import { documentIdSchema } from '@siyuan-publish/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import { blogRootsOverlap, normalizeBlogPath, type BlogRootScope } from '../publish/blog-coverage.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';
import { randomToken } from './auth-tokens.js';
import { blogRootSourceQuery, readBlogRootSource } from './blog-source.js';
import { blogRootManagementPage } from './blog-root-page.js';

const rootFields = z.object({
  navName: z.string().trim().min(1).max(100),
  sortOrder: z.number().int().min(0).max(9999),
});
const createInput = rootFields.extend({
  notebookId: documentIdSchema,
  path: z.string().max(1024),
  sortOrder: rootFields.shape.sortOrder.default(0),
}).strict();
const updateInput = rootFields.extend({ enabled: z.boolean() }).partial().strict()
  .refine((value) => Object.keys(value).length > 0);

type RootRow = Omit<BlogRootScope, 'enabled'> & {
  id: string;
  navName: string;
  sortOrder: number;
  enabled: 0 | 1;
};

function rootView(row: RootRow) {
  return { ...row, enabled: row.enabled === 1 };
}

export function registerBlogRootRoutes(app: FastifyInstance, db: AppDatabase,
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>) {
  const columns = 'id, notebook_id AS notebookId, path, nav_name AS navName, sort_order AS sortOrder, enabled';
  const listRoots = db.prepare(`SELECT ${columns} FROM blog_roots ORDER BY sort_order, created_at, id`);
  const getRoot = db.prepare(`SELECT ${columns} FROM blog_roots WHERE id = ?`);
  const addRoot = db.prepare(`INSERT INTO blog_roots (id, notebook_id, path, nav_name, sort_order, created_at, updated_at)
    VALUES (@id, @notebookId, @path, @navName, @sortOrder, @now, @now)
    ON CONFLICT (notebook_id, path) DO NOTHING`);
  const updateRoot = db.prepare(`UPDATE blog_roots SET nav_name = COALESCE(@navName, nav_name),
    sort_order = COALESCE(@sortOrder, sort_order), enabled = COALESCE(@enabled, enabled), updated_at = @now
    WHERE id = @id RETURNING ${columns}`);

  function ok(request: FastifyRequest, data: unknown) {
    return { code: 0, message: '', data, requestId: request.id };
  }

  function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
    return reply.code(status).send({ code, message, data: null, requestId: request.id });
  }

  function requireAuthor(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'no-store');
    if (!authorAuth.getAuthor(request)) return fail(request, reply, 401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    if (request.method !== 'GET' && !authorAuth.isSiteJsonWrite(request)) {
      return fail(request, reply, 403, 'CSRF_CHECK_FAILED', '请从本站博客根目录管理页提交。');
    }
    return undefined;
  }

  app.get<{ Querystring: Record<string, unknown> }>('/admin/blog-roots', async (request, reply) => {
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    const source = readBlogRootSource(request.query);
    if (!authorAuth.getAuthor(request)) {
      // 登录往返必须带回来源，否则作者确认前要先重新右键一次。
      return reply.redirect(`/auth/github?next=blog-roots${source ? `&${blogRootSourceQuery(source)}` : ''}`);
    }
    const nonce = randomToken();
    return reply.header('content-security-policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`)
      .type('text/html; charset=utf-8').send(blogRootManagementPage(nonce, source));
  });

  app.get('/api/blog-roots', async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    const roots = (listRoots.all() as RootRow[]).map(rootView);
    const enabled = roots.filter((root) => root.enabled);
    return ok(request, roots.map((root) => ({ ...root,
      overlapIds: root.enabled ? enabled.filter((other) => other.id !== root.id && blogRootsOverlap(root, other))
        .map((other) => other.id) : [],
    })));
  });

  app.post('/api/blog-roots', { bodyLimit: 8192 }, async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    const input = createInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请检查笔记本 ID、根路径、导航名称和顺序。');
    const path = normalizeBlogPath(input.data.path);
    if (path === undefined) return fail(request, reply, 400, 'BAD_REQUEST', '根路径须填写思源内部路径，或留空使用整个笔记本。');
    const id = randomUUID();
    const result = addRoot.run({ ...input.data, id, path, now: Date.now() });
    if (!result.changes) return fail(request, reply, 409, 'BLOG_ROOT_EXISTS', '这个博客根目录已存在，可以在列表中编辑或重新启用。');
    return reply.code(201).send(ok(request, rootView(getRoot.get(id) as RootRow)));
  });

  app.patch<{ Params: { id: string } }>('/api/blog-roots/:id', { bodyLimit: 4096 }, async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    const input = updateInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请提供有效的导航名称、顺序或启用状态。');
    const { navName, sortOrder, enabled } = input.data;
    // 来源保持固定，停用后仍可恢复原入口；未提交的字段保留原值。
    const row = updateRoot.get({ id: request.params.id, navName: navName ?? null, sortOrder: sortOrder ?? null,
      enabled: enabled === undefined ? null : Number(enabled), now: Date.now() }) as RootRow | undefined;
    if (!row) return fail(request, reply, 404, 'NOT_FOUND', '找不到该博客根目录。');
    return ok(request, rootView(row));
  });
}
