import type { StaticManifest } from '../static-assets.js';
import { highlightScript, mermaidScript } from './article-scripts.js';

export type ArticleFeatures = { math: boolean; code: boolean; mermaid: boolean };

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
  beforeArticle?: string;
  afterArticle?: string;
  /** 首页或目录的站点内容，由服务端模板生成。 */
  listing?: string;
};

const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => escapes[char]!);
}

const themeScript = `(function(){var r=document.documentElement,k='siyuan-publish-theme',m=null;try{m=localStorage.getItem(k)}catch(e){}m=m||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');r.dataset.themeMode=m;var l=document.querySelectorAll('link[data-theme-link]');for(var i=0;i<l.length;i++){var t=l[i].getAttribute('data-theme-link');l[i].media=t==='both'||t===m?'all':'not all';}})();`;

const toggleScript = `(function(){var r=document.documentElement,k='siyuan-publish-theme';function a(v){r.dataset.themeMode=v;var l=document.querySelectorAll('link[data-theme-link]');for(var i=0;i<l.length;i++){var t=l[i].getAttribute('data-theme-link');l[i].media=t==='both'||t===v?'all':'not all';}var b=document.querySelector('[data-theme-toggle]');if(b){b.setAttribute('aria-pressed',v==='dark'?'true':'false');b.textContent=v==='dark'?'亮色':'暗色';}}a(r.dataset.themeMode==='dark'?'dark':'light');var b=document.querySelector('[data-theme-toggle]');if(b){b.addEventListener('click',function(){var n=r.dataset.themeMode==='dark'?'light':'dark';try{localStorage.setItem(k,n)}catch(e){}a(n);});}})();`;

// 站点只做阅读布局，颜色、字体和块外观交给思源主题的 b3 变量。
const siteStyles = `
:root { color-scheme: light dark; }
html { background: var(--b3-theme-background, #fff); color: var(--b3-theme-on-background, #1f2328); }
/* 背景只放到 html：Neo 这类主题会给 body 指定 surface 色，覆盖 body 会丢失主题层次。 */
body { margin: 0; font-family: var(--b3-font-family, 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif); }
.site-bar { display: flex; align-items: center; justify-content: space-between; gap: 1rem;
  max-inline-size: 46rem; margin: 0 auto; padding: 1rem clamp(1rem, 4vw, 2rem) 0; }
.site-name { color: inherit; font-weight: 600; text-decoration: none; }
.theme-toggle { border: 1px solid var(--b3-border-color, #d0d7de); border-radius: 6px;
  background: var(--b3-theme-surface, #f5f5f5); color: inherit; padding: .3rem .65rem;
  font: inherit; font-size: .85rem; cursor: pointer; }
.theme-toggle:focus-visible { outline: 2px solid var(--b3-theme-primary, #3574f0); outline-offset: 2px; }
.article-wrap { max-inline-size: 46rem; margin: 0 auto;
  padding: clamp(2rem, 6vw, 3.5rem) clamp(1rem, 4vw, 2rem) 5rem; }
.article-title { margin: 0 0 1.5rem; font-size: clamp(1.75rem, 1.4rem + 1.6vw, 2.5rem); line-height: 1.3; }
.protyle { max-inline-size: 100%; }
.protyle-wysiwyg { outline: none; }
.protyle-wysiwyg img { max-inline-size: 100%; height: auto; }
.protyle-wysiwyg .table-scroll { overflow-x: auto; }
.protyle-wysiwyg .katex-display { overflow-x: auto; overflow-y: hidden; }
/* 思源编辑器里代码块的换行和任务框靠内联样式与 SVG，导出后需要补等价样式。 */
.protyle-wysiwyg .code-block .hljs > div:last-child { display: block; white-space: pre-wrap;
  word-break: break-word; }
/* 高亮脚本给内层也加了 .hljs，避免再吃一次思源外层容器的 padding 和 85% 字号。 */
.protyle-wysiwyg .code-block .hljs > .hljs { padding: 0; font-size: inherit; min-height: 0; }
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
.unavailable { min-block-size: 60svh; display: grid; align-content: center; text-align: center; }
.blog-section { margin-block: 1.75rem; }
.blog-section h2 { font-size: 1.125rem; margin: 0 0 .65rem; }
.blog-section a, .blog-neighbors a { color: var(--b3-theme-primary, inherit); overflow-wrap: anywhere; }
.blog-intro { white-space: pre-wrap; overflow-wrap: anywhere; }
.blog-roots, .blog-recent { list-style: none; margin: 0; padding: 0; }
.blog-roots { display: flex; flex-wrap: wrap; gap: .5rem; }
.blog-roots a { display: inline-block; padding: .45rem .65rem; border: 1px solid var(--b3-border-color, #8886); border-radius: 6px; }
.blog-recent > li { padding-block: 1rem; border-block-start: 1px solid var(--b3-border-color, #8886); }
.blog-recent h3, .blog-recent p { margin: 0 0 .45rem; overflow-wrap: anywhere; }
.blog-meta, .blog-muted { color: var(--b3-theme-on-surface, inherit); font-size: .875rem; }
.blog-meta { display: flex; flex-wrap: wrap; gap: .35rem .65rem; }
.blog-tree { margin-block: .35rem; padding-inline-start: 1.2rem; }
.blog-tree li { padding-block: .2rem; overflow-wrap: anywhere; }
.blog-neighbors { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .65rem 1rem;
  border-block-start: 1px solid var(--b3-border-color, #8886); padding-block-start: 1rem; }
.blog-neighbors a { flex: 1 1 12rem; min-inline-size: 0; }
.blog-neighbors a[rel="next"] { text-align: end; margin-inline-start: auto; }
@media (max-width: 30rem) { .blog-neighbors a[rel="next"] { text-align: start; } }
`.trim();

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

function articleBody(html: string): string {  // 思源导出的片段可能已自带 protyle-wysiwyg，避免重复包裹。
  const inner = /class="[^"]*\bprotyle-wysiwyg\b/.test(html) ? html : `<div class="protyle-wysiwyg" id="article">${html}</div>`;
  return `<article class="protyle">${inner}</article>`;
}

/** 分享页与博客文章页共用的阅读外壳。 */
export function renderArticlePage(options: ArticlePageOptions): string {
  const title = escapeHtml(options.title);
  const features = options.features ?? { math: false, code: false, mermaid: false };
  const vendor = options.manifest.vendor;
  const katex = features.math ? vendor.katex : undefined;
  const highlight = features.code ? vendor.highlight : undefined;
  const mermaid = features.mermaid ? vendor.mermaid : undefined;

  const head = [
    options.manifest.base ? `<link rel="stylesheet" href="/static/${options.manifest.base}">` : '',
    themeLinks(options.manifest, options.theme, options.darkTheme),
    katex ? `<link rel="stylesheet" href="/static/${katex}">` : '',
    highlight ? highlightLinks(highlight, options.codeTheme ?? 'github', options.codeDarkTheme ?? 'base16/dracula') : '',
  ].filter(Boolean).join('\n');

  // 渲染脚本放在正文之后、主题切换之前，初始化时能读到已挂载的块。
  const scripts = [
    highlight ? `<script src="/static/${highlight}"></script>\n<script nonce="${options.nonce}">${highlightScript}</script>` : '',
    mermaid ? `<script src="/static/${mermaid}"></script>\n<script nonce="${options.nonce}">${mermaidScript}</script>` : '',
  ].filter(Boolean).join('\n');

  const toggle = `<button class="theme-toggle" data-theme-toggle type="button" aria-pressed="false">暗色</button>`;
  const bar = `<header class="site-bar"><a class="site-name" href="/">${escapeHtml(options.showSiteName && options.siteName ? options.siteName : '返回首页')}</a>${toggle}</header>`;

  const main = options.html === null && options.listing === undefined
    ? `<main class="article-wrap unavailable">
  <h1 class="article-title">${title}</h1>
  <p>${escapeHtml(options.unavailableText ?? '请向分享者获取有效链接。')}</p>
</main>`
    : `<main class="article-wrap">
  ${options.beforeArticle ?? ''}
  <h1 class="article-title">${title}</h1>
  ${options.html === null ? '' : articleBody(options.html)}
  ${options.listing ?? ''}
  ${options.afterArticle ?? ''}
</main>`;

  return `<!doctype html>
<html lang="zh-CN" data-theme-mode="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${head}
<style nonce="${options.nonce}">${siteStyles}</style>
<script nonce="${options.nonce}">${themeScript}</script>
</head>
<body>
${bar}
${main}
${scripts}
<script nonce="${options.nonce}">${toggleScript}</script>
</body>
</html>`;
}
