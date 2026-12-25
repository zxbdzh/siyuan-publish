import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Config } from '../config.js';
import type { AppDatabase } from '../db.js';
import { blogTree, createBlogDiscovery, liveBlogPost, notebookCategories, readableBlogPost } from '../publish/blog-discovery.js';
import { prepareArticleHtml } from '../render/article-body.js';
import { escapeHtml, renderArticlePage } from '../render/article-page.js';
import { generatedCover } from '../render/share-image.js';
import { archiveIndex, articleNavigation, backlinkSection, blogUrl, categoryUrl, homeListing, postListing, refPreviewScript, relatedSection, renderBlogTree, rootUrl, searchForm, searchResults, tagIndex, type RefPreview } from '../render/blog-page.js';
import { graphSection, graphStyles } from '../render/graph-page.js';
import { contentSecurityPolicy } from '../render/page-security.js';
import { renderAtom, renderRobots, renderRss, renderSitemap, type FeedPost } from '../render/feeds.js';
import { searchPosts } from '../search/query.js';
import { backlinkIds, collectRefIds, refTargets, relatedIds } from '../interactions.js';
import { hashToken } from './auth-tokens.js';
import { createRateLimit } from './rate-limit.js';
import type { PageContext } from './shares.js';
import { createTopics, type Topic } from '../publish/topics.js';
import { topicContents, topicNavigation, topicShelf, topicUrl } from '../render/topics.js';
import { registerTopicManagement } from './topics.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';

// 手动别名允许中文等文字（URL 会按 UTF-8 编码），保留字符在清单校验时已排除。
const aliasPattern = /^[\p{L}\p{N}_-]{1,128}$/u;
const recentLimit = 20;
// 关系图页的文字降级列表和数据端点用同一个首屏数量，避免两边对不上。
const maxRecentSeed = 20;
const defaultTitle = '思源发布站';

/**
 * 分享卡封面先取正文首图；og:image 只接受绝对地址，
 * 站内资源要拼站点根地址，相对路径和 data: 一律放弃。
 */
function coverImage(html: string, siteUrl: string | undefined): string | undefined {
  const src = /<img\b[^>]*\bsrc="([^"]+)"/i.exec(html)?.[1];
  if (!src) return undefined;
  if (/^https?:\/\//i.test(src)) return src;
  return src.startsWith('/') && siteUrl ? `${siteUrl.replace(/\/$/, '')}${src}` : undefined;
}

function publicPage(reply: FastifyReply) {
  const nonce = randomBytes(16).toString('base64');
  reply.header('cache-control', 'no-cache').header('referrer-policy', 'strict-origin-when-cross-origin')
    .header('x-content-type-options', 'nosniff').header('content-security-policy', contentSecurityPolicy(nonce).replace("form-action 'none'", "form-action 'self'"))
    .type('text/html; charset=utf-8');
  return nonce;
}

export function registerPostRoutes(app: FastifyInstance, db: AppDatabase, page: PageContext,
  config: Pick<Config, 'siteUrl' | 'siteDescription' | 'homeDocumentId' | 'publicTags' | 'authorName' | 'dataDir'>, auth: ReturnType<typeof registerAuthorAuthRoutes>) {
  const discovery = createBlogDiscovery(db, config.publicTags ?? []);
  const topics = createTopics(db);
  // 搜索会走全文索引并逐条回查可见性，按来源限流，避免匿名请求拖慢整站（DESIGN 16）。
  const searchLimit = createRateLimit(30, 60 * 1000);
  const findPost = db.prepare(`SELECT p.id AS publicationId, r.id AS revisionId, r.title, r.html, r.seq, r.digest, p.comments_enabled AS commentsEnabled,
    r.title_image AS titleImage, po.indexable ${liveBlogPost} AND po.alias = ? AND ${readableBlogPost} AND r.has_body = 1`);
  // 题头图随本篇附件上传，按版本资源表换成站内不可变地址。
  const findAssetHash = db.prepare('SELECT asset_hash FROM revision_assets WHERE revision_id = ? AND logical_path = ?');
  /** 题头图只在有站点地址时才能作为 og:image；取不到资源时退回正文首图。 */
  const titleImageCover = (revisionId: string | null, path: string | null, siteUrl: string | undefined) => {
    if (!revisionId || !path || !siteUrl) return undefined;
    const found = findAssetHash.get(revisionId, path) as { asset_hash: string } | undefined;
    return found ? `${siteUrl}/assets/${found.asset_hash}/${encodeURIComponent(path.split('/').at(-1)!)}` : undefined;
  };
  // 已撤下的文章不在 liveBlogPost 里，单独按别名查状态以区分 410 与 404。
  const findPostStatus = db.prepare("SELECT status FROM posts WHERE alias = ?");
  // 改过地址的文章保留旧别名，访问旧地址时 301 到当前地址（D26）。
  const findPostAlias = db.prepare(`SELECT po.alias, po.status FROM post_aliases pa
    JOIN posts po ON po.publication_id = pa.publication_id WHERE pa.alias = ?`);
  const findBody = db.prepare('SELECT r.html ' + liveBlogPost + ' AND po.publication_id = ? AND r.has_body = 1').pluck();
  // 标签、归档和首页共用同一份可见文章：有正文且落在已启用根目录内。
  const publicEntries = () => discovery.entries().filter(entry => entry.hasBody);
  // 列表页一次批量取标签，避免按文章逐篇查询。
  const withTags = <T extends { publicationId: string }>(entries: readonly T[]) => {
    const tags = discovery.tagsOf(entries.map((entry) => entry.publicationId));
    return entries.map((entry) => ({ ...entry, tags: tags.get(entry.publicationId) ?? [] }));
  };

  function homeContent(preview?: Topic) {
    const roots = discovery.roots();
    // 只取最近 20 篇；1 万篇时全量加载元数据会让首页明显变慢。
    const featured = config.homeDocumentId ? discovery.entryByDocument(config.homeDocumentId) : undefined;
    const visibleFeatured = featured && featured.hasBody && roots.some((root) => discovery.coveredBy(featured, root))
      ? featured : undefined;
    const html = visibleFeatured ? findBody.get(visibleFeatured.publicationId) as string | undefined : undefined;
    const [onlyRoot] = roots;
    const categories = roots.length === 1 && onlyRoot?.path === '/'
      ? discovery.directory(onlyRoot).categories.map(({ documentId, title }) => ({
        href: categoryUrl(onlyRoot.id, documentId), title,
      })) : [];
    // 只有整本笔记本才省掉外层链接。有多个根或没有可读分类时，保留目录入口。
    const links = categories.length ? categories : roots.map(({ id, navName }) => ({ href: rootUrl(id), title: navName }));
    const selections = topics.list(preview);
    const listing = homeListing(links, withTags(discovery.recent(recentLimit)), withTags(discovery.revised(8)), topicShelf(selections, true));
    const body = html === undefined ? undefined : prepareArticleHtml(html);
    return { hasTopics: !!selections.length, listing, html: body?.html ?? null,
      ...(body ? { features: body.features } : {}) };
  }

  // 目录版本不包含专题、标签和根目录开关。两种计数分别覆盖本连接写入与其他连接提交。
  const localWrites = db.prepare('SELECT total_changes()').pluck();
  const externalVersion = db.prepare('PRAGMA data_version').pluck();
  let cachedHome: { writes: number; version: number; content: ReturnType<typeof homeContent> } | undefined;
  function publicHome() {
    const writes = localWrites.get() as number;
    const version = externalVersion.get() as number;
    if (!cachedHome || cachedHome.writes !== writes || cachedHome.version !== version) {
      cachedHome = { writes, version, content: homeContent() };
    }
    return cachedHome.content;
  }

  function homePage(nonce: string, preview?: Topic) {
    // 草稿预览不读写公开缓存，带 nonce 的页面外壳始终按请求生成。
    return renderArticlePage({ ...page, nonce, title: page.siteName ?? defaultTitle, trackVisits: !preview,
      blog: { section: 'home', note: config.siteDescription || '从最近的文章读起，也可以翻阅目录，寻找感兴趣的主题。' },
      ...(preview ? homeContent(preview) : publicHome()),
    });
  }

  function topicPage(topic: Topic, nonce: string, trackVisits = true) {
    return renderArticlePage({ ...page, nonce, title: topic.title, html: null, hasTopics: true, trackVisits,
      blog: { section: 'topics', note: `共 ${topic.articles.length} 篇`, parent: { url: '/topics', label: '全部专题' } },
      listing: topicContents(topic) });
  }
  registerTopicManagement(app, db, auth, topics, discovery, topic => ({
    home: homePage('preview',topic), page: topicPage(topic,'preview',false),
  }));
  app.get('/', async (_request, reply) => reply.send(homePage(publicPage(reply))));
  app.get('/topics', async (_request, reply) => {
    const items = topics.list();
    return reply.send(renderArticlePage({ ...page, nonce: publicPage(reply), title: '专题', html: null,
      hasTopics: !!items.length, blog: { section: 'topics' },
      listing: topicShelf(items) || '<p class="blog-empty">还没有公开专题。<a href="/">浏览最新发布</a></p>' }));
  });
  app.get<{ Params: { id: string } }>('/topics/:id', async (request, reply) => {
    const item = topics.live(request.params.id);
    const nonce = publicPage(reply);
    if (item) return reply.send(topicPage(item,nonce));
    return reply.code(404).send(renderArticlePage({ ...page, nonce, title: '专题不可用', html: null,
      unavailableText: '这个专题暂时没有可读文章。' }));
  });

  // 订阅与收录只包含允许搜索引擎收录的公开文章；撤下、转草稿后自然消失（D117）。
  const indexableEntries = () => publicEntries().filter((entry) => entry.indexable === 1);
  const toFeedPost = ({ alias, title, summary, publishedAt, updatedAt }: ReturnType<typeof publicEntries>[number]): FeedPost =>
    ({ alias, title, summary, publishedAt, updatedAt });
  const feedSite = () => ({ name: page.siteName ?? defaultTitle, url: (config.siteUrl ?? '').replace(/\/$/, ''),
    description: config.siteDescription ?? '' });

  app.get('/feed.xml', async (_request, reply) => {
    reply.header('cache-control', 'no-cache').type('application/rss+xml; charset=utf-8');
    return reply.send(renderRss(feedSite(), discovery.feed(recentLimit).map(toFeedPost)));
  });

  app.get('/atom.xml', async (_request, reply) => {
    reply.header('cache-control', 'no-cache').type('application/atom+xml; charset=utf-8');
    return reply.send(renderAtom(feedSite(), discovery.feed(recentLimit).map(toFeedPost)));
  });

  app.get('/sitemap.xml', async (_request, reply) => {
    reply.header('cache-control', 'no-cache').type('application/xml; charset=utf-8');
    return reply.send(renderSitemap(feedSite(), indexableEntries().map(toFeedPost)));
  });

  app.get('/robots.txt', async (_request, reply) => {
    reply.header('cache-control', 'no-cache').type('text/plain; charset=utf-8');
    return reply.send(renderRobots(feedSite()));
  });

  /** 标签索引：只汇总公开标签，数量按当前可见文章计算（D40）。 */
  app.get('/tags', async (_request, reply) => {
    const nonce = publicPage(reply);
    const counts = new Map<string, number>();
    for (const entry of withTags(publicEntries())) {
      for (const tag of entry.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    const tags = [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return reply.send(renderArticlePage({ ...page, nonce, title: '标签', html: null, showSiteName: true,
      hasTopics: topics.hasLive(), blog: { section: 'tags', note: `按主题翻阅文章，当前收录 ${tags.length} 个公开标签。` }, listing: tagIndex(tags) }));
  });

  // 思源标签可以嵌套（#笔记/子类#），用通配段接收带斜杠的名字。
  app.get('/tags/*', async (request, reply) => {
    const name = (request.params as { '*': string })['*'];
    const nonce = publicPage(reply);
    const entries = name ? withTags(publicEntries()).filter((entry) => entry.tags.includes(name)) : [];
    if (!entries.length) {
      return reply.code(404).send(renderArticlePage({ ...page, nonce, title: '标签不可用', html: null, showSiteName: true,
        unavailableText: '这个标签下没有公开的文章。',
      }));
    }
    return reply.send(renderArticlePage({ ...page, nonce, title: `#${name}`, html: null, showSiteName: true,
      hasTopics: topics.hasLive(), blog: { section: 'tags', parent: { url: '/tags', label: '全部标签' }, note: `收录 ${entries.length} 篇文章` },
      listing: postListing(entries, '这个标签下还没有文章。'),
    }));
  });

  // 归档按首次发布时间所在年份分组；用服务器本地时区，与作者看到的日期一致。
  const yearOf = (entry: { publishedAt: number | null; updatedAt: number | null }) => {
    const at = entry.publishedAt ?? entry.updatedAt;
    return at === null ? undefined : new Date(at).getFullYear();
  };

  app.get('/archive', async (_request, reply) => {
    const nonce = publicPage(reply);
    const counts = new Map<number, number>();
    for (const entry of publicEntries()) {
      const year = yearOf(entry);
      if (year !== undefined) counts.set(year, (counts.get(year) ?? 0) + 1);
    }
    const years = [...counts].map(([year, count]) => ({ year, count })).sort((a, b) => b.year - a.year);
    return reply.send(renderArticlePage({ ...page, nonce, title: '归档', html: null, showSiteName: true,
      hasTopics: topics.hasLive(), blog: { section: 'archive', note: `按首次发表时间整理，共 ${years.length} 个年份。` }, listing: archiveIndex(years) }));
  });

  app.get<{ Params: { year: string } }>('/archive/:year', async (request, reply) => {
    const nonce = publicPage(reply);
    const year = /^\d{4}$/.test(request.params.year) ? Number(request.params.year) : undefined;
    const entries = year === undefined ? [] : publicEntries().filter((entry) => yearOf(entry) === year);
    if (!entries.length) {
      return reply.code(404).send(renderArticlePage({ ...page, nonce, title: '归档不可用', html: null, showSiteName: true,
        unavailableText: '这一年没有公开的文章。',
      }));
    }
    return reply.send(renderArticlePage({ ...page, nonce, title: `${year} 年`, html: null, showSiteName: true,
      hasTopics: topics.hasLive(), blog: { section: 'archive', parent: { url: '/archive', label: '全部年份' }, note: `这一年首次发表了 ${entries.length} 篇文章` },
      listing: postListing(withTags(entries), '这一年还没有文章。'),
    }));
  });

  // 关系图页：图数据由 /api/graph 提供，这里只负责外壳和无 JS 时的文章列表（R8）。
  app.get('/graph', async (_request, reply) => {
    const nonce = publicPage(reply);
    const roots = discovery.roots();
    const recent = discovery.recent(maxRecentSeed).filter((entry) => roots.some((root) => discovery.coveredBy(entry, root)));
    return reply.send(renderArticlePage({ ...page, nonce, title: '关系图', html: null, showSiteName: true,
      hasTopics: topics.hasLive(), blog: { section: 'graph', note: '文章之间的引用关系，只包含公开文章。' },
      extraStyle: graphStyles,
      listing: graphSection(recent.map((entry) => ({ title: entry.title, url: blogUrl(entry.alias) })), nonce) }));
  });

  app.get<{ Querystring: { q?: string; before?: string } }>('/search', async (request, reply) => {
    const nonce = publicPage(reply);
    if (!searchLimit.allow(hashToken(request.ip))) {
      return reply.code(429).send(renderArticlePage({ ...page, nonce, title: '搜索太频繁', html: null, showSiteName: true,
        unavailableText: '搜索请求过于频繁，请稍后再试。',
      }));
    }
    const query = typeof request.query.q === 'string' ? request.query.q.trim().slice(0, 100) : '';
    const cursor = Number(request.query.before);
    const before = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : Number.MAX_SAFE_INTEGER;
    const { hits, next } = searchPosts(db, query, config.publicTags ?? [], before);
    const results = withTags(hits.flatMap(hit => {
      const entry = discovery.entryByPublication(hit.publicationId);
      return entry?.hasBody ? [{ ...entry, snippet: hit.snippet }] : [];
    }));
    const more = next ? `<a class="blog-more" rel="next" href="/search?q=${encodeURIComponent(query)}&amp;before=${next}">下一页</a>` : '';
    return reply.send(renderArticlePage({ ...page, nonce, title: query ? `搜索：${query}` : '搜索', html: null,
      showSiteName: true,
      hasTopics: topics.hasLive(), blog: { section: 'search', note: query ? `本页找到 ${results.length} 篇文章` : '搜索标题、正文和标签。' },
      listing: searchForm(query) + (query ? searchResults(results, query) : '') + more,
    }));
  });

  app.get<{ Params: { id: string }; Querystring: { category?: unknown } }>('/blog/roots/:id', async (request, reply) => {
    const nonce = publicPage(reply);
    const unavailable = () => reply.code(404).send(renderArticlePage({ ...page, nonce, title: '目录不可用', html: null,
      unavailableText: '这个目录尚未启用或已停用。', showSiteName: true,
    }));
    const root = discovery.roots().find((entry) => entry.id === request.params.id);
    if (!root) return unavailable();
    let entries = discovery.entries().filter((entry) => discovery.coveredBy(entry, root));
    let title = root.navName;
    const { category } = request.query;
    if (category !== undefined) {
      if (root.path !== '/' || typeof category !== 'string') return unavailable();
      const selected = notebookCategories(entries).find((entry) => entry.documentId === category);
      if (!selected) return unavailable();
      title = selected.title;
      const prefix = `${selected.treePath ?? selected.hpath}/`;
      // 只在该根的公开目录里查找，且以路径分段隔开同名前缀的分类。
      entries = entries.filter((entry) => entry.documentId === selected.documentId ||
        (Boolean(entry.treePath) === Boolean(selected.treePath) && (entry.treePath ?? entry.hpath).startsWith(prefix)));
    }
    const tree = blogTree(entries);
    return reply.send(renderArticlePage({ ...page, nonce, title, html: null, showSiteName: true,
      hasTopics: topics.hasLive(), blog: { section: 'directory', note: '依照笔记目录，逐篇阅读。' },
      listing: `<nav aria-label="目录">${renderBlogTree(tree) || '<p class="blog-empty">这个目录还没有文章。</p>'}</nav>`,
    }));
  });

  // 仅在读者主动续读时按稳定编号定位，正文位置不发送给站点。
  app.get<{ Params: { id: string }; Querystring: { topic?: string } }>('/read/:id', async (request, reply) => {
    const entry = discovery.entryByPublication(request.params.id);
    reply.header('cache-control', 'no-store');
    if (entry?.hasBody) {
      const topic = topics.live(request.query.topic);
      const context = topic?.articles.some(item => item.id === entry.publicationId) ? '?topic=' + topic.id : '';
      return reply.redirect(blogUrl(entry.alias) + context);
    }
    return reply.code(404).send(renderArticlePage({ ...page, nonce: publicPage(reply), title: '文章不可用',
      html: null, unavailableText: '这篇文章已不再公开，请从首页选择其他文章。' }));
  });
  app.get<{ Params: { alias: string }; Querystring: { topic?: string } }>('/blog/:alias', async (request, reply) => {
    const { alias } = request.params;
    const post = aliasPattern.test(alias) ? findPost.get(alias) as { publicationId: string; revisionId: string; seq: number; commentsEnabled: number;
      title: string; html: string; digest: string; indexable: number; titleImage: string | null } | undefined : undefined;
    const nonce = publicPage(reply);
    if (!post) {
      const historical = aliasPattern.test(alias)
        ? findPostAlias.get(alias) as { alias: string; status: string } | undefined : undefined;
      if (historical?.status === 'active' && findPost.get(historical.alias)) {
        // 旧别名永久跳转；文章撤下或回到草稿后不再跳转，按不可用处理。
        // 直接写 Location 而不走 reply.redirect，避免不同 Fastify 版本参数顺序差异。
        const topic = topics.live(request.query.topic);
        const context = topic?.articles.some(entry => entry.alias === historical.alias) ? '?topic=' + topic.id : '';
        return reply.code(context ? 302 : 301).header('location', blogUrl(historical.alias) + context).send();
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
    const current = discovery.entryByPublication(post.publicationId);
    const root = current && discovery.roots().find(entry => discovery.coveredBy(current, entry));
    const selected = current && topics.live(request.query.topic);
    const index = selected?.articles.findIndex(a => a.id === post.publicationId) ?? -1;
    // 搜索与直接访问保持原目录顺序。只有来自有效专题且仍为成员才切换前后篇。
    const topic = index >= 0 ? selected : undefined;
    let afterArticle = '';
    if (topic) afterArticle = topicNavigation(topic,index);
    else if (root) {
      const navigation = discovery.directory(root).links.get(post.publicationId);
      if (navigation) afterArticle = articleNavigation(root, navigation.node, navigation.previous, navigation.next);
    }
    const body = prepareArticleHtml(post.html);
    // 反链、相关文章和块引用预览都只用当前可见的公开文章（D81）。
    const visible = new Map<string, NonNullable<typeof current>>();
    const references = refTargets(db, collectRefIds(post.html));
    const backIds = backlinkIds(db, post.publicationId, 10);
    const relatedScores = relatedIds(db, post.publicationId, 5);
    const ids = new Set([...backIds, ...relatedScores.keys(), ...[...references.values()].map(target => target.publicationId)]);
    for (const id of ids) {
      const entry = discovery.entryByPublication(id);
      if (entry?.hasBody) visible.set(id, entry);
    }
    const backlinks = backIds.flatMap((id) => visible.get(id) ?? []);
    const related = [...relatedScores]
      .flatMap(([id, shared]) => {
        const entry = visible.get(id);
        return entry ? [{ entry, shared }] : [];
      })
      .sort((a, b) => b.shared - a.shared || (b.entry.publishedAt ?? 0) - (a.entry.publishedAt ?? 0))
      .slice(0, 3).map(({ entry }) => entry);
    const previews: Record<string, RefPreview> = {};
    for (const [refId, target] of references) {
      const entry = visible.get(target.publicationId);
      if (!entry || target.publicationId === post.publicationId) continue;
      previews[refId] = { title: entry.title, url: blogUrl(entry.alias), text: target.text };
    }
    // JSON 里的 < 必须转义，避免提前闭合 script。
    const previewHtml = Object.keys(previews).length
      ? `<script type="application/json" nonce="${nonce}" id="ref-preview-data">${JSON.stringify(previews).replace(/</g, '\\u003c')}</script>
<script nonce="${nonce}">${refPreviewScript}</script>` : '';
    // 分享卡只对公开博客文章输出；受限分享由 shares.ts 单独控制（R1）。
    const siteUrl = config.siteUrl?.replace(/\/$/, '');
    // 封面依次取题头图、正文首图，都没有时生成标题卡；og:image 必须是绝对地址（R4）。
    const firstImage = titleImageCover(post.revisionId, post.titleImage, siteUrl) ?? coverImage(post.html, config.siteUrl);
    const generated = firstImage ? undefined : await generatedCover(config.dataDir, {
      title: post.title, siteName: page.siteName ?? defaultTitle, siteUrl: config.siteUrl, version: post.digest,
    });
    const meta = {
      description: current?.summary,
      url: siteUrl ? `${siteUrl}${blogUrl(alias)}` : undefined,
      image: firstImage ?? (generated && siteUrl ? `${siteUrl}/static/${generated}` : undefined),
      keywords: discovery.tagsOf([post.publicationId]).get(post.publicationId) ?? [],
      author: config.authorName ?? page.siteName ?? defaultTitle,
      publishedAt: current?.publishedAt,
      updatedAt: current?.revisedAt ?? current?.publishedAt,
    };
    // 局部关系图放在反链列表上方：有反链才有关系可画，图数据由 /api/graph/:alias 现取（W6）。
    const backlinkGraph = backlinks.length
      ? graphSection([], nonce, {
          src: `/api/graph/${encodeURIComponent(alias)}`, compact: true, heading: '关系图',
        })
      : '';
    return reply.send(renderArticlePage({ ...page, nonce, title: post.title, html: body.html,
      ...(post.commentsEnabled ? { discussion: { publicationId:post.publicationId, seq:post.seq, email:!!page.commentEmail } } : {}),
      headings: body.headings,
      ...(current ? { readingInfo: `<div data-reading data-mode="blog" data-topic="${topic?.id ?? ''}" data-progress="blog" data-doc="${escapeHtml(post.publicationId)}" data-seq="${post.seq}" data-content-seq="${post.seq}"></div>` } : {}),
      hasTopics: !!topic || topics.hasLive(),
      blog: { section: 'article', ...(topic ? { parent: { url: topicUrl(topic.id), label: `${topic.title} · 第 ${index+1} / ${topic.articles.length} 篇` } }
        : root ? { parent: { url: rootUrl(root.id), label: root.navName } } : {}),
        note: [current?.publishedAt && '首发 ' + new Date(current.publishedAt).toISOString().slice(0,10),
          current?.revisedAt && '修订 ' + new Date(current.revisedAt).toISOString().slice(0,10)].filter(Boolean).join(' · ') },
      features: body.features, showSiteName: true, meta,
      ...(backlinkGraph ? { extraStyle: graphStyles } : {}),
      // 包一层容器，桌面上整段跟正文同列，右栏只留目录。
      afterArticle: `<div class="blog-after">${afterArticle}`
        + (backlinks.length || related.length ? `<details class="blog-explore"><summary>关联阅读${backlinks.length ? '与关系图' : ''}</summary>
            ${backlinkGraph}${backlinkSection(backlinks)}${relatedSection(related)}</details>` : '')
        + `</div>${previewHtml}`,
    }));
  });
}
