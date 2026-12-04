import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Config } from '../config.js';
import type { AppDatabase } from '../db.js';
import { blogTree, createBlogDiscovery, liveBlogPost, walkBlogTree } from '../publish/blog-discovery.js';
import { prepareArticleHtml } from '../render/article-body.js';
import { escapeHtml, renderArticlePage } from '../render/article-page.js';
import { articleNavigation, recentPosts, renderBlogTree, rootLinks } from '../render/blog-page.js';
import { contentSecurityPolicy } from '../render/page-security.js';
import type { PageContext } from './shares.js';

// 手动别名允许中文等文字（URL 会按 UTF-8 编码），保留字符在清单校验时已排除。
const aliasPattern = /^[\p{L}\p{N}_-]{1,128}$/u;
const recentLimit = 20;
const defaultTitle = '思源发布站';

function publicPage(reply: FastifyReply) {
  const nonce = randomBytes(16).toString('base64');
  reply.header('cache-control', 'no-cache').header('referrer-policy', 'strict-origin-when-cross-origin')
    .header('x-content-type-options', 'nosniff').header('content-security-policy', contentSecurityPolicy(nonce))
    .type('text/html; charset=utf-8');
  return nonce;
}

export function registerPostRoutes(app: FastifyInstance, db: AppDatabase, page: PageContext,
  config: Pick<Config, 'siteDescription' | 'homeDocumentId' | 'publicTags'>) {
  const discovery = createBlogDiscovery(db, config.publicTags ?? []);
  const findPost = db.prepare(`SELECT r.title, r.html, po.indexable ${liveBlogPost} AND po.alias = ? AND r.has_body = 1`);
  // 已撤下的文章不在 liveBlogPost 里，单独按别名查状态以区分 410 与 404。
  const findPostStatus = db.prepare("SELECT status FROM posts WHERE alias = ?");
  // 改过地址的文章保留旧别名，访问旧地址时 301 到当前地址（D26）。
  const findPostAlias = db.prepare(`SELECT po.alias, po.status FROM post_aliases pa
    JOIN posts po ON po.publication_id = pa.publication_id WHERE pa.alias = ?`);
  const findBody = db.prepare('SELECT r.html ' + liveBlogPost + ' AND po.publication_id = ? AND r.has_body = 1').pluck();

  app.get('/', async (_request, reply) => {
    const nonce = publicPage(reply);
    const roots = discovery.roots();
    const entries = discovery.entries().filter((entry) => entry.hasBody && roots.some((root) => discovery.coveredBy(entry, root)));
    const featured = entries.find((entry) => entry.documentId === config.homeDocumentId);
    const html = featured ? findBody.get(featured.publicationId) as string | undefined : undefined;
    const intro = config.siteDescription ? `<p class="blog-intro">${escapeHtml(config.siteDescription)}</p>` : '';
    const listing = rootLinks(roots) + recentPosts(entries.slice(0, recentLimit).map((entry) => ({ ...entry, tags: discovery.tags(entry) })))
      + '<p class="blog-section blog-muted"><a href="/auth/github">作者登录</a></p>';
    const body = html === undefined ? undefined : prepareArticleHtml(html);
    return reply.send(renderArticlePage({ ...page, nonce, title: page.siteName ?? defaultTitle,
      ...(body ? { features: body.features } : {}), html: body?.html ?? null, listing: intro + listing,
    }));
  });

  app.get<{ Params: { id: string } }>('/blog/roots/:id', async (request, reply) => {
    const nonce = publicPage(reply);
    const root = discovery.roots().find((entry) => entry.id === request.params.id);
    if (!root) return reply.code(404).send(renderArticlePage({ ...page, nonce, title: '目录不可用', html: null,
      unavailableText: '这个目录尚未启用或已停用。', showSiteName: true,
    }));
    const tree = blogTree(discovery.entries().filter((entry) => discovery.coveredBy(entry, root)));
    return reply.send(renderArticlePage({ ...page, nonce, title: root.navName, html: null, showSiteName: true,
      listing: `<nav class="blog-section" aria-label="目录">${renderBlogTree(tree) || '<p class="blog-muted">这个目录还没有文章。</p>'}</nav>`,
    }));
  });

  app.get<{ Params: { alias: string } }>('/blog/:alias', async (request, reply) => {
    const { alias } = request.params;
    const post = aliasPattern.test(alias) ? findPost.get(alias) as { title: string; html: string; indexable: number } | undefined : undefined;
    const nonce = publicPage(reply);
    if (!post) {
      const historical = aliasPattern.test(alias)
        ? findPostAlias.get(alias) as { alias: string; status: string } | undefined : undefined;
      if (historical?.status === 'active') {
        // 旧别名永久跳转；文章撤下或回到草稿后不再跳转，按不可用处理。
        // 直接写 Location 而不走 reply.redirect，避免不同 Fastify 版本参数顺序差异。
        return reply.code(301).header('location', `/blog/${encodeURIComponent(historical.alias)}`).send();
      }
      const status = historical?.status
        ?? (aliasPattern.test(alias)
          ? (findPostStatus.get(alias) as { status: string } | undefined)?.status : undefined);
      // 只有明确撤下才返回 410；草稿、未知地址仍是 404。
      if (status === 'withdrawn') {
        return reply.code(410).send(renderArticlePage({ ...page, nonce, title: '文章已撤下', html: null, showSiteName: true,
          unavailableText: '这篇文章已由作者撤下，不再对外提供。',
        }));
      }
      return reply.code(404).send(renderArticlePage({ ...page, nonce, title: '文章不可用', html: null, showSiteName: true,
        unavailableText: '这篇文章尚未发布或地址有误。',
      }));
    }
    if (!post.indexable) reply.header('x-robots-tag', 'noindex');
    const entries = discovery.entries();
    const current = entries.find((entry) => entry.alias === alias);
    const root = current && discovery.roots().find((entry) => discovery.coveredBy(current, entry));
    let afterArticle = '';
    if (root) {
      // 重叠根按首页配置顺序选择，同一文章从任何入口访问都得到一致的前后篇。
      const articles = [...walkBlogTree(blogTree(entries.filter((entry) => discovery.coveredBy(entry, root))))]
        .filter(({ entry }) => entry.hasBody);
      const index = articles.findIndex(({ entry }) => entry.alias === alias);
      const node = articles[index];
      if (node) afterArticle = articleNavigation(root, node, articles[index - 1]?.entry, articles[index + 1]?.entry);
    }
    const body = prepareArticleHtml(post.html);
    return reply.send(renderArticlePage({ ...page, nonce, title: post.title, html: body.html,
      features: body.features, showSiteName: true, afterArticle,
    }));
  });
}
