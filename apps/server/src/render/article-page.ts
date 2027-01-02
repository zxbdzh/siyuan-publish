import { load } from 'cheerio';
import type { StaticManifest } from '../static-assets.js';
import type { ArticleHeading } from './article-body.js';
import { highlightScript, mermaidScript } from './article-scripts.js';
import { articleLightboxScript } from './article-lightbox.js';
import { shareTableScript, shareTableStyles } from './share-table.js';
import { shareReaderStyles } from './share-reader.js';
import { readingControls, readerStyles, readingScript, settingsPanel } from './reading.js';
import { discussionPanel, discussionScript, discussionStyles, type Discussion } from './discussion.js';

export type ArticleFeatures = { math: boolean; code: boolean; mermaid: boolean };

/**
 * 分享卡与结构化数据。只有公开博客文章页传入；密码和仅链接分享不传，
 * 避免链接预览爬虫绕过访问保护读到标题与摘要（R1）。
 */
export type ArticleMeta = {
  description?: string | undefined;
  /** 规范地址；同时用于 canonical 与 og:url。 */
  url?: string | undefined;
  /** 封面绝对地址；题头图与生成回退在后续工作项补齐。 */
  image?: string | undefined;
  /** 公开标签，写入 meta keywords 与 JSON-LD。 */
  keywords?: readonly string[] | undefined;
  author?: string | undefined;
  publishedAt?: number | null | undefined;
  updatedAt?: number | null | undefined;
};

export type ArticlePageOptions = {
  title: string;
  /** null 表示分享或文章不可用。 */
  html: string | null;
  nonce: string;
  manifest: StaticManifest;
  /** 亮色主题名与暗色主题名；同名表示该主题自带亮暗两套变量。 */
  theme: string;
  darkTheme: string;
  /** 正文实际用到的渲染能力；缺省时只输出基础外壳。 */
  features?: ArticleFeatures;
  /** highlight.js 主题名，对应导出的 styles/<name>.min.css。 */
  codeTheme?: string | undefined;
  codeDarkTheme?: string | undefined;
  siteName?: string | undefined;
  showSiteName?: boolean;
  unavailableText?: string;
  shareDirectory?: string;
  beforeTitle?: string;
  readingInfo?: string;
  homeLabel?: string;
  /** 分享页：单篇也显示本文目录，右栏和正文并排。 */
  sharePage?: boolean;
  shareUnlock?: string;
  /** 分享页「返回首页」的目标；独立分享域名下指向博客主域，缺省为站内根路径。 */
  homeHref?: string;
  afterArticle?: string;
  discussion?: Discussion;
  /** 正文标题锚点；博客文章用它生成目录。 */
  headings?: ArticleHeading[];
  /** 首页或目录的站点内容，由服务端模板生成。 */
  listing?: string;
  /** 仅公开博客使用索引导航；分享页和不可用页保留各自的阅读结构。 */
  hasTopics?: boolean;
  blog?: { section: 'home' | 'topics' | 'tags' | 'archive' | 'directory' | 'article' | 'search' | 'graph'; note?: string;
    parent?: { url: string; label: string } };
  /** 页面专属样式；关系图等单页的样式就近维护，不进公共样式表。 */
  extraStyle?: string;
  /** 是否上报访问统计；不可用页、历史预览等非公开阅读默认关闭。 */
  trackVisits?: boolean;
  /** 分享卡与结构化数据；缺省时 head 只保留原有标签。 */
  meta?: ArticleMeta | undefined;
};

const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => escapes[char]!);
}

const themeScript = `(function(){var r=document.documentElement,k='siyuan-publish-theme',m=null;try{m=localStorage.getItem(k)}catch(e){}m=m||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');r.dataset.themeMode=m;if(r.classList.contains('neo-palette-retroconsole')){r.classList.toggle('neo-mode-light',m==='light');r.classList.toggle('neo-mode-dark',m==='dark')}var l=document.querySelectorAll('link[data-theme-link]');for(var i=0;i<l.length;i++){var t=l[i].getAttribute('data-theme-link');l[i].media=t==='both'||t===m?'all':'not all';}})();`;

const toggleScript = `(function(){var r=document.documentElement,k='siyuan-publish-theme';function a(v){r.dataset.themeMode=v;if(r.classList.contains('neo-palette-retroconsole')){r.classList.toggle('neo-mode-light',v==='light');r.classList.toggle('neo-mode-dark',v==='dark')}var l=document.querySelectorAll('link[data-theme-link]');for(var i=0;i<l.length;i++){var t=l[i].getAttribute('data-theme-link');l[i].media=t==='both'||t===v?'all':'not all';}var b=document.querySelector('[data-theme-toggle]');if(b){b.setAttribute('aria-pressed',v==='dark'?'true':'false');b.textContent=v==='dark'?'亮色':'暗色';}}a(r.dataset.themeMode==='dark'?'dark':'light');var b=document.querySelector('[data-theme-toggle]');if(b){b.addEventListener('click',function(){var n=r.dataset.themeMode==='dark'?'light':'dark';try{localStorage.setItem(k,n)}catch(e){}a(n);});}})();`;

// 访问统计只上报站点路径和来源域名，服务端再按天聚合；不加载第三方脚本（D42）。
const visitsScript = `(function(){function send(){try{var body=JSON.stringify({path:location.pathname,referrer:document.referrer||''});if(navigator.sendBeacon){navigator.sendBeacon('/api/visits',new Blob([body],{type:'application/json'}));}else{fetch('/api/visits',{method:'POST',headers:{'content-type':'application/json'},body:body,keepalive:true});}}catch(e){}}if(document.readyState==='complete'){setTimeout(send,0);}else{addEventListener('load',send);}})();`;

// 数据库快照导出后只是一张静态表；这里补上筛选、排序和分页，只操作已发布的 DOM 行。
const avTableScript = `(function(){
function num(text){var n=parseFloat(text.replace(/[^0-9.\\-]/g,''));return isNaN(n)?null:n;}
function make(tag,cls){var el=document.createElement(tag);if(cls)el.className=cls;return el;}
function icon(d){
  var ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
  svg.setAttribute('viewBox','0 0 16 16');svg.setAttribute('aria-hidden','true');path.setAttribute('d',d);svg.appendChild(path);return svg;
}
var tables=document.querySelectorAll('[data-type="NodeTable"] table');
for(var i=0;i<tables.length;i++)setup(tables[i]);
function setup(table){
  var head=table.tHead,body=table.tBodies[0];
  if(!head||!body)return;
  var rows=[].slice.call(body.rows);
  // 行数少的表格不加工具条，避免工具条比表格本身还高。
  if(rows.length<6)return;
  var heads=[].slice.call(head.rows[0].cells);
  var pageSize=20,page=0,pages=1,sortCol=-1,sortDir=1,query='';
  // 筛选栏和滚动区共用外框，宽表只在原有的可聚焦滚动区内移动。
  var scroll=table.closest('.table-scroll')||table,view=make('div','av-view');
  scroll.before(view);view.setAttribute('data-av-table','');view.appendChild(scroll);table.classList.add('av-grid');
  var tools=make('div','av-tools'),search=make('label','av-search'),pager=make('div','av-pager');
  var input=make('input','av-filter');input.type='search';input.placeholder='筛选表格行';
  input.setAttribute('aria-label','筛选表格行');search.append(icon('M11 6.5a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Zm-1.3 3.2L14 14'),input);
  var info=make('span','av-info');info.setAttribute('role','status');
  var count=make('span'),position=make('span','av-position');info.append(count,position);
  function pageButton(label,cls){var b=make('button',cls);b.type='button';b.setAttribute('aria-label',label);b.title=label;return b;}
  var prev=pageButton('上一页','av-prev'),next=pageButton('下一页','av-next');
  prev.append(icon('m10 3-5 5 5 5'));next.append(icon('m6 3 5 5-5 5'));
  pager.append(info,prev,next);tools.append(search,pager);view.prepend(tools);
  // 只对整列都是数字的快照做尾部对齐，不把编号、日期或混合文本当成数量列。
  heads.forEach(function(cell,index){
    if(rows.every(function(row){var c=row.cells[index];return c&&/^[+-]?\\d+(?:\\.\\d+)?$/.test(c.textContent.trim());})){
      cell.classList.add('av-number');rows.forEach(function(row){row.cells[index].classList.add('av-number');});
    }
  });
  function applySort(){
    for(var i=0;i<heads.length;i++)heads[i].setAttribute('aria-sort',i===sortCol?(sortDir>0?'ascending':'descending'):'none');
  }
  function render(){
    var visible=rows.filter(function(row){return !query||row.textContent.toLowerCase().indexOf(query)>-1;});
    if(sortCol>=0){
      visible.sort(function(a,b){
        var x=(a.cells[sortCol]||{}).textContent||'',y=(b.cells[sortCol]||{}).textContent||'';
        var nx=num(x),ny=num(y);
        // 两边都像数字时按数值排，否则按中文文本排；日期等混合内容退回文本比较。
        if(nx!==null&&ny!==null&&x.trim()&&y.trim())return (nx-ny)*sortDir;
        return x.trim().localeCompare(y.trim(),'zh-CN',{numeric:true})*sortDir;
      });
    }
    pages=Math.max(1,Math.ceil(visible.length/pageSize));
    if(page>pages-1)page=pages-1;
    for(var i=0;i<rows.length;i++)rows[i].hidden=true;
    for(var i=0;i<visible.length;i++){
      var row=visible[i];body.appendChild(row);
      row.hidden=i<page*pageSize||i>=(page+1)*pageSize;
    }
    // 未匹配的行按原顺序留在末尾，保持导出时的相对位置。
    for(var i=0;i<rows.length;i++)if(visible.indexOf(rows[i])<0)body.appendChild(rows[i]);
    count.textContent=visible.length+' 行';position.textContent=visible.length?'第 '+(page+1)+' / '+pages+' 页':'没有匹配';
    prev.disabled=page<=0;next.disabled=page>=pages-1;
    applySort();
  }
  input.addEventListener('input',function(){query=input.value.trim().toLowerCase();page=0;render();});
  prev.addEventListener('click',function(){if(page>0){page--;render();}});
  next.addEventListener('click',function(){if(page<pages-1){page++;render();}});
  [].forEach.call(heads,function(cell,index){
    cell.classList.add('av-sortable');cell.tabIndex=0;
    cell.addEventListener('click',function(){
      if(sortCol===index)sortDir=-sortDir;else{sortCol=index;sortDir=1;}
      page=0;render();
    });
    // 表头是键盘焦点，Enter/空格与点击等价。
    cell.addEventListener('keydown',function(event){
      if(event.key==='Enter'||event.key===' '){event.preventDefault();cell.click();}
    });
  });
  render();
}
})();`;

// 站点只做阅读布局，颜色、字体和块外观交给思源主题的 b3 变量。
const siteStyles = `
:root { color-scheme: light dark; }
/* 背景颜色取 surface：Neo 等主题给 body 指定 surface 色，html 用同色才不会在内容区外露出分界。 */
html { background: var(--b3-theme-surface, var(--b3-theme-background, #fff)); color: var(--b3-theme-on-background, #1f2328); }
/* 背景只放到 html：Neo 这类主题会给 body 指定 surface 色，覆盖 body 会丢失主题层次。 */
body { margin: 0; font-family: var(--b3-font-family, 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif); }
.site-bar { position: sticky; inset-block-start: 0; z-index: 10; display: flex; align-items: center; justify-content: space-between; gap: 1rem;
  max-inline-size: 46rem; margin: 0 auto; padding: .85rem clamp(1rem, 4vw, 2rem);
  background: var(--b3-theme-surface, var(--b3-theme-background, #fff)); border-block-end: 1px solid var(--b3-border-color, #d0d7de); }
.site-name { display: inline-flex; align-items: center; gap: .5rem; color: var(--b3-theme-on-background, inherit); font-weight: 650; letter-spacing: .01em; text-decoration: none; }
.site-name::before { content: ""; inline-size: .6rem; block-size: .6rem; border-radius: 2px; background: var(--b3-theme-primary, #3574f0); }
.theme-toggle { border: 1px solid var(--b3-border-color, #d0d7de); border-radius: 6px;
  background: var(--b3-theme-surface, #f5f5f5); color: inherit; padding: .35rem .7rem;
  font: inherit; font-size: .85rem; cursor: pointer; transition: background .15s, border-color .15s; }
.theme-toggle:hover { background: var(--b3-theme-surface-lighter, #eaeef2); border-color: var(--b3-theme-primary, #3574f0); }
.theme-toggle:focus-visible { outline: 2px solid var(--b3-theme-primary, #3574f0); outline-offset: 2px; }
.article-wrap { max-inline-size: 46rem; margin: 0 auto;
  padding: clamp(2rem, 6vw, 3.5rem) clamp(1rem, 4vw, 2rem) 5rem; }
.article-title { margin: 0 0 1.5rem; font-size: clamp(1.75rem, 1.4rem + 1.6vw, 2.5rem); line-height: 1.3; }
/* 多篇分享单独加宽，单篇与博客不承担目录的空间。 */
.share-reading { display: grid; grid-template-columns: minmax(0, 46rem) minmax(0, 15rem); align-items: start;
  gap: clamp(1rem, 4vw, 2.5rem); max-inline-size: 62rem; }
.share-reading > article { min-inline-size: 0; }
.share-reading .article-title { overflow-wrap: anywhere; }
/* 侧栏整体吸顶，文档树和本文目录一起跟随滚动。 */
.share-reading > .share-side { position: sticky; inset-block-start: 4.5rem; min-inline-size: 0;
  display: grid; gap: .75rem; align-content: start; }
.share-side .blog-toc { margin: 0; }
.share-directory { min-inline-size: 0;
  border: 1px solid var(--b3-border-color, #d0d7de); border-radius: 8px;
  background: var(--b3-theme-background, Canvas); color: var(--b3-theme-on-background, CanvasText); font-size: .875rem; }
.share-directory summary { padding: .75rem; font-weight: 650; cursor: pointer; }
.share-directory summary span { margin-inline-start: .4rem; color: var(--b3-theme-on-surface, inherit); font-variant-numeric: tabular-nums; }
.share-directory ul { margin: 0; padding: .35rem; list-style: none; max-block-size: min(50vh, 28rem); overflow: auto;
  border-block-start: 1px solid var(--b3-border-color, #d0d7de); }
.share-directory a { display: block; padding: .45rem .55rem; padding-inline-start: calc(.55rem + var(--share-depth, 0) * .65rem);
  color: inherit; text-decoration: none; border-radius: 5px; overflow-wrap: anywhere; }
.share-directory .share-depth-1 { --share-depth: 1; }
.share-directory .share-depth-2 { --share-depth: 2; }
.share-directory .share-depth-3 { --share-depth: 3; }
.share-directory .share-depth-4 { --share-depth: 4; }
.share-directory a:hover, .share-directory a[aria-current] { background: var(--b3-theme-surface-lighter, ButtonFace); }
.share-directory a[aria-current] { color: var(--b3-theme-primary, LinkText); font-weight: 650; }
.share-unlock { box-sizing: border-box; inline-size: min(calc(100% - 2rem), 25rem); margin: clamp(2rem, 10vh, 6rem) auto;
  padding: 1.5rem; border: 1px solid var(--b3-border-color, #d0d7de); border-radius: 8px;
  background: var(--b3-theme-background, Canvas); color: var(--b3-theme-on-background, CanvasText); }
.share-unlock h1 { margin: 0 0 .5rem; font-size: 1.125rem; }
.share-unlock form { display: grid; gap: .5rem; font-size: .875rem; }
.share-unlock p { margin: 0 0 .5rem; color: var(--b3-theme-on-surface, inherit); }
.share-unlock [role="alert"] { color: var(--b3-theme-error, inherit); }
.share-unlock :is(input[type="password"], button) { box-sizing: border-box; min-inline-size: 0; min-block-size: 2.5rem;
  padding: .5rem .75rem; border: 1px solid var(--b3-border-color, #d0d7de); border-radius: 5px; font: inherit; }
.share-unlock input { background: var(--b3-theme-surface, Canvas); color: inherit; }
.share-unlock button { margin-block-start: .35rem; background: var(--b3-theme-primary, Highlight);
  color: var(--b3-theme-on-primary, HighlightText); border-color: transparent; cursor: pointer; }
.share-directory :is(summary, a):focus-visible, .share-unlock :is(input, button):focus-visible {
  outline: 2px solid var(--b3-theme-primary, Highlight); outline-offset: -2px; }
@media (max-width: 760px) {
  .share-reading { grid-template-columns: minmax(0, 1fr); padding-block-start: 1rem; }
  .share-side { position: static; grid-row: 1; }
  .share-directory ul { max-block-size: 30vh; }
}
.protyle { max-inline-size: 100%; }
.protyle-wysiwyg { outline: none; }
.protyle-wysiwyg img { max-inline-size: 100%; height: auto; }
.protyle-wysiwyg iframe.syp-html-block { display: block; width: 100%; max-width: 100%; min-height: 320px; height: 480px; border: 0; background: transparent; }
.protyle-wysiwyg .table-scroll { overflow-x: auto; }
.protyle-wysiwyg .katex-display { overflow-x: auto; overflow-y: hidden; }
/* 思源只给 KaTeX 行加了左侧弹性占位；没有右侧占位时整条公式会被推到行尾，补对称占位让它居中。 */
.protyle-wysiwyg .katex-display > .katex > .katex-html::after { content: ""; flex: 1; }
/* 思源编辑器里代码块的换行和任务框靠内联样式与 SVG，导出后需要补等价样式。 */
.protyle-wysiwyg .code-block .hljs > div:last-child { display: block; white-space: pre-wrap;
  word-break: break-word; }
/* 高亮脚本给内层也加了 .hljs，避免再吃一次思源外层容器的 padding 和 85% 字号。 */
.protyle-wysiwyg .code-block .hljs > .hljs { padding: 0; font-size: inherit; min-height: 0; }
/* 无序列表的圆点是编辑器里的 SVG 图标，导出清洗会移除 svg，只剩空容器，这里按主题色补回。 */
.protyle-wysiwyg .list[data-subtype="u"] > .li > .protyle-action::before {
  content: ""; inline-size: .35em; block-size: .35em; border-radius: 50%;
  background: var(--b3-theme-on-surface-light, currentColor); margin: auto; }
.protyle-wysiwyg .protyle-action--task::after { content: ""; box-sizing: border-box;
  border: 1px solid var(--b3-theme-on-surface-light, rgba(154, 160, 166, .68));
  background: var(--b3-theme-background, #fff); }
.protyle-wysiwyg .protyle-task--done > .protyle-action--task::after {
  border-color: var(--b3-theme-primary, #3574f0); background: var(--b3-theme-primary, #3574f0); }
.protyle-wysiwyg .protyle-task--done > .protyle-action--task::before { content: "";
  position: absolute; inset: 0; margin: auto; z-index: 1; inline-size: .45em; block-size: .25em;
  border-inline-start: 2px solid var(--b3-theme-background, #fff);
  border-block-end: 2px solid var(--b3-theme-background, #fff);
  transform: rotate(-45deg) translateY(-.05em); }
/* 公式与图表渲染失败时保留源码，按代码样式展示方便对照。 */
.protyle-wysiwyg .math-error, .protyle-wysiwyg .mermaid-error { display: block; white-space: pre-wrap;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace; color: var(--b3-theme-error, #d23f31); }
.protyle-wysiwyg [data-subtype="mermaid"] { overflow-x: auto; }
/* 仅错误页占满视口：让主区自动分配顶栏之外的高度，避免估算顶栏高度造成滚动条。 */
.unavailable-page { --unavailable-accent: var(--b3-theme-accent, var(--b3-theme-primary, #3574f0));
  --unavailable-ink: var(--_brutalism-ink, var(--b3-theme-on-background, #1f2328));
  display: flex; flex-direction: column; min-block-size: 100svh;
  background: var(--b3-theme-background, #fff); }
.unavailable-page .site-bar { box-sizing: border-box; inline-size: 100%; max-inline-size: 50rem; flex: none;
  background: transparent; border-block-end-color: color-mix(in srgb, var(--unavailable-ink) 30%, transparent); }
.unavailable-page .site-name { min-inline-size: 0; overflow-wrap: anywhere; }
.unavailable-page .site-name::before { border-radius: 0; background: var(--unavailable-accent); flex: none; }
.unavailable-page .theme-toggle { flex: none; border-radius: 0; border-color: var(--unavailable-ink); }
.unavailable { box-sizing: border-box; flex: 1; display: grid; place-items: center;
  padding: clamp(1.75rem, 5vw, 3rem) clamp(1.25rem, 4vw, 2rem); }
/* 状态码不写在页面上，改由标题承担视觉重心，顶部强调条保留粗野主义的版面感。 */
.unavailable-panel { box-sizing: border-box; inline-size: 100%; max-inline-size: 34rem;
  padding: clamp(1.75rem, 4vw, 2.75rem);
  border: 1.5px solid var(--unavailable-ink); box-shadow: 6px 6px 0 var(--unavailable-ink);
  border-block-start: .5rem solid var(--unavailable-accent);
  background: var(--b3-theme-background, #fff); }
.unavailable .article-title { margin: 0 0 1rem; font-size: clamp(1.9rem, 4vw, 2.4rem); font-weight: 800;
  line-height: 1.3; color: var(--b3-theme-on-background, #1f2328); overflow-wrap: anywhere; }
.unavailable p { margin: 0; max-inline-size: 24em; font-size: .95rem; line-height: 1.85;
  color: var(--b3-theme-on-background, #1f2328); overflow-wrap: anywhere; }
/* 用主题正文色与底色反相，兼顾 Neo 暗色强调色和默认主题的按钮对比度。 */
.unavailable-home { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center;
  min-block-size: 2.75rem; margin-block-start: 2rem; padding: .7rem 1.35rem;
  border: 1.5px solid var(--unavailable-ink); border-radius: 0;
  background: var(--b3-theme-on-background, #1f2328); color: var(--b3-theme-background, #fff);
  text-decoration: none; font-size: .9rem; font-weight: 650; line-height: 1.4;
  box-shadow: var(--neo-main-shadow, 2px 2px 0 var(--unavailable-ink)); }
.unavailable-home:hover { text-decoration: underline; text-underline-offset: .25em; }
.unavailable-home:active { transform: translate(2px, 2px); box-shadow: none; }
.unavailable-home:focus-visible { outline: 3px solid var(--unavailable-accent); outline-offset: 5px; }
/* 博客页统一用手记式纸墨排版。主题负责配色；无 Neo 或无清单时，手动切换也有完整的亮暗底色。 */
.blog-page, .reader-page { --paper: var(--b3-theme-background, #f2f2ef); --tint: var(--b3-theme-surface, #e3e3de);
  --text: var(--b3-theme-on-background, #171717); --cover: var(--b3-theme-accent, #7a0a0a);
  --book-line: var(--_brutalism-ink, #454541); --muted: color-mix(in srgb, var(--text) 77%, var(--paper));
  --leaf: color-mix(in srgb, var(--paper) 86%, white); --rule: color-mix(in srgb, var(--text) 31%, var(--paper)); --gutter: clamp(1.1rem, 5vw, 4rem);
  --measure: 60rem; --display: 'Songti SC', 'Noto Serif CJK SC', 'SimSun', serif;
  min-block-size: 100svh; background: var(--paper); color: var(--text); }
[data-theme-mode="dark"] :is(.blog-page, .reader-page) { --paper: var(--b3-theme-background, #333); --tint: var(--b3-theme-surface, #404040);
  --text: var(--b3-theme-on-background, #ededed); --cover: var(--b3-theme-accent, #ab8e8e); --book-line: var(--_brutalism-ink, #181818); }
.blog-home-page { --measure: 65rem; } .blog-article-page { --measure: 47rem; }
.blog-bar, .blog-main, .blog-foot { position: relative; box-sizing: border-box; inline-size: min(calc(100% - 2 * var(--gutter)), var(--measure)); margin-inline: auto; }
.blog-bar, .blog-foot { display: flex; align-items: center; gap: clamp(.6rem, 2vw, 2rem); overflow-wrap: anywhere; }
.blog-bar { min-block-size: 4rem; border-block-end: 2px solid var(--text); font-size: .9rem; }
.blog-page :where(.blog-bar, .blog-cover, .blog-section, .blog-recent, .blog-tags, .blog-years, .blog-tree, .blog-foot) a { color: inherit; text-decoration: none; }
.blog-page a:hover:not(.protyle a) { text-decoration: underline; text-underline-offset: .22em; }
.blog-page :is(a, button):focus-visible { outline: 3px solid var(--text); outline-offset: 3px; }
.blog-brand { display: flex; align-items: center; gap: .6em; min-inline-size: 0; margin-inline-end: auto; font-weight: 750; }
.blog-brand::before { content: ''; flex: none; width: .9rem; height: 1.1rem; background: var(--cover); border-inline-start: .3rem double var(--paper); outline: 1px solid var(--cover); }
.blog-bar nav { display: flex; flex: none; gap: clamp(.25rem, 1.2vw, 1rem); }
.blog-bar nav a { display: grid; align-items: center; min-block-size: 2.75rem; padding-inline: .2rem; }
.blog-bar [aria-current] { color: color-mix(in srgb, var(--cover) 72%, var(--text)); font-weight: 750; text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: .5em; }
:is(.blog-bar, .reader-page .site-bar) .theme-toggle { flex: none; border-radius: 0; padding: .45rem .7rem; background: var(--tint); color: var(--text); border-color: var(--book-line); box-shadow: 2px 2px var(--book-line); }
:is(.blog-bar, .reader-page .site-bar) .theme-toggle::before { content: ''; display: inline-block; width: .75em; height: .75em; border: 1px solid; border-radius: 50%; margin-inline-end: .45em; background: linear-gradient(90deg, currentColor 50%, transparent 50%); }
.blog-main { margin-block-start: clamp(1.3rem, 3.3vw, 3rem); }
.blog-cover { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: clamp(1.25rem, 3vw, 2.3rem);
  border: 1px solid var(--book-line); border-inline-start: .55rem solid var(--cover); box-shadow: 3px 3px var(--book-line); background: var(--tint); margin-block-end: clamp(1.5rem, 3vw, 2.5rem); }
.cover-text { min-inline-size: 0; overflow-wrap: anywhere; }
.cover-tab { color: var(--muted); font-size: .85rem; font-weight: 650; }
.cover-tab a { text-decoration: underline; text-underline-offset: .24em; }
.blog-cover .article-title { color: var(--text); margin: .4rem 0 0; font: 800 clamp(2.4rem, 5.7vw, 4.4rem)/1.16 var(--display); }
.cover-note { margin: .85rem 0 0; max-inline-size: 43em; white-space: pre-wrap; line-height: 1.65; font-size: .96rem; color: var(--muted); }
.cover-books { display: block; flex: none; inline-size: clamp(8rem, 20vw, 15rem); }
/* 首页保留手记封面，内页用轻标题；不在标题和目录之间再叠一条横线。 */
.blog-page:not(.blog-home-page) .blog-cover { border: 0; box-shadow: none; background: none; padding: 0; }
.blog-page:not(.blog-home-page) .article-title { font-size: clamp(1.85rem, 3.6vw, 2.75rem); line-height: 1.3; }
.blog-page:not(.blog-home-page) .cover-tab { margin-block-end: .65rem; }
.blog-page:not(.blog-home-page) .cover-tab a { display: inline-block; padding-block: .35rem; }
.blog-page:not(.blog-home-page) .cover-note { margin-block-start: .75rem; }
/* 搜索框沿用纸墨风格，移动端保持大点击区域。 */
.blog-search { display: flex; gap: .55rem; margin-block-end: clamp(1.5rem, 3vw, 2.2rem); }
.blog-search input { flex: 1; min-inline-size: 0; padding: .7rem .85rem; border: 1px solid var(--book-line);
  background: var(--leaf); color: var(--text); font: inherit; box-shadow: var(--neo-main-shadow, 2px 2px var(--book-line)); }
.blog-search button { flex: none; padding: .7rem 1.1rem; border: 1px solid var(--book-line); background: var(--cover);
  color: var(--paper); font: inherit; font-weight: 700; box-shadow: 2px 2px var(--book-line); cursor: pointer; }
.blog-search button:active { transform: translate(2px, 2px); box-shadow: none; }
.blog-main > .protyle { margin: 0 auto 2rem; max-inline-size: 47rem; }
.blog-article-body > .protyle { margin: 0 auto 2rem; max-inline-size: 47rem; }
/* 目录沿页边细线展开；层级只缩进文字，让当前节标记始终落在同一条索引线上。 */
.blog-toc { min-inline-size: 0; margin-block-end: 1.75rem; padding-block: .25rem .65rem;
  border-block: 1px solid var(--rule); color: var(--muted); }
.blog-toc details { margin: 0; padding: 0; border: 0; background: transparent; box-shadow: none; }
.blog-toc details > summary { box-sizing: border-box; display: flex; align-items: center; justify-content: flex-start; gap: .75rem;
  min-block-size: 44px; margin: 0; padding: 0 .25rem; border: 0; border-radius: 0; background: transparent; box-shadow: none;
  color: var(--text); font: 700 .95rem/1.5 var(--display); letter-spacing: .12em; text-align: start; list-style: none; cursor: pointer; }
/* 导出主题自带折叠箭头和悬停底色，目录使用自己的轻量标记。 */
.blog-toc details > summary::before { content: none; }
.blog-toc details > summary:hover { color: var(--cover); background: transparent; }
.blog-toc summary:focus-visible { outline: 2px solid var(--cover); outline-offset: 2px; }
.blog-toc summary::-webkit-details-marker { display: none; }
.blog-toc summary::after { content: ''; flex: none; margin-inline: auto .35rem; width: .35rem; height: .35rem;
  border-inline-end: 1px solid currentColor; border-block-end: 1px solid currentColor;
  transform: rotate(45deg); transition: transform .15s; }
.blog-toc details:not([open]) summary::after { transform: rotate(-45deg); }
.blog-toc ol { list-style: none; margin: .55rem .25rem .35rem; padding: 0; border-inline-start: 1px solid var(--rule); }
.blog-toc li { margin: 0; padding: 0; }
.blog-toc a { position: relative; box-sizing: border-box; display: block; padding: .55rem .5rem .55rem 1rem;
  color: var(--muted); font-size: .85rem; line-height: 1.65; white-space: normal; overflow-wrap: anywhere;
  text-decoration: none; transition: color .15s, background .15s; }
.blog-toc a::before { content: ''; position: absolute; inset: .55rem auto .55rem -1px; inline-size: 2px; background: transparent; }
.blog-page .blog-toc a:hover { color: var(--text); background: color-mix(in srgb, var(--tint) 45%, transparent); text-decoration: none; }
.blog-toc a[aria-current="location"] { color: var(--cover); font-weight: 650; }
.blog-toc a[aria-current="location"]::before { background: var(--cover); }
.blog-toc .toc-l1 a { color: var(--text); font-weight: 650; }
.blog-toc .toc-l1 a[aria-current="location"] { color: var(--cover); }
.blog-toc .toc-l2 a { padding-inline-start: 1.85rem; }
.blog-toc .toc-l3 a { padding-inline-start: 2.7rem; }
.blog-toc .toc-l4 a { padding-inline-start: 3.55rem; }
.blog-article-body .protyle-wysiwyg img[aria-haspopup="dialog"], [data-lightbox-scope] .protyle-wysiwyg img[aria-haspopup="dialog"] { cursor: zoom-in; }
.blog-article-body img[aria-haspopup="dialog"]:focus-visible, [data-lightbox-scope] img[aria-haspopup="dialog"]:focus-visible,
:is(.blog-article-body, .reader-share-page) .blog-copy:focus-visible, .blog-lightbox button:focus-visible { outline: 3px solid var(--text); outline-offset: 2px; }
body.blog-lightbox-open { overflow: hidden; }
/* 深墨背景沿用纸色；舞台和控件分行，缩放或拖图时仍能随时关闭。 */
.blog-lightbox { --viewer: color-mix(in srgb, var(--paper, #f2f2ef) 12%, #101313);
  --viewer-panel: color-mix(in srgb, var(--paper, #f2f2ef) 10%, #1c1f1f); --viewer-rule: #ffffff38;
  position: fixed; inset: 0; z-index: 1000; box-sizing: border-box; display: grid;
  grid-template: minmax(0, 1fr) auto auto / minmax(0, 1fr); place-items: center; overflow: hidden;
  padding: clamp(.75rem, 2vw, 1.5rem); padding-block-end: max(.75rem, env(safe-area-inset-bottom)); background: var(--viewer); }
.blog-lightbox-stage { position: relative; display: grid; place-items: center; min-inline-size: 0; min-block-size: 0;
  inline-size: 100%; block-size: 100%; overflow: hidden; touch-action: none; user-select: none; container-type: size; }
.blog-lightbox-stage > img { display: block; box-sizing: border-box; max-inline-size: 100cqw; max-block-size: 100cqh;
  inline-size: auto; block-size: auto; object-fit: contain; padding: clamp(.25rem, .6vw, .5rem); cursor: zoom-in;
  border: 1px solid color-mix(in srgb, var(--paper, #f2f2ef) 70%, #fff); background: var(--paper, #f2f2ef);
  box-shadow: 3px 3px 0 #0008; transform-origin: center; }
.blog-lightbox-stage > img.is-zoomed { cursor: grab; }
.blog-lightbox-stage:active > img.is-zoomed { cursor: grabbing; }
.blog-lightbox-thumbnails { display: flex; justify-content: safe center; gap: .4rem; box-sizing: border-box;
  max-inline-size: min(100%, 42rem); overflow-x: auto; padding: .65rem .25rem .2rem; scrollbar-width: thin; }
.blog-lightbox-thumbnails:empty { display: none; }
.blog-lightbox-thumbnails button { flex: none; inline-size: 3.5rem; block-size: 2.75rem; padding: 2px; opacity: .62; }
.blog-lightbox-thumbnails button[aria-current="true"] { opacity: 1; outline: 2px solid #f2f2ef; outline-offset: 1px; }
.blog-lightbox-thumbnails img { display: block; inline-size: 100%; block-size: 100%; object-fit: cover; }
.blog-lightbox-controls { box-sizing: border-box; display: flex; align-items: center; gap: .25rem;
  max-inline-size: calc(100% - .5rem); padding: .25rem; border: 1px solid var(--viewer-rule);
  background: var(--viewer-panel); color: #f2f2ef; box-shadow: 2px 2px 0 #0008; }
.blog-lightbox button { display: inline-flex; flex: none; align-items: center; justify-content: center;
  box-sizing: border-box; min-inline-size: 44px; min-block-size: 44px; padding: .5rem;
  border: 1px solid transparent; border-radius: 0; background: transparent; color: inherit; font: inherit;
  box-shadow: none; cursor: pointer; transition: background .15s, border-color .15s; }
.blog-lightbox button:not(:disabled):hover, .blog-lightbox button[aria-pressed="true"] { background: #ffffff12; border-color: var(--viewer-rule); }
.blog-lightbox button:not(:disabled):active { background: #ffffff24; }
.blog-lightbox button:disabled { opacity: .3; cursor: default; }
.blog-lightbox button:focus-visible { outline: 2px solid #f2f2ef; outline-offset: -3px; }
.blog-lightbox-controls button:last-child { margin-inline-start: .25rem; border-inline-start-color: var(--viewer-rule); }
.blog-lightbox-count { min-inline-size: 5ch; padding-inline: .5rem; color: #d3d4d0; text-align: center;
  white-space: nowrap; font: .78rem/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; font-variant-numeric: tabular-nums; }
/* 开关与切图只给方向感明确的短反馈；减少动效时不定义动画，直接呈现。 */
@media (prefers-reduced-motion: no-preference) {
  .blog-lightbox { animation: lightbox-in .14s ease-out both; }
  .blog-lightbox.is-closing { animation: lightbox-out .12s ease-in both; }
  .blog-lightbox-stage > img.is-sliding-next { animation: lightbox-next .16s ease-out both; }
  .blog-lightbox-stage > img.is-sliding-prev { animation: lightbox-prev .16s ease-out both; }
}
@keyframes lightbox-in { from { opacity: 0; } }
@keyframes lightbox-out { to { opacity: 0; } }
@keyframes lightbox-next { from { opacity: .35; translate: 1.25rem 0; } }
@keyframes lightbox-prev { from { opacity: .35; translate: -1.25rem 0; } }
.blog-lightbox button svg, :is(.blog-article-body, .reader-share-page) .blog-copy svg { inline-size: 16px; block-size: 16px; flex: none;
  fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
/* 工具栏占独立一行，语言标签与复制按钮共享底线；反馈预留宽度，状态变化不挤动代码。 */
:is(.blog-article-body, .reader-share-page) .code-block.has-blog-copy { position: relative; padding-block-start: 2.75rem;
  border: 1px solid var(--rule); border-radius: 0; outline: 0; box-shadow: 2px 2px 0 var(--book-line); }
:is(.blog-article-body, .reader-share-page) .code-block.has-blog-copy::before { content: ''; position: absolute; inset: 0 0 auto; block-size: 2.75rem;
  box-sizing: border-box; border-block-end: 1px solid var(--rule); background: color-mix(in srgb, var(--tint) 45%, transparent); pointer-events: none; }
:is(.blog-article-body, .reader-share-page) .code-block.has-blog-copy > .protyle-action { position: absolute; inset: 0 0 auto; box-sizing: border-box;
  display: flex; align-items: center; min-inline-size: 0; block-size: 2.75rem; padding: 0 7.5rem 0 .85rem;
  color: var(--muted); font-size: .75rem; pointer-events: none; }
:is(.blog-article-body, .reader-share-page) .code-block.has-blog-copy > .protyle-action::before,
:is(.blog-article-body, .reader-share-page) .code-block.has-blog-copy > .protyle-action::after { content: none; }
:is(.blog-article-body, .reader-share-page) .code-block.has-blog-copy > .protyle-action .protyle-action__language { min-inline-size: 0; margin: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: inherit; opacity: 1; }
:is(.blog-article-body, .reader-share-page) .blog-copy { position: absolute; inset: .3rem .4rem auto auto; z-index: 1; box-sizing: border-box;
  display: inline-flex; align-items: center; justify-content: center; inline-size: 8em; min-block-size: 2.15rem;
  gap: .4rem; padding: .35rem .55rem; border: 1px solid transparent; border-radius: 0; box-shadow: none;
  background: transparent; color: var(--muted); font: 400 .75rem/1.2 var(--b3-font-family, system-ui, sans-serif);
  white-space: nowrap; cursor: pointer; transition: color .15s, background .15s, border-color .15s; }
:is(.blog-article-body, .reader-share-page) .has-blog-copy:hover .blog-copy, :is(.blog-article-body, .reader-share-page) .blog-copy:focus-visible {
  color: var(--text); border-color: var(--rule); background: var(--paper); }
:is(.blog-article-body, .reader-share-page) .blog-copy:hover { border-color: var(--text); box-shadow: 2px 2px 0 var(--book-line); }
:is(.blog-article-body, .reader-share-page) .blog-copy:active { transform: translate(1px, 1px); box-shadow: none; }
:is(.blog-article-body, .reader-share-page) .blog-copy[data-state="success"] { color: var(--text); border-color: var(--cover); background: var(--paper); }
:is(.blog-article-body, .reader-share-page) .blog-copy[data-state="error"] { color: var(--cover); border-color: currentColor; background: var(--paper); }
.blog-copy-buffer { position: fixed; inset: 0 auto auto 0; opacity: 0; pointer-events: none; }
/* 目录跳转后给标题留出呼吸空间。 */
.protyle-wysiwyg :is(h1, h2, h3, h4) { scroll-margin-block-start: 1.2rem; }
@media (min-width: 66rem) {
  /* 正文列加目录副列后总宽超过原来的 47rem，版心要随之放宽。 */
  .blog-article-page { --measure: 65rem; }
  .blog-article-page .blog-main { display: grid; grid-template-columns: minmax(0, 47rem) 14.5rem;
    grid-template-areas: "cover cover" "body toc"; justify-content: center; column-gap: 3.5rem; align-items: start; }
  /* 没有目录时右栏是空的，收成单列，否则版心会偏左留一大块空白。 */
  .blog-article-page .blog-main:not(:has(> .blog-toc)) { grid-template-columns: minmax(0, 47rem);
    grid-template-areas: "cover" "body"; }
  .blog-article-page .blog-main > .blog-cover { grid-area: cover; }
  .blog-article-page .blog-main > .blog-article-body { grid-area: body; min-inline-size: 0; }
  /* 上下篇、关系图、引用和相关文章都跟着正文列排；不指定列时它们会被 grid 自动摆进右栏。 */
  .blog-article-page .blog-main > .blog-after { grid-column: 1; }
  .blog-article-page .blog-main > .blog-toc { grid-area: toc; position: sticky; inset-block-start: 1.5rem;
    margin: 0; padding: 0 .35rem; border: 0; max-block-size: calc(100svh - 3rem); overflow: auto;
    scrollbar-width: thin; scrollbar-color: var(--rule) transparent; }
  .blog-toc details > summary { padding-inline: 1rem .25rem; font-size: .9rem; }
  .blog-toc ol { margin: .6rem 0 .35rem; }
  .blog-toc a { padding-block: .4rem; }
}
@media (max-width: 65.999rem) {
  .blog-toc a { min-block-size: 44px; }
  /* 滚到文末时，固定目录按钮不能盖住最后一个页脚链接。 */
  .blog-article-page:has(.toc-jump) .blog-foot { padding-block-end: calc(5rem + env(safe-area-inset-bottom)); flex-wrap: wrap; }
  /* 手机滚到中段后目录已离开视口，用固定入口把它找回；无标题时按钮不会渲染。 */
  .blog-toc .toc-jump:not([hidden]) { display: inline-flex; position: fixed; inset: auto 1rem 1rem auto; z-index: 30;
    align-items: center; justify-content: center; min-block-size: 2.75rem; padding: .55rem .9rem; border: 1px solid var(--book-line);
    background: var(--text); color: var(--paper); box-shadow: 2px 2px var(--book-line);
    font: 650 .85rem/1 var(--b3-font-family, system-ui, sans-serif); }
  .blog-toc .toc-jump:active { transform: translate(1px, 1px); box-shadow: none; }
  .blog-toc .toc-jump:focus-visible { outline: 2px solid var(--cover); outline-offset: 3px; }
}
@media (prefers-reduced-motion: reduce) {
  .blog-toc summary::after, .blog-toc a, .blog-lightbox button, :is(.blog-article-body, .reader-share-page) .blog-copy { transition: none; }
}
.topic-shelf { margin-block-end: 2rem; }
.topic-shelf ul { list-style: none; padding: 0; margin: 0; }
.topic-shelf li { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 0 1rem; border-bottom: 1px solid var(--rule); }
.topic-shelf li a, .topic-contents a { display: block; padding: .8rem 0; line-height: 1.6; overflow-wrap: anywhere; }
.topic-shelf strong { font-size: 1.2rem; }
.topic-shelf small, .topic-contents small { color: var(--muted); margin-inline-start: .6rem; }
.topic-shelf .topic-start, .topic-contents a { color: var(--cover); }
.topic-contents { padding-inline-start: 1.7rem; }
.topic-contents li { border-bottom: 1px solid var(--rule); }
.topic-contents a { font-weight: 650; text-decoration: none; }
.share-recommend { margin-block-start: 1.5rem; padding-inline-start: 1rem; border-inline-start: 3px solid var(--cover); }
.share-recommend a { display: block; padding-block: .45rem; font-weight: 650; text-decoration: none; color: var(--text); overflow-wrap: anywhere; }
.share-recommend small { display: block; color: var(--muted); font-weight: 400; margin-block-end: .3rem; }
.share-recommend a:is(:hover,:focus-visible) { text-decoration: underline; }
.blog-home-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(14rem, .46fr); gap: clamp(2rem, 5vw, 4rem); }
.blog-section { min-inline-size: 0; overflow-wrap: anywhere; }
.blog-explore { margin-block-start: 1.6rem; }
.blog-explore > summary { font-weight: 650; line-height: 2.75rem; cursor: pointer; }
.blog-explore > .blog-section { margin-block-start: 1.25rem; }
.blog-section > h2 { font-size: 1.18rem; margin: 0 0 .65rem; padding-block-end: .65rem; border-block-end: 2px solid var(--text); }
.blog-shelf .blog-section + .blog-section, .blog-reading-nav { margin-block-start: 1.75rem; }
.blog-page :is(.blog-roots, .blog-recent, .blog-tags, .blog-years, .blog-tree, .blog-backlinks, .blog-related) { list-style: none; margin: 0; padding: 0; }
/* 反链与相关文章沿用索引卡的列表语言，条目之间只用细线分隔。 */
.blog-backlinks ul, .blog-related ul { list-style: none; margin: 0; padding: 0; }
.blog-backlinks li, .blog-related li { padding-block: .55rem; border-block-end: 1px solid var(--rule); }
.blog-backlinks li:last-child, .blog-related li:last-child { border-block-end: 0; }
.blog-backlinks a, .blog-related a { font-weight: 650; text-decoration: underline; text-underline-offset: .18em; }
/* 块引用预览：位置由脚本写入，宽度不超过视口；只有可预览的引用才加下划线。 */
.ref-previewable { text-decoration: underline dotted; text-underline-offset: .18em; cursor: help; }
.ref-preview { position: fixed; z-index: 40; box-sizing: border-box; max-inline-size: min(22rem, calc(100vw - 1rem)); padding: .7rem .8rem;
  border: 1px solid var(--book-line); background: var(--paper); color: var(--text);
  box-shadow: var(--neo-main-shadow, 0 0 0 1px var(--book-line) inset, 3px 3px var(--book-line)); font-size: .84rem; line-height: 1.6; }
.ref-preview a { display: block; margin-block-end: .2rem; font-weight: 700; }
.ref-preview p { margin: 0; color: var(--muted); }
.blog-roots a, .blog-neighbors a { display: block; padding: .8rem .95rem; background: var(--tint); box-shadow: var(--neo-main-shadow, 0 0 0 1px var(--book-line) inset, 2px 2px var(--book-line)); font-weight: 650; }
.blog-roots li + li { margin-block-start: .55rem; }
.blog-recent > li { padding-block: 1rem; border-block-end: 1px solid var(--rule); overflow-wrap: anywhere; }
.blog-recent :is(h2, h3) { margin: 0; font-size: clamp(1.2rem, 2vw, 1.45rem); line-height: 1.45; }
.blog-recent p { margin: .45rem 0 0; line-height: 1.7; }
.blog-meta { display: flex; gap: .2rem .85rem; flex-wrap: wrap; align-items: center; margin-block-start: .4rem; font-size: .84rem; color: var(--muted); }
.blog-meta time { font-variant-numeric: tabular-nums; }
.blog-meta a { color: var(--text); padding-block: .2rem; }
/* 标签像打孔索引卡；年份则共享一条时间线，不把两种索引画成同一套按钮。 */
.blog-tags { display: grid; gap: .85rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); }
.blog-tags a { box-sizing: border-box; height: 100%; display: grid; grid-template-columns: auto minmax(0, 1fr); align-content: center; gap: .35rem .75rem; position: relative;
  padding: 1.4rem 1.25rem; border: 1px solid var(--book-line); box-shadow: 2px 2px var(--book-line); background: var(--paper); overflow-wrap: anywhere; }
.blog-tags a::after { content: ''; position: absolute; inset: .55rem .55rem auto auto; width: .28rem; height: .28rem; border-radius: 50%; border: 1px solid var(--rule); background: var(--tint); }
.blog-tags strong { font-size: 1.2rem; } .tag-mark { color: var(--cover); font: bold 1.65rem/1 Georgia, serif; }
.blog-tags small { grid-column: 2; color: var(--muted); }
.blog-years li { position: relative; padding-inline-start: 2rem; }
.blog-years li::before { content: ''; position: absolute; inset: 0 auto 0 .5rem; width: 2px; background: var(--rule); }
.blog-years li:first-child::before { top: 50%; } .blog-years li:last-child::before { bottom: 50%; }
.blog-years li::after { content: ''; position: absolute; left: .25rem; top: calc(50% - .25rem); width: .6rem; height: .6rem; background: var(--cover); }
.blog-years a { display: flex; justify-content: space-between; align-items: center; gap: 1rem; padding: .85rem .5rem .85rem 0; border-block-end: 1px solid var(--rule); }
.blog-years strong { font: 700 2.35rem/1.25 Georgia, serif; } .blog-years small, .blog-years span { font: 400 .88rem/1.4 system-ui, sans-serif; color: var(--muted); }
.blog-tree li > :is(span, a) { display: block; padding: .75rem .65rem; border-block-end: 1px solid var(--rule); overflow-wrap: anywhere; }
.blog-tree a { font-weight: 650; } .blog-tree li > span { color: var(--muted); }
.blog-tree .blog-tree { margin-inline-start: .8rem; padding-inline-start: .65rem; border-inline-start: 1px solid var(--rule); }
/* 深层笔记保留列表语义，但限制继续缩窄文字列。 */
.blog-tree .blog-tree .blog-tree .blog-tree .blog-tree { margin-inline-start: 0; padding-inline-start: 0; border: 0; }
.blog-neighbors { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .75rem; margin-block-start: .8rem; }
.blog-neighbors small { display: block; color: var(--muted); font-weight: 400; margin-block-end: .25rem; }
.blog-neighbors [rel="next"] { grid-column: 2; text-align: end; }
.blog-reading-nav .back-to-root { text-decoration: underline; text-underline-offset: .25em; }
.blog-empty { color: var(--muted); padding: 1.25rem 0 1.5rem; overflow-wrap: anywhere; line-height: 1.75; }
.blog-empty p { margin: 0; }
.blog-empty p + p { margin-block-start: .55rem; font-size: .9rem; }
.blog-empty a { color: var(--text); text-decoration: underline; text-underline-offset: .22em; }
/* 分享只共用纸墨外壳，不把博客列表样式或字体规则带进作者正文。 */
.reader-page .site-bar { box-sizing: border-box; inline-size: min(calc(100% - 2 * var(--gutter)), var(--measure)); max-inline-size: none;
  min-block-size: 4rem; padding: .5rem 0; background: var(--paper); border-block-end: 2px solid var(--text); }
.reader-page .site-name { min-inline-size: 0; color: var(--text); overflow-wrap: anywhere; font-size: .9rem; }
.reader-page .site-name::before { flex: none; border-radius: 0; background: var(--cover); }
.reader-page { --measure: 47rem; }
.reader-share-page { --measure: 65rem; }
.reader-page .article-wrap { box-sizing: border-box; inline-size: min(calc(100% - 2 * var(--gutter)), var(--measure)); max-inline-size: none;
  padding: clamp(1.5rem, 4vw, 3rem) 0 4rem; }
.reader-page .article-title { overflow-wrap: anywhere; font: 800 clamp(1.85rem, 3.6vw, 2.75rem)/1.3 var(--display); }
.reader-page .share-unlock { inline-size: min(calc(100% - 2 * var(--gutter)), 28rem); padding: clamp(1.3rem, 4vw, 2rem);
  border: 1px solid var(--book-line); border-block-start: .35rem solid var(--cover); border-radius: 0;
  box-shadow: 3px 3px var(--book-line); background: var(--paper); color: var(--text); }
.reader-page .share-unlock h1 { font: 800 clamp(1.4rem, 3vw, 1.8rem)/1.4 var(--display); margin-block-end: 1rem; overflow-wrap: anywhere; }
.reader-page .share-unlock form { gap: .65rem; }
.reader-page .share-unlock p { color: var(--muted); line-height: 1.7; overflow-wrap: anywhere; }
.reader-page .share-unlock [role="alert"] { color: var(--b3-theme-error, var(--cover)); font-weight: 650; }
.reader-page .share-unlock :is(input, button) { inline-size: 100%; min-block-size: 2.75rem; border-radius: 0; border-color: var(--book-line); }
.reader-page .share-unlock input { background: var(--tint); color: var(--text); }
/* 正文色反相保证亮暗主题都清晰，避免主题强调色较浅时按钮文字看不清。 */
.reader-page .share-unlock button { background: var(--text); color: var(--paper); box-shadow: 2px 2px var(--book-line); font-weight: 650; }
.reader-page .share-unlock button:active { transform: translate(2px, 2px); box-shadow: none; }
.reader-page :is(.share-directory summary, .share-directory a, .share-unlock input, .share-unlock button):focus-visible {
  outline: 2px solid var(--cover); outline-offset: 3px; }
.reader-page .unavailable-panel { --unavailable-ink: var(--book-line); --unavailable-accent: var(--cover); }
.reader-page .unavailable-home { background: var(--text); color: var(--paper); }
.blog-foot { justify-content: space-between; border-block-start: 1px solid var(--rule); padding-block: 1rem 2rem; margin-block-start: clamp(2rem, 4vw, 3.3rem); font-size: .85rem; color: var(--muted); }
.blog-foot a { flex: none; text-decoration: underline; text-underline-offset: .22em; }
@media (max-width: 42rem) {
  .blog-home-grid { grid-template-columns: minmax(0, 1fr); gap: 1.75rem; }
  .cover-books { inline-size: 5.5rem; } .blog-cover { gap: .5rem; }
  .blog-tags { grid-template-columns: repeat(2, minmax(0, 1fr)); } .blog-tags a { padding: 1rem .75rem; gap: .25rem .4rem; }
  /* 导航独占第二行，长站名不再和四个入口争抢手机宽度。 */
  .blog-bar { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: .15rem .75rem; padding-block: .55rem .2rem; }
  .blog-bar nav { grid-row: 2; grid-column: 1 / -1; justify-content: space-between; gap: .15rem; flex-wrap: wrap; }
  .blog-bar nav a { padding-inline: .25rem; min-inline-size: 2.25rem; justify-content: center; }
  .blog-bar [aria-current] { text-underline-offset: .35em; }
  .blog-bar .theme-toggle { padding: .45rem .7rem; }
  .reader-page .share-directory { position: static; }
  /* 手机端把顶栏可点区域补到 44px，避免手指点不中。 */
  .site-bar :is(.site-name, .theme-toggle), .blog-bar :is(.blog-brand, .theme-toggle) { min-block-size: 2.75rem; }
}
/* 数据库快照专属阅读区：工具、滚动表格和列宽共享同一个版心。 */
.blog-page .av-view { inline-size: 100%; min-inline-size: 0; margin-block: 1rem 1.4rem; }
.blog-page .av-view .av-tools { box-sizing: border-box; display: grid; grid-template-columns: 15rem minmax(0, 1fr); align-items: center;
  gap: 1rem; inline-size: 100%; margin: 0 0 .55rem; padding: .55rem .65rem; border: 1px solid var(--book-line);
  background: var(--tint); color: var(--text); font-size: .84rem; }
.blog-page .av-view .av-search { box-sizing: border-box; display: flex; align-items: center; gap: .55rem; min-inline-size: 0;
  min-block-size: 2.4rem; padding-inline: .7rem; border: 1px solid var(--book-line); background: var(--leaf); }
.blog-page .av-view .av-search svg { flex: none; inline-size: 1rem; block-size: 1rem; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; }
.blog-page .av-view .av-filter { box-sizing: border-box; inline-size: 100%; min-inline-size: 0; padding: .35rem 0; border: 0; outline: 0;
  background: transparent; color: var(--text); font: inherit; }
.blog-page .av-view .av-filter::placeholder { color: var(--muted); opacity: 1; }
.blog-page .av-view .av-pager { display: flex; align-items: center; justify-content: flex-end; gap: .5rem; min-inline-size: 0; }
.blog-page .av-view .av-info { display: flex; align-items: center; gap: .65rem; margin-inline-end: auto; color: var(--muted); white-space: nowrap;
  font-variant-numeric: tabular-nums; }
.blog-page .av-view .av-info > :first-child { color: var(--text); font-weight: 650; }
.blog-page .av-view .av-position { color: var(--muted); }
.blog-page .av-view .av-tools button { box-sizing: border-box; display: grid; place-items: center; flex: none; inline-size: 2.4rem; min-block-size: 2.4rem;
  padding: .35rem; border: 1px solid var(--book-line); border-radius: 0; background: var(--leaf); color: var(--text); font: inherit;
  box-shadow: 2px 2px var(--book-line); cursor: pointer; transition: transform .12s, box-shadow .12s; }
.blog-page .av-view .av-tools button svg { inline-size: 1rem; block-size: 1rem; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.blog-page .av-view .av-tools button:disabled { color: var(--muted); opacity: .6; cursor: default; box-shadow: none; }
.blog-page .av-view .av-tools button:not(:disabled):hover { background: var(--paper); }
.blog-page .av-view .av-tools button:not(:disabled):active { transform: translate(2px, 2px); box-shadow: none; }
.blog-page .av-view .table-scroll { box-sizing: border-box; inline-size: 100%; }
.blog-page .av-view table.av-grid { min-inline-size: 100%; }
.blog-page .av-view table.av-grid tr { block-size: 2.75rem; }
.blog-page .av-view table.av-grid :is(th, td) { padding: .6rem .75rem; line-height: 1.45; }
.blog-page .av-view table.av-grid thead > tr > :is(th, td) { background: var(--tint); color: var(--text); font-weight: 700; }
.blog-page .av-view table.av-grid tbody > tr > :is(th, td) { border-block-end: 1px solid var(--rule); }
.blog-page .av-view table.av-grid :is(th, td).av-number { inline-size: 1%; white-space: nowrap; text-align: end; font-variant-numeric: tabular-nums; }
.blog-page .av-view .av-sortable { cursor: pointer; user-select: none; }
.blog-page .av-view .av-sortable[aria-sort="ascending"]::after { content: " ↑"; }
.blog-page .av-view .av-sortable[aria-sort="descending"]::after { content: " ↓"; }
.blog-page .av-view .av-search:focus-within, .blog-page .av-view .av-tools button:focus-visible,
.blog-page .av-view .av-sortable:focus-visible { outline: 2px solid var(--cover); outline-offset: 2px; }
@media (max-width: 42rem) {
  :is(.blog-article-body, .reader-share-page) .code-block.has-blog-copy { padding-block-start: 3.25rem; }
  :is(.blog-article-body, .reader-share-page) .code-block.has-blog-copy::before, :is(.blog-article-body, .reader-share-page) .code-block.has-blog-copy > .protyle-action { block-size: 3.25rem; }
  :is(.blog-article-body, .reader-share-page) .blog-copy { inset-block-start: .25rem; min-block-size: 44px; padding-inline: .7rem; }
  .blog-page .av-view .av-tools { grid-template-columns: minmax(0, 1fr); gap: .5rem; padding: .55rem; }
  .blog-page .av-view .av-search { min-block-size: 2.75rem; }
  .blog-page .av-view .av-filter { min-block-size: 2.65rem; }
  .blog-page .av-view .av-pager { gap: .5rem; }
  .blog-page .av-view .av-info { gap: .45rem; }
  .blog-page .av-view .av-tools button { inline-size: 2.75rem; min-block-size: 2.75rem; }
  .blog-page .av-view table.av-grid tr { block-size: 2.5rem; }
  .blog-page .av-view table.av-grid :is(th, td) { padding: .5rem .6rem; }
}
@media (max-width: 24rem) { .cover-books { display: none; } .blog-bar { flex-wrap: wrap; } }
/* 首屏只入场一次：首页轻微上移，分类页只淡入；放在列表外层，条目仍整块出现。 */
@media (prefers-reduced-motion: no-preference) {
  .blog-home-page .blog-main > * { animation: blog-enter .34s cubic-bezier(.2, .7, .3, 1) both; }
  .blog-home-page .blog-main > :nth-child(2) { animation-delay: .05s; }
  .blog-directory-page .blog-main > * { animation: blog-enter-light .22s ease-out both; }
}
@keyframes blog-enter { from { opacity: 0; transform: translateY(.5rem); } }
@keyframes blog-enter-light { from { opacity: 0; } }
`.trim();

// 只给带正文的阅读页追加覆盖，博客首页也可嵌入正文，但沿用自己的版式。
function readingStyles(hasBase: boolean): string {
  return `
html[data-theme-mode="dark"] .protyle-wysiwyg .li > .protyle-action--order,
html[data-theme-mode="dark"] .protyle-wysiwyg :is(.bq, blockquote) {
  color: var(--b3-theme-on-background, #ededed);
}
.article-wrap > .article-title[id] { scroll-margin-block-start: 4rem; }
@media (max-width: 42rem) {
  /* 编辑器基础样式预留了 24px 左边距。仅顶层段落借用这段空间，列表和引用保留原位置。 */
  .protyle > .protyle-wysiwyg { --reading-inset: ${hasBase ? '24px' : '0px'}; padding-inline-start: var(--reading-inset); }
  .protyle > .protyle-wysiwyg > :is(.p, p) { margin-inline-start: calc(0px - var(--reading-inset)); padding-inline-start: 0; }
}`;
}

// 目录高亮只看滚动位置：取越过视口顶部参考线的最后一个标题。
// 参考线贴近顶部（而非视口 30%），点击某节后该节保持高亮，不会立刻跳到下一节。
// 点击时更新一次地址栏锚点；滚动过程不写 hash，避免历史记录被刷满。
const tocScript = `(function(){
var nav=document.querySelector('[data-blog-toc]');if(!nav)return;
var details=nav.querySelector('details'),links=[].slice.call(nav.querySelectorAll('a'));
if(!links.length)return;
var share=document.body.classList.contains('reader-share-page');
var wide=matchMedia(share?'(min-width: 761px)':'(min-width: 66rem)'),calm=matchMedia('(prefers-reduced-motion: reduce)');
var jump=nav.querySelector('[data-toc-jump]');
function behavior(){return calm.matches?'auto':'smooth';}
function sync(){if(details)details.open=wide.matches;}
sync();if(wide.addEventListener)wide.addEventListener('change',sync);else wide.addListener(sync);
var heads=links.map(function(a){return document.getElementById(a.getAttribute('href').slice(1));});
var current='';
function mark(id){if(id===current)return;current=id;
  links.forEach(function(a){if(a.getAttribute('href')==='#'+id)a.setAttribute('aria-current','location');else a.removeAttribute('aria-current');});}
// 手机目录滚出视口后才显示固定入口；桌面和目录仍可见时不占位置。
function follow(){if(jump)jump.hidden=wide.matches||nav.getBoundingClientRect().bottom>0;}
var ticking=false;
function update(){
  ticking=false;
  var bar=share&&document.querySelector('.site-bar');
  var line=window.scrollY+(bar?bar.getBoundingClientRect().bottom+32:48),id='';
  for(var i=0;i<heads.length;i++){var h=heads[i];if(h&&h.getBoundingClientRect().top+window.scrollY<=line)id=h.id;}
  mark(id);follow();
}
addEventListener('scroll',function(){if(!ticking){ticking=true;requestAnimationFrame(update);}},{passive:true});
addEventListener('resize',follow);
if(jump)jump.addEventListener('click',function(){
  if(details)details.open=true;
  nav.scrollIntoView({behavior:behavior(),block:'start'});
  var summary=details&&details.querySelector('summary');
  if(summary)summary.focus({preventScroll:true});
});
links.forEach(function(a){a.addEventListener('click',function(event){
  var id=a.getAttribute('href').slice(1),target=document.getElementById(id);
  if(!target)return;
  event.preventDefault();
  // 手机选完章节就收起目录，避免挡住正文；桌面保持展开。
  if(!wide.matches&&details)details.open=false;
  target.scrollIntoView({behavior:behavior(),block:'start'});
  history.replaceState(history.state,'','#'+id);mark(id);follow();
});});
update();
})();`;

const articleToolsScript = `(function(){
  const article = document.querySelector('.blog-article-body > article.protyle, .reader-share-page main article.protyle');
  if (!article) return;
  function button(label, path) {
    const el = document.createElement('button');
    el.type = 'button'; el.title = label;
    el.innerHTML = '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="' + path + '"/></svg>';
    return el;
  }
  async function copy(text, trigger) {
    // Clipboard API 可能被浏览器策略拒绝；失败后仍要试旧接口，不能直接报错。
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); return; } catch {}
    }
    const buffer = document.createElement('textarea'); buffer.value = text; buffer.readOnly = true;
    buffer.className = 'blog-copy-buffer'; document.body.append(buffer);
    try { buffer.select(); if (!document.execCommand('copy')) throw new Error('copy'); }
    finally { buffer.remove(); trigger.focus({preventScroll: true}); }
  }
  // mermaid 图表不是源码，不提供复制入口。
  article.querySelectorAll('.protyle-wysiwyg .code-block:not([data-subtype])').forEach(block => {
    let source = block.querySelector('.hljs > div:last-child') || block.querySelector('code, pre, .hljs');
    if (!source) {
      // 非标准导出也能复制，只取代码，不带语言标签和新增按钮的文案。
      source = block.cloneNode(true); source.querySelectorAll('.protyle-action').forEach(el => el.remove());
    }
    const el = button('复制代码', 'M6 6h7v8H6z M10 4V2H3v9h1');
    el.className = 'blog-copy'; const label = document.createElement('span');
    label.setAttribute('aria-live', 'polite'); label.textContent = '复制'; el.append(label);
    block.classList.add('has-blog-copy'); block.append(el);
    let timer;
    el.addEventListener('click', async () => {
      try { await copy(source.textContent, el); label.textContent = '已复制'; el.dataset.state = 'success'; }
      catch { label.textContent = '复制失败'; el.dataset.state = 'error'; }
      clearTimeout(timer); timer = setTimeout(() => { label.textContent = '复制'; delete el.dataset.state; }, 1800);
    });
  });
})();`;

function themeLinks(manifest: StaticManifest, theme: string, darkTheme: string): string {
  const link = (url: string, mode: string, media?: string) =>
    `<link rel="stylesheet" href="/static/${url}"${media ? ` media="${media}"` : ''} data-theme-link="${mode}">`;
  const light = manifest.themes[theme];
  const dark = manifest.themes[darkTheme];

  // Neo 这类单文件主题自己用 data-theme-mode 切变量，只加载一份。
  if (light && light.modes.includes('light') && light.modes.includes('dark')) return link(light.url, 'both');
  if (!light || !dark) {
    const single = light ?? dark;
    return single ? link(single.url, 'both') : '';
  }
  if (theme === darkTheme) return link(light.url, 'both');
  // 思源默认主题亮暗是两套文件，用媒体查询切换，脚本手动切换时改 media。
  return [
    link(light.url, 'light', '(prefers-color-scheme: light)'),
    link(dark.url, 'dark', '(prefers-color-scheme: dark)'),
  ].join('\n');
}

/** highlight.js 主题 CSS 与它同目录下的 styles/ 并列，由脚本地址推导。 */
function highlightLinks(scriptUrl: string, theme: string, darkTheme: string): string {
  const dir = scriptUrl.slice(0, scriptUrl.lastIndexOf('/'));
  const link = (name: string, mode: string, media?: string) =>
    `<link rel="stylesheet" href="/static/${dir}/styles/${name}.min.css"${media ? ` media="${media}"` : ''} data-theme-link="${mode}">`;
  if (theme === darkTheme) return link(theme, 'both');
  return [link(theme, 'light', '(prefers-color-scheme: light)'),
    link(darkTheme, 'dark', '(prefers-color-scheme: dark)')].join('\n');
}

function mergeArticleTitle(html: string, title: string) {
  const $ = load(html, {}, false);
  // 只比较文档顺序中的首个一级标题；空白、大小写和后续同名章节都按原文保留。
  const first = $('h1, div.h1, div[data-type="NodeHeading"][data-subtype="h1"]').first();
  if (!first.length || first.text() !== title) return { html, id: undefined };
  const id = first.attr('id');
  first.remove();
  return { html: $.html(), id };
}

function articleBody(html: string): string {  // 思源导出的片段可能已自带 protyle-wysiwyg，避免重复包裹。
  const inner = /class="[^"]*\bprotyle-wysiwyg\b/.test(html) ? html : `<div class="protyle-wysiwyg" id="article">${html}</div>`;
  return `<article class="protyle">${inner}</article>`;
}

// 插画沿用当前主题的纸色和墨色；不请求外部图片，也不把装饰内容读给屏幕阅读器。
const notebooks = `<svg class="cover-books" aria-hidden="true" viewBox="0 0 260 144" fill="none" stroke-linejoin="round" stroke-width="2">
  <g stroke="var(--book-line)"><path fill="var(--book-line)" d="m20 100 99-38 119 21-98 48z"/>
  <path fill="var(--leaf)" d="m22 89 99-37 114 22v10l-98 45L22 101z"/><path fill="var(--tint)" d="m22 89 98-40 115 25-98 44z"/>
  <path fill="var(--leaf)" d="m37 70 82-40 112 19v12l-90 48L37 83z"/><path fill="var(--tint)" d="m37 70 85-42 110 21-91 46z"/>
  <path fill="var(--leaf)" d="m31 54 88-41 106 21v12l-86 47L31 67z"/><path fill="var(--cover)" d="m31 54 87-43 107 23-87 47z"/>
  <path d="m41 57 86-44"/><path stroke="var(--paper)" d="m123 28 47 10m-57-5 31 7"/>
  <path fill="var(--cover)" d="m167 68 9-5v17l-5-1-4 5z"/></g></svg>`;

function blogHeader(blog: NonNullable<ArticlePageOptions['blog']>, titleHeading: string) {
  const parent = blog.parent;
  const location = parent ? `<a href="${escapeHtml(parent.url)}">${escapeHtml(parent.label)}</a>`
    : { home: '博客', topics: '博客专题', directory: '博客目录', tags: '标签索引', archive: '归档索引', article: '正文', search: '搜索', graph: '关系图' }[blog.section];
  return `<header class="blog-cover"><div class="cover-text"><div class="cover-tab">${location}</div>
    ${titleHeading}${blog.note ? `<p class="cover-note">${escapeHtml(blog.note)}</p>` : ''}</div>
    ${blog.section === 'home' ? notebooks : ''}</header>`;
}

function tocSection(headings: ArticleHeading[], label = '目录'): string {
  // 只有一节的正文不需要目录；层级用相对缩进，兼容从 h1 或 h2 开始的文章。
  if (headings.length < 2) return '';
  const base = Math.min(...headings.map((heading) => heading.level));
  const items = headings.map((heading) => `<li class="toc-l${Math.min(heading.level - base + 1, 4)}">`
    + `<a href="#${escapeHtml(heading.id)}">${escapeHtml(heading.text)}</a></li>`).join('');
  return `<nav class="blog-toc" aria-labelledby="toc-title" data-blog-toc>
  <details>
    <summary id="toc-title">${escapeHtml(label)}</summary>
    <ol>${items}</ol>
  </details>
  <button type="button" class="toc-jump" data-toc-jump hidden>目录</button>
</nav>`;
}

/**
 * 分享卡与 BlogPosting 结构化数据。标题取原始文本，由 JSON 序列化统一转义；
 * HTML 属性值再单独转义，避免同一份数据出现两种转义口径。
 */
function socialMeta(options: ArticlePageOptions, meta: ArticleMeta): string[] {
  const iso = (value: number | null | undefined) =>
    typeof value === 'number' ? new Date(value).toISOString() : undefined;
  const published = iso(meta.publishedAt);
  const updated = iso(meta.updatedAt);
  const keywords = meta.keywords?.length ? meta.keywords.join(', ') : undefined;
  // 摘要可能带换行，属性值里的换行会让部分抓取器截断，统一压成单行空格。
  const description = meta.description?.replace(/\s+/g, ' ').trim();
  const tags = [
    description ? `<meta name="description" content="${escapeHtml(description)}">` : '',
    keywords ? `<meta name="keywords" content="${escapeHtml(keywords)}">` : '',
    meta.url ? `<link rel="canonical" href="${escapeHtml(meta.url)}">` : '',
    '<meta property="og:type" content="article">',
    `<meta property="og:title" content="${escapeHtml(options.title)}">`,
    description ? `<meta property="og:description" content="${escapeHtml(description)}">` : '',
    meta.url ? `<meta property="og:url" content="${escapeHtml(meta.url)}">` : '',
    meta.image ? `<meta property="og:image" content="${escapeHtml(meta.image)}">` : '',
    // Twitter/X 不读 og:*，缺这组标签时链接卡片只有纯文本。
    meta.image ? '<meta name="twitter:card" content="summary_large_image">'
      : '<meta name="twitter:card" content="summary">',
    `<meta name="twitter:title" content="${escapeHtml(options.title)}">`,
    description ? `<meta name="twitter:description" content="${escapeHtml(description)}">` : '',
    meta.image ? `<meta name="twitter:image" content="${escapeHtml(meta.image)}">` : '',
  ];
  // 只输出有值的字段，缺省时不留空字符串影响富结果解析。
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: options.title,
    ...(meta.description ? { description: meta.description } : {}),
    ...(meta.url ? { url: meta.url, mainEntityOfPage: meta.url } : {}),
    ...(meta.image ? { image: meta.image } : {}),
    ...(meta.author ? { author: { '@type': 'Person', name: meta.author } } : {}),
    ...(published ? { datePublished: published } : {}),
    ...(updated ? { dateModified: updated } : {}),
    ...(keywords ? { keywords } : {}),
  };
  // JSON 里的 < 必须转义，避免提前闭合 script。
  tags.push(`<script type="application/ld+json" nonce="${options.nonce}">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`);
  return tags.filter(Boolean);
}

// 核对页和读者页共用标题合并、目录与正文布局。这里只拼内容，不附加脚本、站点导航和外部资源。
function pageContent(options: Omit<ArticlePageOptions, 'manifest' | 'theme' | 'darkTheme' | 'nonce'>) {
  const title = escapeHtml(options.title);
  // 文章页把正文包进单列容器，宽屏下目录才能作为独立的 grid 副列（D53）。
  const blog = options.blog;
  const article = blog?.section === 'article';
  const merged = options.html !== null && (!blog || article) ? mergeArticleTitle(options.html, options.title) : undefined;
  // 目录与文内链接继续使用原 id，合并后唯一的跳转目标是页标题。
  const titleHeading = `${options.beforeTitle ?? ''}<h1 class="article-title"${merged?.id ? ` id="${escapeHtml(merged.id)}"` : ''}>${title}</h1>${options.readingInfo ?? ''}`;
  const sharePage = options.sharePage === true;
  // 分享页（单篇或多篇）都显示本文目录；博客文章沿用原标题。
  const toc = (article || sharePage) && options.headings
    ? tocSection(options.headings, article ? '目录' : '本文目录') : '';
  // 只在当前阅读正文挂载工具，预览与受限状态页不写阅读记录。
  const controls = (sharePage || article || blog?.section === 'home') && options.trackVisits !== false;
  const hasImages = Boolean(options.html && /<img\b/i.test(options.html));
  const unavailable = options.html === null && options.listing === undefined && !options.shareUnlock;
  const trackVisits = (options.trackVisits ?? true) && !unavailable;
  const discussion = options.discussion && (article || sharePage) && trackVisits
    ? discussionPanel({ ...options.discussion, publicationId: escapeHtml(options.discussion.publicationId),
      ...(options.discussion.documentId ? { documentId: escapeHtml(options.discussion.documentId) } : {}) }) : '';
  const body = options.html === null ? '' : articleBody(merged?.html ?? options.html);
  const articleContent = options.html === null ? '' : hasImages
    ? article ? `<div class="blog-article-body" data-lightbox-scope>${body}</div>` : `<div data-lightbox-scope>${body}</div>`
    : article ? `<div class="blog-article-body">${body}</div>` : body;
  const main = unavailable
    ? `<main class="unavailable" aria-labelledby="unavailable-title">
  <section class="unavailable-panel">
    <h1 class="article-title" id="unavailable-title">${title}</h1>
    <p>${escapeHtml(options.unavailableText ?? '请向分享者获取有效链接。')}</p>
    <a class="unavailable-home" href="${options.homeHref ?? '/'}">${escapeHtml(options.homeLabel ?? '返回首页')}</a>
  </section>
</main>`
    : options.shareUnlock ? `<main class="share-unlock" aria-labelledby="share-unlock-title">
  <h1 id="share-unlock-title">${title}</h1>${options.shareUnlock}
</main>`
    : options.shareDirectory ? `<main class="article-wrap share-reading">
  <article>${titleHeading}${articleContent}
  ${options.afterArticle ?? ''}${discussion}</article>
  <div class="share-side">${toc}${options.shareDirectory}</div>
</main>`
    : sharePage && toc ? `<main class="article-wrap share-reading">
  <article>${titleHeading}${articleContent}
  ${options.afterArticle ?? ''}${discussion}</article>
  <div class="share-side">${toc}</div>
</main>`
    : `<main class="${blog ? 'blog-main' : 'article-wrap'}">
  ${blog ? blogHeader(blog, titleHeading) : titleHeading}
  ${toc}
  ${blog ? (article ? articleContent : body) : articleContent}
  ${options.listing ?? ''}
  ${options.afterArticle ?? ''}${discussion}
</main>`;
  return { main, title, blog, article, hasBody: !!merged, toc, sharePage, controls, hasImages, unavailable, trackVisits, discussion };
}

export function previewLayout(blog: boolean, collection: boolean) {
  // 新旧稿只传一份样式。资料集仅保留侧栏位置，不把其他成员的标题和分享凭据带进核对页。
  const layoutCss = siteStyles + readerStyles + readingStyles(false) + (blog ? '' : shareReaderStyles) + shareTableStyles;
  const render = (title: string, body: { html: string; headings: ArticleHeading[] }) =>
    pageContent({ title, html: body.html, headings: body.headings, trackVisits: false,
      ...(blog ? { blog: { section: 'article' } } : { sharePage: true,
        ...(collection ? { shareDirectory: '<nav class="share-directory"></nav>' } : {}) }) }).main;
  return { render, layoutCss };
}

/** 分享页与博客文章页共用的阅读外壳。 */
export function renderArticlePage(options: ArticlePageOptions): string {
  const { main, title, blog, article, hasBody, toc, sharePage, controls, hasImages, unavailable, trackVisits, discussion } = pageContent(options);
  const features = options.features ?? { math: false, code: false, mermaid: false };
  const vendor = options.manifest.vendor;
  const katex = features.math ? vendor.katex : undefined;
  const highlight = features.code ? vendor.highlight : undefined;
  const mermaid = features.mermaid ? vendor.mermaid : undefined;
  const copyTools = (article || sharePage) && options.html && options.html.includes('code-block');

  const head = [
    // 分享卡排在最前，爬虫按文档顺序取第一组标题和摘要。
    ...(options.meta ? socialMeta(options, options.meta) : []),
    options.manifest.base ? `<link rel="stylesheet" href="/static/${options.manifest.base}">` : '',
    themeLinks(options.manifest, options.theme, options.darkTheme),
    // 附加样式排在主题后，让 Neo 预设变量和硬阴影覆盖主题默认值。
    options.manifest.extraCss ? `<link rel="stylesheet" href="/static/${options.manifest.extraCss}">` : '',
    katex ? `<link rel="stylesheet" href="/static/${katex}">` : '',
    highlight ? highlightLinks(highlight, options.codeTheme ?? 'github', options.codeDarkTheme ?? 'base16/dracula') : '',
    // 让浏览器和阅读器能自动发现站点订阅源。
    '<link rel="alternate" type="application/rss+xml" title="RSS" href="/feed.xml">',
  ].filter(Boolean).join('\n');

  // 渲染脚本放在正文之后、主题切换之前，初始化时能读到已挂载的块。
  // 代码与图表库可能超过 1 MB，靠近视口才异步加载，不阻塞正文与阅读工具。
  const enhance = (src: string, selector: string, script: string) =>
    `<script nonce="${options.nonce}" data-src="/static/${escapeHtml(src)}">(function(){
      const src = document.currentScript.dataset.src;
      const nodes = document.querySelectorAll('${selector}');
      if (!nodes.length) return;
      function load() {
        const library = document.createElement('script');
        library.src = src; library.fetchPriority = 'low';
        library.onload = function(){ ${script} };
        document.head.append(library);
      }
      if (!window.IntersectionObserver) return load();
      const watcher = new IntersectionObserver(entries=>{
        if (entries.some(e=>e.isIntersecting)) { watcher.disconnect(); load(); }
      },{rootMargin:'400px'});
      nodes.forEach(n=>watcher.observe(n));
    })();</script>`;
  const scripts = [
    // 保留深链片段，解锁跳转后仍回到原章节。
    options.shareUnlock ? `<script nonce="${options.nonce}">if(location.hash){const f=document.querySelector('.share-unlock form');if(f)f.action+=location.hash}</script>` : '',
    hasImages ? `<script nonce="${options.nonce}">${articleLightboxScript}</script>` : '',
    copyTools ? `<script nonce="${options.nonce}">${articleToolsScript}</script>` : '',
    // 只有正文里真的带数据库导出表格时才输出这段脚本，普通文章不多付体积。
    options.html?.includes('data-type="NodeTable"') ? `<script nonce="${options.nonce}">${avTableScript}</script>` : '',
    controls ? `<script nonce="${options.nonce}">${readingScript(sharePage)}</script>` : '',
    // 宽表须在数据库视图移入滚动容器后挂载。
    (sharePage || article) && options.html?.includes('<table') ? `<script nonce="${options.nonce}">${shareTableScript}</script>` : '',
    toc ? `<script nonce="${options.nonce}">${tocScript}</script>` : '',
    highlight ? enhance(highlight, '.protyle-action__language', highlightScript) : '',
    mermaid ? enhance(mermaid, '[data-subtype="mermaid"]', mermaidScript) : '',
    discussion ? `<script nonce="${options.nonce}">${discussionScript}</script>` : '',
    trackVisits ? `<script nonce="${options.nonce}">${visitsScript}</script>` : '',
  ].filter(Boolean).join('\n');

  const toggle = `<button class="theme-toggle" data-theme-toggle type="button" aria-pressed="false">暗色</button>${controls ? readingControls : ''}`;
  const name = escapeHtml(options.siteName || (blog?.section === 'home' ? options.title : '返回首页'));
  const bar = blog ? `<header class="blog-bar"><a class="blog-brand" href="/">${name}</a>
    <nav aria-label="站点导航">${([['home', '/', '首页'], ...(options.hasTopics ? [['topics', '/topics', '专题']] : []), ['tags', '/tags', '标签'], ['archive', '/archive', '归档'], ['graph', '/graph', '关系图'], ['search', '/search', '搜索']] as const)
      .map(([section, url, label]) => `<a href="${url}"${blog.section === section ? ` aria-current="${blog.parent ? 'location' : 'page'}"` : ''}>${label}</a>`).join('')}</nav>${toggle}</header>`
    : `<header class="site-bar"><a class="site-name" href="${options.homeHref ?? '/'}">${options.showSiteName ? name : escapeHtml(options.homeLabel ?? '返回首页')}</a>${toggle}</header>`;


  // 附加样式是 Neo 预置 class 的选择器入口，必须在首屏 HTML 上就存在，避免闪一下默认主题。
  const extraClass = options.manifest.extraCss ? ' class="neo-palette-retroconsole neo-mode-light"' : '';
  const textureLayer = options.manifest.extraCss ? '<div id="neo-texture-layer" aria-hidden="true"></div>\n' : '';

  return `<!doctype html>
<html lang="zh-CN" data-theme-mode="light"${extraClass}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="icon" href="/favicon.ico?v=1" sizes="16x16 32x32">
${head}
<style nonce="${options.nonce}">${siteStyles}${controls ? readerStyles : ''}${hasBody ? readingStyles(Boolean(options.manifest.base)) : ''}${sharePage ? shareReaderStyles : ''}${sharePage || article ? shareTableStyles : ''}${discussion ? discussionStyles : ''}${options.extraStyle ?? ''}</style>
<script nonce="${options.nonce}">${themeScript}</script>
<noscript><style nonce="${options.nonce}">[data-theme-toggle], [data-settings] { display: none !important; }</style></noscript>
</head>
<body class="${unavailable ? 'reader-page unavailable-page' : blog ? `blog-page blog-${blog.section}-page` : `reader-page${sharePage ? ' reader-share-page' : ''}`}">
${textureLayer}${bar}
${main}
${controls ? settingsPanel : ''}
${blog ? `<footer class="blog-foot"><span>${name}</span><a href="/feed.xml" rel="alternate" type="application/rss+xml">订阅 RSS</a><a href="${blog.section === 'home' ? '/auth/github' : '/'}">${blog.section === 'home' ? '作者登录' : '返回首页'}</a></footer>` : ''}
${scripts}
<script nonce="${options.nonce}">${toggleScript}</script>
</body>
</html>`;
}
