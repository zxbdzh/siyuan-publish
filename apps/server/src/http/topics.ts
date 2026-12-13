import { randomUUID } from 'node:crypto';
import { topicDraft, topicTarget, type TopicDraft } from '@siyuan-publish/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import type { createBlogDiscovery } from '../publish/blog-discovery.js';
import type { Topic, TopicArticle, TopicRow, Topics } from '../publish/topics.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';
import { hashToken } from './auth-tokens.js';

const id = z.string().uuid();
const version = z.number().int().nonnegative();
const saveInput = z.object({ id: id.nullable(), version, draft: topicDraft }).strict();
const targetInput = z.object({ id, previous: topicTarget, target: topicTarget }).strict();
const offset = z.coerce.number().int().min(0).max(1_000_000).default(0);
const articlesInput = z.object({ root: z.string().max(100).optional(), offset,
  query: z.string().trim().max(100).default(''), all: z.literal('1').optional() }).strict();
const linksInput = z.object({ query: z.string().trim().max(100).default(''), offset, invalid: z.boolean().default(false) }).strict();

function ok(request: FastifyRequest, data: object) {
  return { code: 0, message: '', data, requestId: request.id };
}
function fail(request: FastifyRequest, reply: FastifyReply, status = 409) {
  return reply.code(status).send({ code: status === 400 ? 'BAD_REQUEST' : 'BASE_CONFLICT', data: null,
    message: status === 400 ? '请检查专题名称、顺序和选文。' : '选文或线上状态已变化，请重新核对。', requestId: request.id });
}

export function registerTopicManagement(app: FastifyInstance, db: AppDatabase,
  auth: ReturnType<typeof registerAuthorAuthRoutes>, topics: Topics, discovery: ReturnType<typeof createBlogDiscovery>,
  preview: (topic: Topic) => { home: string; page: string }) {
  const list = db.prepare('SELECT * FROM blog_topics ORDER BY updated_at DESC, id');
  const shareFrom = `FROM shares s JOIN publications p ON p.id = s.publication_id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    LEFT JOIN share_workflows w ON w.publication_id = p.id
    WHERE r.state = 'active' AND s.burn_after_read = 0 AND s.revoked_at IS NULL
      AND (s.expires_at IS NULL OR s.expires_at > ?)`;
  const active = db.prepare('SELECT 1 ' + shareFrom + ' AND p.id = ?');
  const shares = db.prepare(`SELECT p.id, r.title, COALESCE(w.remark,'') AS remark, s.visibility ${shareFrom}
    AND (instr(lower(r.title),lower(?)) OR instr(lower(w.remark),lower(?))) ORDER BY s.created_at DESC, p.id`);
  const linked = db.prepare(`SELECT p.id ${shareFrom} AND p.id IN (SELECT publication_id FROM share_recommendations)`).pluck();
  const invalidLinks = () => (linked.all(Date.now()) as string[]).filter(key => !topics.recommended(topics.target(key)));
  function editor(row: TopicRow) {
    const draft: TopicDraft = JSON.parse(row.draft);
    return { id: row.id, version: row.version, draft, articles: topics.articles(draft.members) };
  }
  // 预览确认同时约束草稿和读者将看到的标题、地址、顺序。目录在另一窗口收紧时旧确认失效。
  const proof = (row: TopicRow, value: Topic) => hashToken(JSON.stringify([row.version,value]));

  app.register(async routes => {
    routes.addHook('preHandler', async (request, reply) => {
      // 手机可核对专题和管理分享推荐，批量编排与上线留在桌面端。
      const edit = request.method === 'POST' && !['/api/topics/links','/api/topics/recommend'].includes(request.routeOptions.url ?? '');
      if (auth.requireManagement(request, reply, 'topics', edit)) return reply;
    });
    routes.get('/', async request => ok(request, {
      roots: discovery.roots().map(root => ({ id: root.id, title: root.navName })),
      topics: (list.all() as TopicRow[]).map(row => {
        const draft: TopicDraft = JSON.parse(row.draft);
        const published: TopicDraft | null = row.published ? JSON.parse(row.published) : null;
        const current = published ?? draft;
        const count = topics.articles(current.members).length;
        return { id: row.id, version: row.version, title: draft.title, published: published?.title ?? null,
          changed: row.draft !== row.published, count, missing: current.members.length - count };
      }), invalidLinks: invalidLinks().length,
    }));

    routes.get('/articles', async (request, reply) => {
      const parsed = articlesInput.safeParse(request.query);
      if (!parsed.success) return fail(request,reply,400);
      const { root, query, offset, all } = parsed.data;
      const items = new Map<string,TopicArticle>();
      const term = query.toLowerCase();
      for (const group of discovery.roots()) {
        if (root && root !== group.id) continue;
        for (const [id, { node: { entry } }] of discovery.directory(group).links) {
          if (!items.has(id) && (!term || entry.title.toLowerCase().includes(term) || entry.alias.includes(term))) {
            items.set(id, { id, title: entry.title, alias: entry.alias });
          }
        }
      }
      return ok(request, { articles: [...items.values()].slice(offset, offset + (all ? 10000 : 20)), count: items.size });
    });
    routes.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
      const row = topics.find(request.params.id);
      return row ? ok(request,editor(row)) : fail(request,reply);
    });
    routes.post('/save', { bodyLimit: 512 * 1024 }, async (request, reply) => {
      const input = saveInput.safeParse(request.body);
      if (!input.success) return fail(request,reply,400);
      const { id, version, draft } = input.data;
      const row = id ? topics.find(id) : undefined;
      if (id ? row?.version !== version : version !== 0) return fail(request,reply);
      const available = new Set(topics.articles(draft.members).map(a => a.id));
      // 允许保留因停用目录而暂时不可见的旧位置，不允许用私有文档编号创建新成员。
      const prior = new Set<string>(row ? JSON.parse(row.draft).members : []);
      if (draft.members.some(id => !available.has(id) && !prior.has(id))) return fail(request,reply);
      const key = id ?? randomUUID();
      if (id) {
        db.prepare('UPDATE blog_topics SET draft=?, version=version+1, updated_at=? WHERE id=?')
          .run(JSON.stringify(draft),Date.now(),id);
      } else {
        db.prepare('INSERT INTO blog_topics(id,version,draft,updated_at) VALUES (?,1,?,?)')
          .run(key,JSON.stringify(draft),Date.now());
      }
      return ok(request,editor(topics.find(key)!));
    });
    routes.get<{ Params: { id: string } }>('/:id/preview', async (request, reply) => {
      const row = topics.find(request.params.id);
      const value = row && topics.resolve(row.id,JSON.parse(row.draft));
      if (!row || !value) return fail(request,reply);
      return ok(request,{ ...preview(value), proof: proof(row,value) });
    });
    routes.post<{ Params: { id: string } }>('/:id/publish', async (request, reply) => {
      const input = z.object({ version, proof: z.string() }).strict().safeParse(request.body);
      const row = topics.find(request.params.id);
      const value = row && topics.resolve(row.id,JSON.parse(row.draft));
      if (!input.success || !row || !value || row.version !== input.data.version || proof(row,value) !== input.data.proof) {
        return fail(request,reply);
      }
      db.prepare('UPDATE blog_topics SET published=draft, version=version+1, updated_at=? WHERE id=?').run(Date.now(),row.id);
      return ok(request,{ id: row.id, version: row.version + 1 });
    });
    routes.post<{ Params: { id: string } }>('/:id/hide', async (request, reply) => {
      const input = z.object({ version }).strict().safeParse(request.body);
      if (!input.success || !db.prepare(`UPDATE blog_topics SET published=NULL, version=version+1, updated_at=?
        WHERE id=? AND version=? AND published IS NOT NULL`).run(Date.now(),request.params.id,input.data.version).changes) {
        return fail(request,reply);
      }
      return ok(request,{ id: request.params.id, version: input.data.version + 1 });
    });

    // 私人备注不放进请求地址，不给专题管理者返回短码或分享正文。
    routes.post('/links', async (request, reply) => {
      const parsed = linksInput.safeParse(request.body);
      if (!parsed.success) return fail(request,reply,400);
      const { query, offset, invalid } = parsed.data;
      const broken = invalid ? new Set(invalidLinks()) : null;
      const results = [];
      let skipped = 0;
      for (const row of shares.iterate(Date.now(),query,query) as Iterable<{ id: string; title: string; remark: string; visibility: string }>) {
        if (broken && !broken.has(row.id)) continue;
        if (skipped++ < offset) continue;
        const target = topics.target(row.id);
        results.push({ ...row, target, name: topics.recommended(target)?.title ?? null });
        if (results.length > 20) break;
      }
      return ok(request,{ shares: results.slice(0,20), hasMore: results.length > 20 });
    });
    routes.post('/recommend', async (request, reply) => {
      const input = targetInput.safeParse(request.body);
      if (!input.success) return fail(request,reply,400);
      const { id, previous, target } = input.data;
      if (!active.get(Date.now(),id) || JSON.stringify(topics.target(id)) !== JSON.stringify(previous)
        || (target && !topics.recommended(target))) return fail(request,reply);
      if (target) db.prepare(`INSERT INTO share_recommendations(publication_id,post_id,topic_id) VALUES (?,?,?)
        ON CONFLICT(publication_id) DO UPDATE SET post_id=excluded.post_id,topic_id=excluded.topic_id`)
        .run(id,target.kind === 'post' ? target.id : null,target.kind === 'topic' ? target.id : null);
      else db.prepare('DELETE FROM share_recommendations WHERE publication_id=?').run(id);
      return ok(request,{ id, target });
    });
  }, { prefix: '/api/topics' });
}
