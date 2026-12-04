import type { BlogArticle, BlogNode, BlogRoot } from '../publish/blog-discovery.js';
import { escapeHtml } from './article-page.js';

export const blogUrl = (alias: string) => `/blog/${encodeURIComponent(alias)}`;
export const rootUrl = (id: string) => `/blog/roots/${encodeURIComponent(id)}`;
const tagUrl = (name: string) => `/tags/${encodeURIComponent(name)}`;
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
    `<li>${entry.hasBody ? articleLink(entry) : `<span>${escapeHtml(entry.title)}</span>`}${renderBlogTree(children)}</li>`).join('')}</ul>`;
}

type BlogPost = BlogArticle & { summary: string; updatedAt: number | null; tags: string[] };

// 列表项和搜索结果共用同一组时间与标签，避免两处格式漂移。
function postMeta(post: BlogPost) {
  const date = post.updatedAt === null ? '' : new Date(post.updatedAt).toISOString();
  const time = date ? `<time datetime="${date}">更新于 ${date.slice(0, 10)}</time>` : '';
  const tags = post.tags.map((tag) => `<a href="${tagUrl(tag)}">#${escapeHtml(tag)}</a>`).join('');
  return time || tags ? `<div class="blog-meta">${time}${tags}</div>` : '';
}

export function postListing(posts: readonly BlogPost[], emptyText: string, heading: 'h2' | 'h3' = 'h2') {
  if (!posts.length) return `<p class="blog-empty">${escapeHtml(emptyText)}</p>`;
  const items = posts.map((post) => {
    // 上游可能以标题代替缺失的摘要，不重复占用阅读空间。
    const summary = post.summary && post.summary !== post.title ? `<p>${escapeHtml(post.summary)}</p>` : '';
    return `<li><${heading}>${articleLink(post)}</${heading}>${summary}${postMeta(post)}</li>`;
  }).join('');
  return `<ol class="blog-recent">${items}</ol>`;
}

export function searchForm(query: string) {
  return `<form class="blog-search" role="search" action="/search" method="get">
  <input type="search" name="q" value="${escapeHtml(query)}" placeholder="搜索标题、正文或标签" aria-label="搜索文章" maxlength="100"${query ? '' : ' autofocus'}>
  <button type="submit">搜索</button></form>`;
}

export function searchResults(posts: readonly (BlogPost & { snippet: string })[], query: string) {
  if (!posts.length) return `<p class="blog-empty">没有找到与「${escapeHtml(query)}」匹配的文章。</p>`;
  return `<ol class="blog-recent">${posts.map((post) => `<li>
  <h2>${articleLink(post)}</h2><p>${escapeHtml(post.snippet)}</p>${postMeta(post)}</li>`).join('')}</ol>`;
}

export function homeListing(roots: readonly BlogRoot[], posts: readonly BlogPost[]) {
  return `<div class="blog-home-grid"><section class="blog-section" aria-labelledby="blog-recent-heading">
  <h2 id="blog-recent-heading">最近更新</h2>${postListing(posts, '还没有发布文章。', 'h3')}</section>
  <aside class="blog-shelf">${rootLinks(roots)}<nav class="blog-section" aria-labelledby="browse-heading">
  <h2 id="browse-heading">换个方式读</h2><ul class="blog-roots"><li><a href="/tags">按标签浏览</a></li><li><a href="/archive">按年份归档</a></li></ul>
  </nav></aside></div>`;
}

export function tagIndex(tags: readonly { name: string; count: number }[]) {
  return tags.length ? `<ul class="blog-tags">${tags.map(({ name, count }) =>
    `<li><a href="${tagUrl(name)}"><span class="tag-mark" aria-hidden="true">#</span><strong>${escapeHtml(name)}</strong><small>${count} 篇文章</small></a></li>`).join('')}</ul>`
    : '<p class="blog-empty">还没有公开标签。</p>';
}

export function archiveIndex(years: readonly { year: number; count: number }[]) {
  return years.length ? `<ol class="blog-years">${years.map(({ year, count }) =>
    `<li><a href="/archive/${year}"><strong>${year}<small> 年</small></strong><span>${count} 篇文章</span></a></li>`).join('')}</ol>`
    : '<p class="blog-empty">还没有发布文章。</p>';
}

export function articleNavigation(root: BlogRoot, node: BlogNode, previous?: BlogArticle, next?: BlogArticle) {
  return `${node.children.length ? `<nav class="blog-section" aria-label="子文档"><h2>子文档</h2>${renderBlogTree(node.children)}</nav>` : ''}
  <nav class="blog-section blog-reading-nav" aria-label="文章导航"><a class="back-to-root" href="${rootUrl(root.id)}">查看「${escapeHtml(root.navName)}」目录</a>
  ${previous || next ? `<div class="blog-neighbors">
    ${previous ? `<a rel="prev" href="${blogUrl(previous.alias)}"><small>上一篇</small>${escapeHtml(previous.title)}</a>` : ''}
    ${next ? `<a rel="next" href="${blogUrl(next.alias)}"><small>下一篇</small>${escapeHtml(next.title)}</a>` : ''}
  </div>` : ''}</nav>`;
}
