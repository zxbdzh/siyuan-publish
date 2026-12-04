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

export function recentPosts(posts: readonly (BlogArticle & { summary: string; updatedAt: number | null; tags: string[] })[]) {
  const items = posts.map((post) => {
    const date = post.updatedAt === null ? '' : new Date(post.updatedAt).toISOString();
    const time = date ? `<time datetime="${date}">更新于 ${date.slice(0, 10)}</time>` : '';
    const tags = post.tags.map((tag) => `<span>#${escapeHtml(tag)}</span>`).join('');
    return `<li><h3>${articleLink(post)}</h3><p>${escapeHtml(post.summary)}</p><div class="blog-meta">${time}${tags}</div></li>`;
  }).join('');
  return `<section class="blog-section" aria-labelledby="blog-recent-heading">
  <h2 id="blog-recent-heading">最近更新</h2>
  ${items ? `<ol class="blog-recent">${items}</ol>` : '<p class="blog-muted">还没有发布文章。</p>'}
</section>`;
}

export function articleNavigation(root: BlogRoot, node: BlogNode, previous?: BlogArticle, next?: BlogArticle) {
  return `${node.children.length ? `<nav class="blog-section" aria-label="子文档"><h2>子文档</h2>${renderBlogTree(node.children)}</nav>` : ''}
  <nav class="blog-section" aria-label="文章导航"><p><a href="${rootUrl(root.id)}">查看「${escapeHtml(root.navName)}」目录</a></p>
  ${previous || next ? `<div class="blog-neighbors">
    ${previous ? `<a rel="prev" href="${blogUrl(previous.alias)}">上一篇 · ${escapeHtml(previous.title)}</a>` : ''}
    ${next ? `<a rel="next" href="${blogUrl(next.alias)}">下一篇 · ${escapeHtml(next.title)}</a>` : ''}
  </div>` : ''}</nav>`;
}
