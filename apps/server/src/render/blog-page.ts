import type { BlogArticle, BlogNode, BlogRoot } from '../publish/blog-discovery.js';
import { escapeHtml } from './article-page.js';

export const blogUrl = (alias: string) => `/blog/${encodeURIComponent(alias)}`;
const rootUrl = (id: string) => `/blog/roots/${encodeURIComponent(id)}`;
const articleLink = ({ alias, title }: BlogArticle) => `<a href="${blogUrl(alias)}">${escapeHtml(title)}</a>`;

export function rootLinks(roots: readonly BlogRoot[]) {
  return roots.length ? `<nav class="blog-section" aria-labelledby="blog-roots-heading">
  <h2 id="blog-roots-heading">博客目录</h2>
  <ul class="blog-roots">${roots.map(({ id, navName }) => `<li><a href="${rootUrl(id)}">${escapeHtml(navName)}</a></li>`).join('')}</ul>
</nav>` : '';
}

export function renderBlogTree(nodes: readonly BlogNode[]): string {
  if (!nodes.length) return '';
  return `<ul class="blog-tree">${nodes.map(({ entry, children }) =>
    `<li>${entry.hasBody ? articleLink(entry) : escapeHtml(entry.title)}${renderBlogTree(children)}</li>`).join('')}</ul>`;
}

type BlogPost = BlogArticle & { summary: string; updatedAt: number | null; tags: string[] };

function postItems(posts: readonly BlogPost[]) {
  return posts.map((post) => {
    const date = post.updatedAt === null ? '' : new Date(post.updatedAt).toISOString();
    const time = date ? `<time datetime="${date}">更新于 ${date.slice(0, 10)}</time>` : '';
    const tags = post.tags.map((tag) => `<span>#${escapeHtml(tag)}</span>`).join('');
    // 没有摘要时上游会退回标题，避免同一行标题重复出现。
    const summary = post.summary === post.title ? '' : `<p>${escapeHtml(post.summary)}</p>`;
    return `<li><h3>${articleLink(post)}</h3>${summary}<div class="blog-meta">${time}${tags}</div></li>`;
  }).join('');
}

/** 标签页与归档页共用的文章列表；空状态只给一句话，不画装饰。 */
export function postListing(posts: readonly BlogPost[], emptyText = '这里还没有文章。') {
  const items = postItems(posts);
  return items ? `<ol class="blog-recent">${items}</ol>` : `<p class="blog-muted">${escapeHtml(emptyText)}</p>`;
}

export function recentPosts(posts: readonly BlogPost[]) {
  return `<section class="blog-section" aria-labelledby="blog-recent-heading">
  <h2 id="blog-recent-heading">最近更新</h2>
  ${postListing(posts, '还没有发布文章。')}
</section>`;
}

/** 标签索引只包含公开标签；数量来自当前可见文章，避免泄漏隐藏标签。列表页已有 H1，不再叠小标题。 */
export function tagIndex(tags: readonly { name: string; count: number }[]) {
  return tags.length ? `<ul class="blog-terms">${tags.map(({ name, count }) =>
    `<li><a href="/tags/${encodeURIComponent(name)}">#${escapeHtml(name)}<span class="blog-term-count">${count}</span></a></li>`).join('')}</ul>`
    : '<p class="blog-muted">还没有公开标签。</p>';
}

export function archiveIndex(years: readonly { year: number; count: number }[]) {
  return years.length ? `<ul class="blog-terms">${years.map(({ year, count }) =>
    `<li><a href="/archive/${year}">${year} 年<span class="blog-term-count">${count}</span></a></li>`).join('')}</ul>`
    : '<p class="blog-muted">还没有发布文章。</p>';
}

export const siteLinks = `<nav class="blog-section blog-links" aria-label="站点导航">
  <a href="/tags">标签</a><a href="/archive">归档</a></nav>`;

export function articleNavigation(root: BlogRoot, node: BlogNode, previous?: BlogArticle, next?: BlogArticle) {
  return `${node.children.length ? `<nav class="blog-section" aria-label="子文档"><h2>子文档</h2>${renderBlogTree(node.children)}</nav>` : ''}
  <nav class="blog-section" aria-label="文章导航"><p><a href="${rootUrl(root.id)}">查看「${escapeHtml(root.navName)}」目录</a></p>
  ${previous || next ? `<div class="blog-neighbors">
    ${previous ? `<a rel="prev" href="${blogUrl(previous.alias)}">上一篇 · ${escapeHtml(previous.title)}</a>` : ''}
    ${next ? `<a rel="next" href="${blogUrl(next.alias)}">下一篇 · ${escapeHtml(next.title)}</a>` : ''}
  </div>` : ''}</nav>`;
}
