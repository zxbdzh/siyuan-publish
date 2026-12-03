import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db.js';
import { prepareArticleHtml } from '../render/article-body.js';
import { renderArticlePage } from '../render/article-page.js';
import { contentSecurityPolicy } from '../render/page-security.js';
import type { PageContext } from './shares.js';

// M2-2 的文章地址暂用思源文档 ID；M2-4 换易读别名后放宽这里即可。
const aliasPattern = /^[A-Za-z0-9_-]{1,128}$/;

export function registerPostRoutes(app: FastifyInstance, db: AppDatabase, page: PageContext) {
  const findPost = db.prepare(`SELECT d.title, r.html
    FROM posts po JOIN publications p ON p.id = po.publication_id
    JOIN documents d ON d.id = p.document_id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    WHERE po.alias = ? AND po.status = 'active' AND r.state = 'active'`);

  app.get<{ Params: { alias: string } }>('/blog/:alias', async (request, reply) => {
    const { alias } = request.params;
    const post = aliasPattern.test(alias) ? findPost.get(alias) as { title: string; html: string } | undefined : undefined;
    const nonce = randomBytes(16).toString('base64');
    reply.header('cache-control', 'no-cache').header('referrer-policy', 'strict-origin-when-cross-origin')
      .header('x-content-type-options', 'nosniff').header('content-security-policy', contentSecurityPolicy(nonce))
      .type('text/html; charset=utf-8');
    if (!post) {
      return reply.code(404).send(renderArticlePage({
        title: '文章不可用', html: null, nonce, ...page, showSiteName: true,
        unavailableText: '这篇文章尚未发布或已撤下。',
      }));
    }
    const body = prepareArticleHtml(post.html);
    return reply.send(renderArticlePage({
      title: post.title, html: body.html, features: body.features, nonce, ...page, showSiteName: true,
    }));
  });
}
