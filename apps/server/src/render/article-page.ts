import type { StaticManifest } from '../static-assets.js';

export type ArticlePageOptions = {
  title: string;
  /** null 表示分享或文章不可用。 */
  html: string | null;
  nonce: string;
  manifest: StaticManifest;
  /** 亮色主题名与暗色主题名；同名表示该主题自带亮暗两套变量。 */
  theme: string;
  darkTheme: string;
  siteName?: string | undefined;
  showSiteName?: boolean;
  unavailableText?: string;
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
html, body { background: var(--b3-theme-background, #fff); color: var(--b3-theme-on-background, #1f2328); }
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
.unavailable { min-block-size: 60svh; display: grid; align-content: center; text-align: center; }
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

function articleBody(html: string): string {
  // 思源导出的片段可能已自带 protyle-wysiwyg，避免重复包裹。
  const inner = /class="[^"]*\bprotyle-wysiwyg\b/.test(html) ? html : `<div class="protyle-wysiwyg" id="article">${html}</div>`;
  return `<article class="protyle">${inner}</article>`;
}

/** 分享页与博客文章页共用的阅读外壳。 */
export function renderArticlePage(options: ArticlePageOptions): string {
  const title = escapeHtml(options.title);
  const head = [
    options.manifest.base ? `<link rel="stylesheet" href="/static/${options.manifest.base}">` : '',
    themeLinks(options.manifest, options.theme, options.darkTheme),
  ].filter(Boolean).join('\n');

  const toggle = `<button class="theme-toggle" data-theme-toggle type="button" aria-pressed="false">暗色</button>`;
  const bar = options.showSiteName && options.siteName
    ? `<header class="site-bar"><a class="site-name" href="/">${escapeHtml(options.siteName)}</a>${toggle}</header>`
    : `<div class="site-bar">${toggle}</div>`;

  const main = options.html === null
    ? `<main class="article-wrap unavailable">
  <h1 class="article-title">${title}</h1>
  <p>${escapeHtml(options.unavailableText ?? '请向分享者获取有效链接。')}</p>
</main>`
    : `<main class="article-wrap">
  <h1 class="article-title">${title}</h1>
  ${articleBody(options.html)}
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
<script nonce="${options.nonce}">${toggleScript}</script>
</body>
</html>`;
}
