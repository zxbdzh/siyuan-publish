// 分享阅读器沿用作者主题的纸、墨、强调色，只重绘页边控件，不改变正文块语义。
export const shareReaderStyles = `
.reader-share-page { --folio-accent: var(--cover); --folio-rule: color-mix(in srgb, var(--text) 16%, var(--paper));
  --folio-wash: color-mix(in srgb, var(--folio-accent) 6%, var(--paper)); --measure: 70rem; }
.reader-share-page .site-bar { min-block-size: 4.5rem; border-block-end: 1px solid var(--folio-rule); background: var(--paper); }
.reader-share-page .site-name { gap: .75rem; min-block-size: 2.75rem; font-weight: 600; }
.reader-share-page .site-name::before { inline-size: .7rem; block-size: 1rem; align-self: center;
  background: var(--folio-accent); clip-path: polygon(0 0,100% 0,100% 100%,50% 76%,0 100%); }
.reader-share-page .site-bar .theme-toggle { appearance: none; display: inline-flex; align-items: center; justify-content: center;
  gap: .55rem; min-block-size: 2.75rem; min-inline-size: 5.5rem; padding: .5rem .8rem; border: 1px solid var(--folio-rule);
  border-radius: 999px; box-shadow: none; background: transparent; color: var(--text); font: inherit; font-size: .8rem; }
.reader-share-page .site-bar .theme-toggle::before { margin: 0; inline-size: .85rem; block-size: .85rem;
  background: linear-gradient(90deg, currentColor 50%, transparent 50%); }
[data-theme-mode="dark"] .reader-share-page .theme-toggle::before { transform: rotate(180deg); }
.reader-share-page .site-bar .theme-toggle:hover { background: var(--folio-wash); border-color: var(--folio-accent); }
.reader-share-page .site-bar .theme-toggle:active { transform: scale(.97); }
.reader-share-page .article-wrap { padding-block: clamp(2rem, 5vw, 3.5rem) 5rem; }
.reader-share-page .share-reading { grid-template-columns: minmax(0, 1fr) 14rem; column-gap: clamp(2rem, 5vw, 5rem); }
.reader-share-page .article-wrap:not(.share-reading) { max-inline-size: 48rem; }
.reader-share-page .article-title { font: 750 clamp(1.8rem, 3.2vw, 2.65rem)/1.45 var(--display);
  margin: 0 0 1.8rem; letter-spacing: -.025em; text-wrap: pretty; }
/* 导出基础样式的顶部 padding 会与独立标题叠出大段空白；仅去掉最外层正文的这段留白。 */
.reader-share-page .protyle > .protyle-wysiwyg { padding-block-start: 0; }
.reader-share-page .share-reading > .share-side { top: 6rem; gap: 1.75rem; max-block-size: calc(100svh - 7rem);
  overflow: auto; scrollbar-width: thin; scrollbar-color: var(--folio-rule) transparent; padding-inline: .25rem; }
.reader-share-page .share-side :is(.blog-toc, .share-directory) { margin: 0; padding: 0; border: 0; border-radius: 0;
  background: transparent; box-shadow: none; color: var(--text); font-size: .8rem; }
.reader-share-page .share-side details { margin: 0; padding: 0; border: 0; background: none; box-shadow: none; }
.reader-share-page .share-side .blog-toc details > summary,
.reader-share-page .share-side .share-directory details > summary { box-sizing: border-box; display: flex; align-items: center; gap: .5rem;
  min-block-size: 44px; padding: .5rem .65rem; border: 0; border-radius: 0; background: none; box-shadow: none;
  font: 600 .8rem/1.5 var(--b3-font-family, 'Microsoft YaHei', sans-serif); letter-spacing: .04em;
  color: var(--muted); list-style: none; cursor: pointer; }
.reader-share-page .share-side summary::-webkit-details-marker { display: none; }
.reader-share-page .share-side summary::marker { content: ''; }
.reader-share-page .share-side summary::before { content: none; }
.reader-share-page .share-side summary::after { content: ''; inline-size: .35rem; block-size: .35rem; flex: none;
  border-inline-end: 1.5px solid currentColor; border-block-end: 1.5px solid currentColor;
  margin-inline: auto .15rem; transform: rotate(45deg); }
.reader-share-page .share-side details:not([open]) > summary::after { transform: rotate(-45deg); }
.reader-share-page .share-side summary span { padding: .05rem .4rem; background: var(--folio-wash); color: var(--folio-accent);
  border-radius: 4px; font-size: .7rem; font-variant-numeric: tabular-nums; }
.reader-share-page .share-side :is(.blog-toc, .share-directory) :is(ol, ul) { max-block-size: none; margin: .4rem 0 0 .65rem; padding: 0;
  border: 0; border-inline-start: 1px solid var(--folio-rule); list-style: none; overflow: visible; }
.reader-share-page .share-side li { margin: 0; padding: 0; }
.reader-share-page .share-side :is(.blog-toc, .share-directory) a { position: relative; display: block; box-sizing: border-box; min-block-size: 44px;
  padding: .7rem .65rem .7rem calc(.85rem + var(--share-depth, 0) * .5rem); border-radius: 0 5px 5px 0;
  color: var(--muted); font-size: .8rem; font-weight: 400; line-height: 1.6; text-decoration: none; overflow-wrap: anywhere; }
.reader-share-page .share-side :is(.blog-toc, .share-directory) a::before { content: ''; position: absolute; inset: .65rem auto .65rem -1px;
  inline-size: 2px; background: transparent; }
.reader-share-page .share-side a:hover { background: color-mix(in srgb, var(--tint) 55%, transparent); color: var(--text); }
.reader-share-page .share-side :is(.blog-toc, .share-directory) a[aria-current] { background: var(--folio-wash); color: var(--folio-accent); box-shadow: none; font-weight: 650; }
.reader-share-page .share-side :is(.blog-toc, .share-directory) a[aria-current]::before { background: var(--folio-accent); }
.reader-share-page .share-side .toc-l2 a { padding-inline-start: 1.35rem; }
.reader-share-page .share-side .toc-l3 a { padding-inline-start: 1.85rem; }
.reader-share-page .share-side .toc-l4 a { padding-inline-start: 2.35rem; }
.reader-share-page :is(a, button, summary, input, .table-scroll):focus-visible { outline: 2px solid var(--folio-accent); outline-offset: 3px; }
/* 吸顶栏占据跳转位置，正文锚点须预留同样高度。 */
.reader-share-page :is(.article-title[id], .protyle-wysiwyg :is(h1, h2, h3, h4)) { scroll-margin-block-start: 6rem; }
.reader-share-page .av-tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem;
  margin-block-end: .5rem; padding: .4rem .55rem; border: 1px solid var(--folio-rule); border-radius: 6px; background: var(--folio-wash); }
.reader-share-page .av-search, .reader-share-page .av-pager { display: flex; align-items: center; gap: .5rem; min-inline-size: 0; }
.reader-share-page .av-filter { appearance: none; min-inline-size: 0; inline-size: 10rem; min-block-size: 44px; border: 0;
  border-radius: 4px; padding: .5rem; color: var(--text); background: transparent; font: inherit; font-size: .8rem; }
.reader-share-page .av-filter::-webkit-search-cancel-button { appearance: none; }
.reader-share-page .av-tools svg { inline-size: 16px; block-size: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; }
.reader-share-page .av-pager button { appearance: none; display: grid; place-items: center; min-inline-size: 44px; min-block-size: 44px;
  border: 1px solid var(--folio-rule); border-radius: 4px; box-shadow: none; background: var(--paper); color: var(--text); cursor: pointer; }
.reader-share-page .av-pager button:disabled { opacity: .4; cursor: default; }
.reader-share-page .av-info { display: grid; color: var(--muted); font-size: .7rem; font-variant-numeric: tabular-nums; }
/* 一次淡入和响应操作的短反馈；长正文不随滚动出现，不打断阅读。 */
@media (prefers-reduced-motion: no-preference) {
  .reader-share-page .article-title { animation: share-title-enter .4s ease-out; }
  .reader-share-page .share-side details[open] > :is(ol, ul) { animation: share-index-enter .18s ease-out; }
  .reader-share-page .theme-toggle, .reader-share-page .share-side a { transition: background .18s, color .18s, border-color .18s; }
  .reader-share-page .theme-toggle::before, .reader-share-page .share-side summary::after { transition: transform .22s ease; }
}
@keyframes share-title-enter { from { opacity: .25; } }
@keyframes share-index-enter { from { opacity: .35; transform: translateX(-3px); } }
@media (max-width: 760px) {
  .reader-share-page .share-reading { grid-template-columns: minmax(0, 1fr); gap: 1.4rem; padding-block-start: 1rem; }
  .reader-share-page .share-reading > .share-side { position: static; grid-row: 1; max-block-size: none; overflow: visible; gap: .25rem;
    border-block-end: 1px solid var(--folio-rule); padding-block-end: .5rem; }
  .reader-share-page .share-side :is(ul, ol) { max-block-size: 35svh; overflow: auto; }
  .reader-share-page .share-side .toc-jump:not([hidden]) { border: 1px solid var(--folio-rule); border-radius: 999px;
    box-shadow: 0 2px 12px color-mix(in srgb, var(--text) 12%, transparent); }
}
@media (prefers-reduced-motion: reduce) {
  .reader-share-page .theme-toggle, .reader-share-page .theme-toggle::before,
  .reader-share-page .share-side a, .reader-share-page .share-side summary::after { transition: none; }
}
`.trim();

// 无脚本时文档树仍展开可用；窄屏增强后收起，给首屏正文让出空间。
export const shareReaderScript = `(function(){
var tree=document.querySelector('.reader-share-page .share-directory details');
if(!tree)return;
var wide=matchMedia('(min-width: 761px)');
function sync(){tree.open=wide.matches;}
sync();if(wide.addEventListener)wide.addEventListener('change',sync);else wide.addListener(sync);
})();`;
