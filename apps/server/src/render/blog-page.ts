import type { BlogArticle, BlogNode, BlogRoot } from '../publish/blog-discovery.js';
import { escapeHtml } from './article-page.js';

export const blogUrl = (alias: string) => `/blog/${encodeURIComponent(alias)}`;
export const rootUrl = (id: string) => `/blog/roots/${encodeURIComponent(id)}`;
const tagUrl = (name: string) => `/tags/${encodeURIComponent(name)}`;
const articleLink = ({ alias, title }: BlogArticle) => `<a href="${blogUrl(alias)}">${escapeHtml(title)}</a>`;

export const categoryUrl = (rootId: string, documentId: string) =>
  `${rootUrl(rootId)}?category=${encodeURIComponent(documentId)}`;

type DirectoryLink = { href: string; title: string };

function directoryLinks(links: readonly DirectoryLink[]) {
  return links.length ? `<nav class="blog-section" aria-labelledby="blog-roots-heading">
  <h2 id="blog-roots-heading">博客目录</h2>
  <ul class="blog-roots">${links.map(({ href, title }) => `<li><a href="${escapeHtml(href)}">${escapeHtml(title)}</a></li>`).join('')}</ul>
</nav>` : '';
}

export function renderBlogTree(nodes: readonly BlogNode[]): string {
  if (!nodes.length) return emptyListing('这个目录还没有文章。');
  return `<ul class="blog-tree">${nodes.map(({ entry, children }) =>
    `<li>${entry.hasBody ? articleLink(entry) : `<span>${escapeHtml(entry.title)}</span>`}${children.length ? renderBlogTree(children) : ''}</li>`).join('')}</ul>`;
}

type BlogPost = BlogArticle & { summary: string; publishedAt?: number | null; revisedAt?: number | null; updatedAt: number | null; tags: string[] };

// 列表项和搜索结果共用同一组时间与标签，避免两处格式漂移。
function postMeta(post: BlogPost) {
  const date = (at: number | null | undefined, label: string) => {
    if (at == null) return '';
    const iso = new Date(at).toISOString();
    return `<time datetime="${iso}">${label} ${iso.slice(0,10)}</time>`;
  };
  const time = date(post.publishedAt, '首发') + date(post.revisedAt, '修订');
  const tags = post.tags.map((tag) => `<a href="${tagUrl(tag)}">#${escapeHtml(tag)}</a>`).join('');
  return time || tags ? `<div class="blog-meta">${time}${tags}</div>` : '';
}

// 空态只引导回已有入口，不给访客添加作者侧操作。
function emptyListing(message: string, searching = false) {
  return `<div class="blog-empty"><p>${escapeHtml(message)}</p><p>${searching ? '试试更短的关键词，或' : '可以'}<a href="/">返回首页</a>${searching ? '浏览最新发布。' : '浏览最新发布，或从站点导航换个方式查找。'}</p></div>`;
}

export function postListing(posts: readonly BlogPost[], emptyText: string, heading: 'h2' | 'h3' = 'h2') {
  if (!posts.length) return emptyListing(emptyText);
  const items = posts.map((post) => {
    // 上游可能以标题代替缺失的摘要，不重复占用阅读空间。
    const summary = post.summary && post.summary !== post.title ? `<p>${escapeHtml(post.summary)}</p>` : '';
    return `<li><${heading}>${articleLink(post)}</${heading}>${summary}${postMeta(post)}</li>`;
  }).join('');
  return `<ol class="blog-recent">${items}</ol>`;
}

export function searchForm(query: string, focus = true) {
  return `<form class="blog-search" role="search" action="/search" method="get">
  <input type="search" name="q" value="${escapeHtml(query)}" placeholder="搜索标题、正文或标签" aria-label="搜索文章" maxlength="100"${query || !focus ? '' : ' autofocus'}>
  <button type="submit">搜索</button></form>`;
}

export function searchResults(posts: readonly (BlogPost & { snippet: string })[], query: string) {
  if (!posts.length) return emptyListing(`没有找到与「${query}」匹配的文章。`, true);
  return `<ol class="blog-recent">${posts.map((post) => `<li>
  <h2>${articleLink(post)}</h2><p>${escapeHtml(post.snippet)}</p>${postMeta(post)}</li>`).join('')}</ol>`;
}

export function homeListing(links: readonly DirectoryLink[], posts: readonly BlogPost[], revised: readonly BlogPost[], shelf = '') {
  const updates = revised.length ? `<section class="blog-section"><h2>近期修订</h2>${postListing(revised, '', 'h3')}</section>` : '';
  return `${searchForm('', false)}${shelf}<div class="blog-home-grid"><section class="blog-section" aria-labelledby="blog-recent-heading">
  <h2 id="blog-recent-heading">最新发布</h2>${postListing(posts, '还没有发布文章。', 'h3')}</section>
  <aside class="blog-shelf">${directoryLinks(links)}${updates}<nav class="blog-section" aria-labelledby="browse-heading">
  <h2 id="browse-heading">换个方式读</h2><ul class="blog-roots"><li><a href="/tags">按标签浏览</a></li><li><a href="/archive">按年份归档</a></li></ul>
  </nav></aside></div>`;
}

export function tagIndex(tags: readonly { name: string; count: number }[]) {
  return tags.length ? `<ul class="blog-tags">${tags.map(({ name, count }) =>
    `<li><a href="${tagUrl(name)}"><span class="tag-mark" aria-hidden="true">#</span><strong>${escapeHtml(name)}</strong><small>${count} 篇文章</small></a></li>`).join('')}</ul>`
    : emptyListing('还没有公开标签。');
}

export function archiveIndex(years: readonly { year: number; count: number }[]) {
  return years.length ? `<ol class="blog-years">${years.map(({ year, count }) =>
    `<li><a href="/archive/${year}"><strong>${year}<small> 年</small></strong><span>${count} 篇文章</span></a></li>`).join('')}</ol>`
    : emptyListing('还没有发布文章。');
}

export function articleNavigation(root: BlogRoot, node: BlogNode, previous?: BlogArticle, next?: BlogArticle) {
  return `${node.children.length ? `<nav class="blog-section" aria-label="子文档"><h2>子文档</h2>${renderBlogTree(node.children)}</nav>` : ''}
  <nav class="blog-section blog-reading-nav" aria-label="文章导航"><a class="back-to-root" href="${rootUrl(root.id)}">查看「${escapeHtml(root.navName)}」目录</a>
  ${previous || next ? `<div class="blog-neighbors">
    ${previous ? `<a rel="prev" href="${blogUrl(previous.alias)}"><small>上一篇</small>${escapeHtml(previous.title)}</a>` : ''}
    ${next ? `<a rel="next" href="${blogUrl(next.alias)}"><small>下一篇</small>${escapeHtml(next.title)}</a>` : ''}
  </div>` : ''}</nav>`;
}

/** 反链：哪些公开文章引用了当前文章的块或文档本身。 */
export function backlinkSection(entries: readonly BlogArticle[]) {
  if (!entries.length) return '';
  return `<nav class="blog-section blog-backlinks" aria-labelledby="backlinks-heading">
  <h2 id="backlinks-heading">引用这篇文章</h2>
  <ul>${entries.map((entry) => `<li>${articleLink(entry)}</li>`).join('')}</ul>
</nav>`;
}

/** 相关文章：只列同一博客内共享至少两个标签的公开文章，数量由调用方限制。 */
export function relatedSection(entries: readonly BlogArticle[]) {
  if (!entries.length) return '';
  return `<nav class="blog-section blog-related" aria-labelledby="related-heading">
  <h2 id="related-heading">相关文章</h2>
  <ul>${entries.map((entry) => `<li>${articleLink(entry)}</li>`).join('')}</ul>
</nav>`;
}

/** 块引用悬浮预览的数据；键是 ref ID，值是目标文章标题、地址和块文本。 */
export type RefPreview = { title: string; url: string; text: string };

// 预览数据放在 JSON 脚本里，正文的 data-ref-id 由脚本按需挂上浮层。
export const refPreviewScript = `(function(){
var node=document.getElementById('ref-preview-data');
if(!node)return;
var map={};try{map=JSON.parse(node.textContent||'{}')}catch(e){return;}
var tip=document.createElement('div');tip.className='ref-preview';tip.setAttribute('role','tooltip');tip.hidden=true;
document.body.appendChild(tip);
var current=null,timer=0;
function hide(){clearTimeout(timer);tip.hidden=true;current=null;}
// 鼠标从链接移到浮层要跨过几像素空隙，一离开链接就收起会让浮层里的链接永远点不到。
function hideSoon(){clearTimeout(timer);timer=setTimeout(hide,160);}
tip.addEventListener('mouseenter',function(){clearTimeout(timer)});
tip.addEventListener('mouseleave',hide);
function show(el,info){
  // 从浮层移回原链接会再次触发 mouseenter，此时不该重建内容。
  if(current===el){clearTimeout(timer);tip.hidden=false;return;}
  current=el;tip.textContent='';
  var title=document.createElement('a');title.href=info.url;title.textContent=info.title;
  tip.appendChild(title);
  if(info.text){var text=document.createElement('p');text.textContent=info.text;tip.appendChild(text);}
  tip.hidden=false;
  var rect=el.getBoundingClientRect(),left=Math.min(rect.left,window.innerWidth-tip.offsetWidth-8);
  tip.style.left=Math.max(8,left)+'px';
  tip.style.top=(rect.bottom+6)+'px';
}
var refs=document.querySelectorAll('[data-ref-id]');
for(var i=0;i<refs.length;i++){
  (function(el){
    var info=map[el.getAttribute('data-ref-id')];
    if(!info)return;
    // 鼠标还在浮层上，或焦点已经进了浮层，都算仍然在看这张卡。
    function keep(){return document.activeElement===el||tip.contains(document.activeElement);}
    el.classList.add('ref-previewable');el.tabIndex=0;
    el.addEventListener('mouseenter',function(){show(el,info)});
    el.addEventListener('focus',function(){show(el,info)});
    el.addEventListener('mouseleave',function(){if(!keep())hideSoon()});
    el.addEventListener('blur',function(){if(!keep())hideSoon()});
    // 手机没有 hover，点一下切换预览；Esc 关闭。
    el.addEventListener('click',function(){if(current===el)hide();else show(el,info)});
    el.addEventListener('keydown',function(event){if(event.key==='Escape')hide()});
  })(refs[i]);
}
window.addEventListener('scroll',hide,{passive:true});
})();`;
