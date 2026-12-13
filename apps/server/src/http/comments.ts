import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { documentIdSchema } from '@siyuan-publish/shared';
import { commentPages } from '../publish/comment-pages.js';
import type { registerShareRoutes } from './shares.js';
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
  documentId: documentIdSchema.optional(),
  seq: z.number().int().positive().optional(),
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
  documentId: string | null; seq: number | null; needsConfirmation: number;
};

export type CommentOptions = { limit?: number; windowMs?: number; emailCrypto?: EmailCrypto; notifier?: CommentNotifier };

function publicView(row: CommentRow) {
  return { id: row.id, parentId: row.parentId, nickname: row.nickname, body: row.body,
    isAuthor: row.isAuthor === 1, createdAt: row.createdAt, seq: row.seq };
}

function authorView(row: CommentRow) {
  return { ...publicView(row), status: row.status, documentId:row.documentId, needsConfirmation:!!row.needsConfirmation };
}

export function registerCommentRoutes(app: FastifyInstance, db: AppDatabase,
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>, readableShare: ReturnType<typeof registerShareRoutes>, options: CommentOptions = {}) {
  const limiter = createRateLimit(options.limit ?? COMMENT_LIMIT, options.windowMs ?? COMMENT_WINDOW_MS);
  const { page, list } = commentPages(db);
  const fields = `c.id, c.publication_id AS publicationId, c.document_id AS documentId, c.content_seq AS seq,
    c.parent_id AS parentId, c.nickname, c.body, c.status, c.is_author AS isAuthor, c.created_at AS createdAt,
    c.email_enc AS emailEnc, c.needs_confirmation AS needsConfirmation`;
  const insertComment = db.prepare(`INSERT INTO comments (id,publication_id,document_id,content_seq,parent_id,
    nickname,email_enc,email_hash,body,status,ip_hash,user_agent_hash,created_at,approved_at,is_author)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const findComment = db.prepare(`SELECT ${fields} FROM comments c WHERE c.id = ? AND c.status <> 'deleted'`);
  const find = (id: string) => findComment.get(id) as CommentRow | undefined;
  const listForAuthor = db.prepare(`SELECT ${fields} FROM comments c WHERE c.publication_id = ?
    AND c.status <> 'deleted' ORDER BY c.created_at DESC, c.id`);
  const listApproved = db.prepare(`SELECT ${fields} FROM comments c
    WHERE c.publication_id = ? AND c.document_id IS ? AND c.status = 'approved' AND c.needs_confirmation = 0
    AND (c.parent_id IS NULL OR EXISTS (SELECT 1 FROM comments root WHERE root.id = c.parent_id
      AND root.publication_id = c.publication_id AND root.document_id IS c.document_id
      AND root.status = 'approved' AND root.needs_confirmation = 0))
    ORDER BY c.created_at, c.id LIMIT 41 OFFSET ?`);
  const duplicate = db.prepare(`SELECT 1 FROM comments WHERE publication_id = ? AND document_id IS ? AND parent_id IS ?
    AND ip_hash = ? AND nickname = ? AND body = ? AND created_at >= ?`);
  const moderate = db.prepare('UPDATE comments SET status = ?, approved_at = ? WHERE id = ?');
  const toggle = db.prepare('UPDATE publications SET comments_enabled = ?, updated_at = ? WHERE id = ?');

  function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
    reply.header('cache-control', 'no-store');
    return reply.code(status).send({ code, message, data: null, requestId: request.id });
  }

  function ok(request: FastifyRequest, data: unknown) {
    return { code: 0, message: '', data, requestId: request.id };
  }

  const requireAuthor = (request: FastifyRequest, reply: FastifyReply) =>
    authorAuth.requireManagement(request, reply, 'comments');
  // 读者请求必须来自对应短码。作者登录不会改变文末面板能看到的内容。
  function forReader(request: FastifyRequest, publicationId: string, doc?: string | null) {
    const { shortId } = request.params as { shortId?: string };
    if (shortId) {
      const share = readableShare(request,shortId,doc ?? undefined);
      if (!share || share.burnAfterRead || share.publicationId !== publicationId) return;
    }
    const state = page(publicationId,doc);
    if (state?.enabled && state.readable && (state.kind === 'share') === !!shortId) return state;
  }
  const approved = (row: CommentRow | undefined) => !!row && row.status === 'approved' && !row.needsConfirmation;
  function visible(row: CommentRow) {
    if (!approved(row)) return false;
    if (!row.parentId) return true;
    const root = find(row.parentId);
    return root?.publicationId === row.publicationId && root.documentId === row.documentId && approved(root);
  }
  const inaccessible = (request: FastifyRequest, reply: FastifyReply) =>
    fail(request, reply, 404, 'NOT_FOUND', '留言未开启或页面不可访问。');
  const stale = (request: FastifyRequest, reply: FastifyReply) =>
    fail(request, reply, 409, 'STALE', '文章或讨论状态已变化，请重新核对。');

  async function submit(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control','no-store');
    const input = submitInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请填写昵称和留言内容。');
    const { publicationId, parentId, nickname, body, website, seq } = input.data;
    const current = forReader(request,publicationId,input.data.documentId);
    if (!current) return inaccessible(request,reply);
    if (seq !== undefined && seq !== current.currentSeq) return stale(request,reply);
    const pending = () => reply.code(201).send(ok(request, { status: 'pending' }));
    if (website) return pending();
    let rootId: string | null = null;
    if (parentId) {
      const parent = find(parentId);
      if (!parent || parent.publicationId !== publicationId || parent.documentId !== current.documentId || !visible(parent)) {
        return fail(request, reply, 400, 'BAD_REQUEST', '回复的留言不存在。');
      }
      rootId = parent.parentId ?? parentId;
    }
    const ipHash = hashValue(request.ip);
    const now = Date.now();
    if (!limiter.allow(ipHash + ':' + publicationId)) {
      return fail(request, reply, 429, 'RATE_LIMITED', '提交太频繁，请稍后再试。');
    }
    // 断网后重试同一段话不再通知作者，也不向读者暴露第一次提交的审核结果。
    if (duplicate.get(publicationId,current.documentId,rootId,ipHash,nickname,body,now-60_000)) return pending();
    const id = randomUUID();
    const email = input.data.email && options.emailCrypto && options.notifier ? input.data.email : undefined;
    const emailEnc = email ? options.emailCrypto!.encrypt(email) : null;
    insertComment.run(id,publicationId,current.documentId,current.currentSeq,rootId,nickname,emailEnc,
      email ? options.emailCrypto!.hash(email) : null,body,'pending',ipHash,hashValue(request.headers['user-agent'] ?? ''),now,null,0);
    if (options.notifier) void options.notifier.pending({ id, publicationId, nickname, body, emailEnc, parentId:rootId });
    return pending();
  }

  const offset = z.coerce.number().int().min(0).max(1_000_000).default(0);
  const readerFilter = z.object({ publicationId:publicationIdSchema, documentId:documentIdSchema.optional(),
    legacy:z.literal('1').optional(), reader:z.literal('1').optional(), offset }).strict();
  async function read(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control','private, no-store');
    const parsed = readerFilter.safeParse(request.query);
    if (!parsed.success) return fail(request, reply, 400,'BAD_REQUEST','请提供页面 ID。');
    const { publicationId, documentId, legacy, reader, offset } = parsed.data;
    if (!reader && !request.headers.authorization && !('shortId' in (request.params as object)) && authorAuth.getAuthor(request)) {
      if (!page(publicationId)) return inaccessible(request,reply);
      return ok(request, { comments:(listForAuthor.all(publicationId) as CommentRow[]).map(authorView) });
    }
    const current = forReader(request,publicationId,legacy ? null : documentId);
    if (!current) return inaccessible(request,reply);
    const rows = listApproved.all(publicationId,current.documentId,offset) as CommentRow[];
    // 旧的整套留言只在资料集入口另列，不把它们放进某一篇的对话。
    const hasLegacy = !legacy && current.kind === 'share' && current.documentId === page(publicationId)?.documentId &&
      !!listApproved.get(publicationId,null,0);
    return ok(request, { comments:rows.slice(0,40).map(row => {
      const item = publicView(row);
      // 新阅读页用站点标记作者，不需要下发作者的登录名。
      if (reader && item.isAuthor) item.nickname = '作者';
      return item;
    }), hasLegacy, hasMore:rows.length>40 });
  }
  for (const url of ['/api/comments','/p/:shortId/comments']) {
    app.post(url, { bodyLimit:16_384 }, submit);
    app.get(url, read);
  }

  const filters = z.object({ focus: z.string().uuid().optional(), publicationId:publicationIdSchema.optional(), documentId:documentIdSchema.optional(),
    status:z.enum(['approved','pending','hidden']).default('pending'), offset }).strict();
  app.get('/api/management/comments', async (request,reply) => {
    if (requireAuthor(request,reply)) return reply;
    const parsed = filters.safeParse(request.query);
    if (!parsed.success) return fail(request,reply,400,'BAD_REQUEST','请检查筛选条件。');
    const { publicationId, documentId, status, focus } = parsed.data;
    const where = `FROM comments c WHERE c.status = ?
      ${publicationId ? 'AND c.publication_id = ?' : ''} ${documentId ? 'AND c.document_id = ?' : ''}`;
    const params = [status, ...[publicationId, documentId].filter(Boolean)];
    let offset = parsed.data.offset;
    // 审核后或改稿返回时，较新的留言可能把原条目推到别页。按同一排序找回它所在的页。
    if (focus) {
      const row = db.prepare(`SELECT created_at AS at ${where} AND c.id = ?`).get(...params, focus) as { at: number } | undefined;
      if (!row) return stale(request, reply);
      const before = db.prepare(`SELECT count(*) ${where} AND (c.created_at > ? OR (c.created_at = ? AND c.id < ?))`)
        .pluck().get(...params, row.at, row.at, focus) as number;
      offset = Math.floor(before / 20) * 20;
    }
    const rows = db.prepare(`SELECT ${fields} ${where} ORDER BY c.created_at DESC,c.id LIMIT 21 OFFSET ?`)
      .all(...params,offset) as CommentRow[];
    return ok(request,{ offset, hasMore:rows.length>20, comments:rows.slice(0,20).map(row => {
      const current = page(row.publicationId,row.documentId)!;
      const { alias, burn, ...detail } = current;
      return { ...detail, ...authorView(row), canReply:current.enabled && current.readable && visible(row),
        parentBody:row.parentId ? find(row.parentId)?.body ?? null : null };
    }) });
  });
  const publications = z.object({ query:z.string().trim().max(150).default(''), kind:z.enum(['share','post']).optional(),offset }).strict();
  app.get('/api/management/comment-pages', async (request,reply) => {
    if (requireAuthor(request,reply)) return reply;
    const parsed = publications.safeParse(request.query);
    if (!parsed.success) return fail(request,reply,400,'BAD_REQUEST','请检查查找条件。');
    return ok(request,list(parsed.data.query,parsed.data.kind ?? '',parsed.data.offset));
  });

  app.patch('/api/comments/settings', { bodyLimit: 4096 }, async (request, reply) => {
    const denied = requireAuthor(request, reply);
    if (denied) return denied;
    const input = settingsInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请提供页面 ID 和开关状态。');
    const current = page(input.data.publicationId);
    if (input.data.enabled && (!current?.readable || current.burn)) return stale(request,reply);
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
    if (!comment || comment.status === 'deleted') return fail(request, reply, 404, 'NOT_FOUND', '评论不存在。');
    const now = Date.now();
    moderate.run(input.data.status, input.data.status === 'approved' ? now : null, comment.id);
    const current = page(comment.publicationId,comment.documentId);
    if (comment.status !== 'approved' && input.data.status === 'approved' && options.notifier &&
        current?.readable && current.enabled && visible({ ...comment,status:'approved' })) {
      void options.notifier.approved(comment);
    }
    return ok(request, { id: comment.id, status: input.data.status });
  });

  app.post<{ Params: { id: string } }>('/api/comments/:id/restore', { bodyLimit:4096 }, async (request,reply) => {
    if (requireAuthor(request,reply)) return reply;
    const input = z.object({ seq:z.number().int().positive() }).strict().safeParse(request.body);
    const row = find(request.params.id);
    if (!row?.needsConfirmation || !input.success) return stale(request,reply);
    const current = page(row.publicationId,row.documentId);
    if (!current?.readable || current.currentSeq !== input.data.seq) return stale(request,reply);
    // 确认仅恢复这个对话，隐藏和待审的内容保持原状态。
    const root = row.parentId ?? row.id;
    db.prepare(`UPDATE comments SET needs_confirmation = 0 WHERE publication_id = ? AND document_id = ?
      AND (id = ? OR parent_id = ?)`).run(row.publicationId,row.documentId,root,root);
    return ok(request,{ id:root });
  });

  app.post<{ Params: { id: string } }>('/api/comments/:id/reply', { bodyLimit: 16_384 }, async (request, reply) => {
    const denied = requireAuthor(request, reply);
    if (denied) return denied;
    const author = authorAuth.getAuthor(request);
    const input = replyInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请填写回复内容。');
    const comment = findComment.get(request.params.id) as CommentRow | undefined;
    if (!comment || comment.status === 'deleted') return fail(request, reply, 404, 'NOT_FOUND', '评论不存在。');
    const current = page(comment.publicationId,comment.documentId);
    if (!current?.enabled || !current.readable || !visible(comment)) return stale(request,reply);
    const now = Date.now();
    const id = randomUUID();
    const nickname = author?.login ?? (db.prepare('SELECT login FROM author_account WHERE id = 1').pluck().get() as string | undefined) ?? '站长';
    // 回复挂在顶层评论下，保持一层结构；作者回复直接通过审核。
    insertComment.run(id, comment.publicationId,comment.documentId,current.currentSeq,comment.parentId ?? comment.id, nickname, null, null,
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

}
