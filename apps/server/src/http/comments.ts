import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';
import type { CommentNotifier } from '../notifications/comment-notifier.js';
import type { EmailCrypto } from '../notifications/email.js';
import { createRateLimit } from './rate-limit.js';

const COMMENT_LIMIT = 5;
const COMMENT_WINDOW_MS = 10 * 60 * 1000;
// 每次启动随机加盐：IP 与 User-Agent 只用于去重和滥用排查，不保存原值，也不需要跨重启关联。
const hashSalt = randomBytes(32);
const hashValue = (value: string) => createHmac('sha256', hashSalt).update(value).digest('hex');

const publicationIdSchema = z.string().uuid();
const submitInput = z.object({
  publicationId: publicationIdSchema,
  parentId: z.string().uuid().optional(),
  nickname: z.string().trim().min(1).max(50),
  email: z.string().trim().toLowerCase().max(254).email().optional(),
  body: z.string().trim().min(1).max(2_000),
  // 蜜罐字段：正常访客看不到，填写即视为机器人。
  website: z.string().max(200).optional(),
}).strict();
const settingsInput = z.object({ publicationId: publicationIdSchema, enabled: z.boolean() }).strict();
const moderateInput = z.object({ status: z.enum(['approved', 'hidden', 'deleted']) }).strict();
const replyInput = z.object({ body: z.string().trim().min(1).max(2_000) }).strict();

type CommentRow = {
  id: string; publicationId: string; parentId: string | null; nickname: string; body: string;
  status: string; isAuthor: number; createdAt: number; emailEnc: string | null;
};

export type CommentOptions = { limit?: number; windowMs?: number; emailCrypto?: EmailCrypto; notifier?: CommentNotifier };

function publicView(row: CommentRow) {
  return { id: row.id, parentId: row.parentId, nickname: row.nickname, body: row.body,
    isAuthor: row.isAuthor === 1, createdAt: row.createdAt };
}

function authorView(row: CommentRow) {
  return { ...publicView(row), status: row.status };
}

export function registerCommentRoutes(app: FastifyInstance, db: AppDatabase,
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>, options: CommentOptions = {}) {
  const limiter = createRateLimit(options.limit ?? COMMENT_LIMIT, options.windowMs ?? COMMENT_WINDOW_MS);
  // 页面可达性：文章必须在线；分享必须未撤销、未过期。链接分享的页面 ID 本身就是访问凭据，
  // 邀请链接可评论；密码分享需要分享会话，当前没有该会话，公开接口不返回（D65）。
  const pageState = db.prepare(`SELECT p.comments_enabled AS commentsEnabled,
      (r.state = 'active') AS revisionActive,
      CASE p.kind
        WHEN 'post' THEN (SELECT po.status = 'active' FROM posts po WHERE po.publication_id = p.id)
        WHEN 'share' THEN (SELECT s.visibility IN ('public', 'link') AND s.revoked_at IS NULL
          AND (s.expires_at IS NULL OR s.expires_at > ?) FROM shares s WHERE s.publication_id = p.id)
      END AS reachable
    FROM publications p JOIN revisions r ON r.id = p.current_revision_id WHERE p.id = ?`);
  const publicationExists = db.prepare('SELECT 1 FROM publications WHERE id = ?').pluck();
  const parentComment = db.prepare('SELECT parent_id AS parentId, status FROM comments WHERE id = ? AND publication_id = ?');
  const insertComment = db.prepare(`INSERT INTO comments (id, publication_id, parent_id, nickname, email_enc, email_hash,
    body, status, ip_hash, user_agent_hash, created_at, approved_at, is_author)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const listApproved = db.prepare(`SELECT id, publication_id AS publicationId, parent_id AS parentId, nickname, body,
    status, is_author AS isAuthor, created_at AS createdAt, email_enc AS emailEnc FROM comments
    WHERE publication_id = ? AND status = 'approved' ORDER BY created_at, id`);
  // 管理端保留隐藏的评论，已删除的不再展示。
  const listForAuthor = db.prepare(`SELECT id, publication_id AS publicationId, parent_id AS parentId, nickname, body,
    status, is_author AS isAuthor, created_at AS createdAt, email_enc AS emailEnc FROM comments
    WHERE publication_id = ? AND status IN ('pending', 'approved', 'hidden') ORDER BY created_at DESC, id`);
  const findComment = db.prepare(`SELECT id, publication_id AS publicationId, parent_id AS parentId, nickname, body,
    status, is_author AS isAuthor, created_at AS createdAt, email_enc AS emailEnc FROM comments WHERE id = ?`);
  const moderate = db.prepare('UPDATE comments SET status = ?, approved_at = ? WHERE id = ?');
  const toggle = db.prepare('UPDATE publications SET comments_enabled = ?, updated_at = ? WHERE id = ?');

  function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
    reply.header('cache-control', 'no-store');
    return reply.code(status).send({ code, message, data: null, requestId: request.id });
  }

  function ok(request: FastifyRequest, data: unknown) {
    return { code: 0, message: '', data, requestId: request.id };
  }

  function requireAuthor(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'no-store');
    if (!authorAuth.getAuthor(request)) return fail(request, reply, 401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    if (!authorAuth.isSiteJsonWrite(request)) return fail(request, reply, 403, 'CSRF_CHECK_FAILED', '请从本站提交。');
    return undefined;
  }

  function commentable(publicationId: string) {
    const state = pageState.get(Date.now(), publicationId) as
      { commentsEnabled: number; revisionActive: number | null; reachable: number | null } | undefined;
    return state?.commentsEnabled === 1 && state.revisionActive === 1 && state.reachable === 1;
  }

  app.post('/api/comments', { bodyLimit: 8192 }, async (request, reply) => {
    const input = submitInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请填写昵称和留言内容。');
    const { publicationId, parentId, nickname, body, website } = input.data;
    // 蜜罐命中时返回与成功一致的响应，机器人无法据此调整；不落库。
    if (website) return reply.code(201).send(ok(request, { status: 'pending' }));
    if (!commentable(publicationId)) return fail(request, reply, 404, 'NOT_FOUND', '评论未开启或页面不可访问。');
    // 只允许回复已通过审核的顶层评论，避免待审核内容被引用后泄露。
    let rootId: string | null = null;
    if (parentId) {
      const parent = parentComment.get(parentId, publicationId) as { parentId: string | null; status: string } | undefined;
      if (!parent || parent.status !== 'approved') return fail(request, reply, 400, 'BAD_REQUEST', '回复的评论不存在。');
      rootId = parent.parentId ?? parentId;
    }
    const ipHash = hashValue(request.ip);
    if (!limiter.allow(`${ipHash}:${publicationId}`)) {
      return fail(request, reply, 429, 'RATE_LIMITED', '提交太频繁，请稍后再试。');
    }
    const now = Date.now();
    const id = randomUUID();
    // 只有配置了主密钥才接收邮箱；未配置时忽略，避免明文落库。
    const email = input.data.email && options.emailCrypto ? input.data.email : undefined;
    const emailEnc = email ? options.emailCrypto!.encrypt(email) : null;
    insertComment.run(id, publicationId, rootId, nickname, emailEnc,
      email ? options.emailCrypto!.hash(email) : null, body, 'pending', ipHash,
      hashValue(request.headers['user-agent'] ?? ''), now, null, 0);
    // 通知是旁路：发送失败只记日志，评论已经保存成功（DESIGN 14）。
    if (options.notifier) {
      void options.notifier.pending({ id, publicationId, nickname, body, emailEnc, parentId: rootId });
    }
    return reply.code(201).send(ok(request, { status: 'pending' }));
  });

  app.get('/api/comments', async (request, reply) => {
    const query = request.query as { publicationId?: unknown };
    const id = publicationIdSchema.safeParse(query.publicationId);
    if (!id.success) return fail(request, reply, 400, 'BAD_REQUEST', '请提供页面 ID。');
    reply.header('cache-control', 'no-store');
    if (authorAuth.getAuthor(request)) {
      if (!publicationExists.get(id.data)) return fail(request, reply, 404, 'NOT_FOUND', '页面不存在。');
      return ok(request, { comments: (listForAuthor.all(id.data) as CommentRow[]).map(authorView) });
    }
    if (!commentable(id.data)) return fail(request, reply, 404, 'NOT_FOUND', '评论未开启或页面不可访问。');
    return ok(request, { comments: (listApproved.all(id.data) as CommentRow[]).map(publicView) });
  });

  app.patch('/api/comments/settings', { bodyLimit: 4096 }, async (request, reply) => {
    const denied = requireAuthor(request, reply);
    if (denied) return denied;
    const input = settingsInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请提供页面 ID 和开关状态。');
    if (!toggle.run(input.data.enabled ? 1 : 0, Date.now(), input.data.publicationId).changes) {
      return fail(request, reply, 404, 'NOT_FOUND', '页面不存在。');
    }
    return ok(request, { publicationId: input.data.publicationId, enabled: input.data.enabled });
  });

  app.patch<{ Params: { id: string } }>('/api/comments/:id', { bodyLimit: 4096 }, async (request, reply) => {
    const denied = requireAuthor(request, reply);
    if (denied) return denied;
    const input = moderateInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请提供有效的审核状态。');
    const comment = findComment.get(request.params.id) as CommentRow | undefined;
    if (!comment) return fail(request, reply, 404, 'NOT_FOUND', '评论不存在。');
    const now = Date.now();
    moderate.run(input.data.status, input.data.status === 'approved' ? now : null, comment.id);
    if (input.data.status === 'approved' && options.notifier) void options.notifier.approved(comment);
    return ok(request, { id: comment.id, status: input.data.status });
  });

  app.post<{ Params: { id: string } }>('/api/comments/:id/reply', { bodyLimit: 4096 }, async (request, reply) => {
    const denied = requireAuthor(request, reply);
    if (denied) return denied;
    const author = authorAuth.getAuthor(request);
    const input = replyInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请填写回复内容。');
    const comment = findComment.get(request.params.id) as CommentRow | undefined;
    if (!comment || comment.status === 'deleted') return fail(request, reply, 404, 'NOT_FOUND', '评论不存在。');
    const now = Date.now();
    const id = randomUUID();
    const nickname = author?.login ?? '作者';
    // 回复挂在顶层评论下，保持一层结构；作者回复直接通过审核。
    insertComment.run(id, comment.publicationId, comment.parentId ?? comment.id, nickname, null, null,
      input.data.body, 'approved', null, null, now, now, 1);
    if (options.notifier) {
      void options.notifier.reply({ id, publicationId: comment.publicationId, nickname, body: input.data.body,
        emailEnc: null, parentId: comment.parentId ?? comment.id }, comment);
    }
    return reply.code(201).send(ok(request, { id, status: 'approved' }));
  });

  app.get('/unsubscribe', async (request, reply) => {
    const token = (request.query as { token?: unknown }).token;
    const done = typeof token === 'string' && options.notifier?.unsubscribe(token) === true;
    reply.header('cache-control', 'no-store').type('text/html; charset=utf-8');
    return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${done ? '已退订' : '链接无效'}</title>
<body><h1>${done ? '已退订评论通知' : '退订链接无效'}</h1>
<p>${done ? '此后不会再向这个邮箱发送评论通知，已发布的评论不受影响。' : '链接可能不完整，请从邮件中重新打开。'}</p></body></html>`;
  });

  return { commentable };
}
