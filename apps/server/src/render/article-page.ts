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
  /** 错误页显示的状态码，如 404、410；仅在 html 为 null 时展示。 */
  errorCode?: string;
  beforeArticle?: string;
  afterArticle?: string;
  /** 首页或目录的站点内容，由服务端模板生成。 */
  listing?: string;
};

const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => escapes[char]!);
}

const themeScript = `(function(){var r=document.documentElement,k='siyuan-publish-theme',m=null;try{m=localStorage.getItem(k)}catch(e){}m=m||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');r.dataset.themeMode=m;if(r.classList.contains('neo-palette-retroconsole')){r.classList.toggle('neo-mode-light',m==='light');r.classList.toggle('neo-mode-dark',m==='dark')}var l=document.querySelectorAll('link[data-theme-link]');for(var i=0;i<l.length;i++){var t=l[i].getAttribute('data-theme-link');l[i].media=t==='both'||t===m?'all':'not all';}})();`;

const toggleScript = `(function(){var r=document.documentElement,k='siyuan-publish-theme';function a(v){r.dataset.themeMode=v;if(r.classList.contains('neo-palette-retroconsole')){r.classList.toggle('neo-mode-light',v==='light');r.classList.toggle('neo-mode-dark',v==='dark')}var l=document.querySelectorAll('link[data-theme-link]');for(var i=0;i<l.length;i++){var t=l[i].getAttribute('data-theme-link');l[i].media=t==='both'||t===v?'all':'not all';}var b=document.querySelector('[data-theme-toggle]');if(b){b.setAttribute('aria-pressed',v==='dark'?'true':'false');b.textContent=v==='dark'?'亮色':'暗色';}}a(r.dataset.themeMode==='dark'?'dark':'light');var b=document.querySelector('[data-theme-toggle]');if(b){b.addEventListener('click',function(){var n=r.dataset.themeMode==='dark'?'light':'dark';try{localStorage.setItem(k,n)}catch(e){}a(n);});}})();`;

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
/* 分栏像一张带状态印记的纸页；所有颜色取当前主题，默认主题也保留清晰的硬边与阴影。 */
.unavailable-panel { display: flex; inline-size: 100%; max-inline-size: 46rem;
  border: 1.5px solid var(--unavailable-ink); box-shadow: 6px 6px 0 var(--unavailable-ink);
  background: var(--b3-theme-background, #fff); }
.unavailable-code { box-sizing: border-box; flex: 0 0 38%; display: flex; flex-direction: column; justify-content: center;
  padding: 2.5rem 1.75rem; border-inline-end: 1.5px solid var(--unavailable-ink);
  background: var(--b3-theme-surface, #f0f1f2); color: var(--unavailable-accent);
  font: 800 clamp(5rem, 13vw, 7.5rem)/1 ui-monospace, 'Cascadia Mono', Consolas, monospace;
  letter-spacing: -.08em; text-align: center; }
.unavailable-code::after { content: ""; block-size: .6rem; margin-block-start: 1.5rem;
  background: repeating-linear-gradient(135deg, currentColor 0 2px, transparent 2px 7px); }
.unavailable-content { flex: 1; min-inline-size: 0; padding: clamp(1.75rem, 4vw, 3rem);
  display: flex; flex-direction: column; align-items: flex-start; justify-content: center; }
.unavailable .article-title { margin: 0 0 1rem; font-size: clamp(1.65rem, 3vw, 2rem); line-height: 1.35;
  color: var(--b3-theme-on-background, #1f2328); overflow-wrap: anywhere; }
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
@media (max-width: 36rem) {
  .unavailable-panel { flex-direction: column; max-inline-size: 26rem; }
  .unavailable-code { flex-basis: auto; padding: 1.75rem; font-size: 6rem;
    border-inline-end: 0; border-block-end: 1.5px solid var(--unavailable-ink); }
  .unavailable-code::after { margin-block-start: 1rem; block-size: .4rem; }
  .unavailable-content { padding: 1.75rem; }
  .unavailable-home { margin-block-start: 1.5rem; }
}
/* 博客区块的卡片式层级：用主题变量保持亮暗一致，不引入独立配色。 */
.blog-section { margin-block: 2rem; }
.blog-section > h2 { font-size: .78rem; font-weight: 650; text-transform: uppercase; letter-spacing: .12em;
  color: var(--b3-theme-on-surface-light, #6b737c); margin: 0 0 .9rem; display: flex; align-items: center; gap: .6rem; }
.blog-section > h2::after { content: ""; flex: 1; block-size: 1px; background: var(--b3-border-color, #d0d7de); }
.blog-section a, .blog-neighbors a { color: var(--b3-theme-primary, inherit); overflow-wrap: anywhere;
  text-decoration-color: color-mix(in srgb, currentColor 35%, transparent); text-underline-offset: .18em;
  transition: color .15s, text-decoration-color .15s; }
.blog-section a:hover, .blog-neighbors a:hover { text-decoration-color: currentColor; }
.blog-intro { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 1.05rem; line-height: 1.75;
  color: var(--b3-theme-on-surface, inherit); margin: 0 0 2rem; padding-inline-start: 1rem;
  border-inline-start: 3px solid var(--b3-theme-primary, #3574f0); }
.blog-roots, .blog-recent { list-style: none; margin: 0; padding: 0; }
.blog-roots { display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr)); gap: .65rem; }
.blog-roots a { display: flex; align-items: center; min-block-size: 2.75rem; padding: .55rem .85rem;
  border: 1px solid var(--b3-border-color, #d0d7de); border-radius: 8px;
  background: var(--b3-theme-surface, #f6f7f8); color: var(--b3-theme-on-surface, inherit);
  text-decoration: none; font-weight: 550; transition: transform .15s, border-color .15s, box-shadow .15s; }
.blog-roots a::before { content: ""; inline-size: .45rem; block-size: .45rem; margin-inline-end: .6rem;
  border-radius: 50%; background: var(--b3-theme-primary, #3574f0); flex: none; }
.blog-roots a:hover { transform: translateY(-2px); border-color: var(--b3-theme-primary, #3574f0);
  box-shadow: 0 4px 14px rgba(0,0,0,.06); }
.blog-recent > li { padding-block: 1.15rem; border-block-start: 1px solid var(--b3-border-color, #d0d7de); }
.blog-recent > li:first-child { border-block-start: 0; padding-block-start: 0; }
.blog-recent h3 { margin: 0 0 .35rem; font-size: 1.05rem; line-height: 1.45; }
.blog-recent p { margin: 0 0 .6rem; color: var(--b3-theme-on-surface, inherit); line-height: 1.65; overflow-wrap: anywhere; }
.blog-meta, .blog-muted { color: var(--b3-theme-on-surface-light, #6b737c); font-size: .82rem; }
.blog-meta { display: flex; flex-wrap: wrap; gap: .35rem .75rem; align-items: center; }
.blog-meta time { font-variant-numeric: tabular-nums; }
.blog-meta span { padding: .1rem .45rem; border-radius: 4px; background: var(--b3-theme-surface, #f0f1f2); }
.blog-tree { margin-block: .35rem; padding-inline-start: 1.4rem; list-style: disc;
  color: var(--b3-theme-on-surface-light, #6b737c); }
.blog-tree li { padding-block: .25rem; overflow-wrap: anywhere; }
.blog-tree li::marker { color: var(--b3-theme-primary, #3574f0); }
.blog-neighbors { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: .75rem;
  border-block-start: 1px solid var(--b3-border-color, #d0d7de); padding-block-start: 1rem; margin-block-start: 2rem; }
.blog-neighbors a { display: block; min-inline-size: 0; padding: .8rem .95rem; border: 1px solid var(--b3-border-color, #d0d7de);
  border-radius: 8px; background: var(--b3-theme-surface, #f6f7f8); text-decoration: none; font-size: .92rem;
  transition: transform .15s, border-color .15s, box-shadow .15s; }
.blog-neighbors a:hover { transform: translateY(-2px); border-color: var(--b3-theme-primary, #3574f0);
  box-shadow: 0 4px 14px rgba(0,0,0,.06); }
.blog-neighbors a[rel="next"] { text-align: end; margin-inline-start: auto; }
@media (max-width: 30rem) {
  .blog-neighbors a[rel="next"] { text-align: start; margin-inline-start: 0; }
  .blog-roots, .blog-neighbors { grid-template-columns: 1fr; }
}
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
    // 附加样式排在主题后，让 Neo 预设变量和硬阴影覆盖主题默认值。
    options.manifest.extraCss ? `<link rel="stylesheet" href="/static/${options.manifest.extraCss}">` : '',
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

  const unavailable = options.html === null && options.listing === undefined;
  const unavailableCode = options.errorCode ? `<div class="unavailable-code" aria-label="HTTP ${escapeHtml(options.errorCode)}">${escapeHtml(options.errorCode)}</div>` : '';
  const main = unavailable
    ? `<main class="unavailable" aria-labelledby="unavailable-title">
  <section class="unavailable-panel">
    ${unavailableCode}
    <div class="unavailable-content">
      <h1 class="article-title" id="unavailable-title">${title}</h1>
      <p>${escapeHtml(options.unavailableText ?? '请向分享者获取有效链接。')}</p>
      <a class="unavailable-home" href="/">返回首页</a>
    </div>
  </section>
</main>`
    : `<main class="article-wrap">
  ${options.beforeArticle ?? ''}
  <h1 class="article-title">${title}</h1>
  ${options.html === null ? '' : articleBody(options.html)}
  ${options.listing ?? ''}
  ${options.afterArticle ?? ''}
</main>`;

  // 附加样式是 Neo 预置 class 的选择器入口，必须在首屏 HTML 上就存在，避免闪一下默认主题。
  const extraClass = options.manifest.extraCss ? ' class="neo-palette-retroconsole neo-mode-light"' : '';
  const textureLayer = options.manifest.extraCss ? '<div id="neo-texture-layer" aria-hidden="true"></div>\n' : '';

  return `<!doctype html>
<html lang="zh-CN" data-theme-mode="light"${extraClass}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${head}
<style nonce="${options.nonce}">${siteStyles}</style>
<script nonce="${options.nonce}">${themeScript}</script>
</head>
<body${unavailable ? ' class="unavailable-page"' : ''}>
${textureLayer}${bar}
${main}
${scripts}
<script nonce="${options.nonce}">${toggleScript}</script>
</body>
</html>`;
}
