import { load } from 'cheerio';
import { expect, it } from 'vitest';
import { prepareArticleHtml } from '../src/render/article-body.js';
import { renderArticlePage } from '../src/render/article-page.js';

const emptyManifest = { base: '', themes: {}, vendor: {} };

it('清单含附加主题样式时，页面外壳输出对应 link', () => {
  const html = renderArticlePage({
    title: '测试', html: '<p>正文</p>', nonce: 'nonce',
    manifest: { ...emptyManifest, extraCss: 'neo-brutalism/abc123/theme.css' },
    theme: 'neo', darkTheme: 'neo',
  });
  expect(html).toContain('<link rel="stylesheet" href="/static/neo-brutalism/abc123/theme.css">');
  expect(html).toContain('<html lang="zh-CN" data-theme-mode="light" class="neo-palette-retroconsole neo-mode-light">');
  expect(html).toContain('<div id="neo-texture-layer" aria-hidden="true"></div>');
});

it('清单没有附加主题样式时不输出额外 link', () => {
  const html = renderArticlePage({
    title: '测试', html: '<p>正文</p>', nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo',
  });
  expect(html).not.toContain('neo-brutalism');
});

it('公开阅读页上报访问，不可用页和历史预览不上报', () => {
  const article = renderArticlePage({
    title: '测试', html: '<p>正文</p>', nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo',
  });
  expect(article).toContain("navigator.sendBeacon('/api/visits'");
  const unavailable = renderArticlePage({
    title: '分享不可用', html: null, nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo', unavailableText: '链接无效',
  });
  expect(unavailable).not.toContain('/api/visits');
  const preview = renderArticlePage({
    title: '预览', html: '<p>正文</p>', nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo', trackVisits: false,
  });
  expect(preview).not.toContain('/api/visits');
});

// 结构与思源 3.8.11 exportHTML 的实际输出保持一致。
const inlineMath = '<p>前<span data-type="inline-math" data-subtype="math" data-content="x^2" class="render-node"></span>后</p>';
const mathBlock = '<div data-type="NodeMathBlock" data-subtype="math" data-content="a+b" class="render-node"><div spin="1"></div></div>';
const codeBlock = '<div data-type="NodeCodeBlock" class="code-block"><div class="protyle-action">'
  + '<span class="protyle-action__language">javascript</span></div>'
  + '<div class="hljs"><div></div><div contenteditable="false">const a = 1;</div></div></div>';
const mermaid = '<div data-type="NodeCodeBlock" data-subtype="mermaid" data-content="graph TD;A-->B" class="render-node"></div>';

it('行内公式渲染为 KaTeX 并保留源码', () => {
  const result = prepareArticleHtml(inlineMath);
  expect(result.html).toContain('class="katex');
  expect(result.html).toContain('data-math-source="x^2"');
  expect(result.features.math).toBe(true);
});

it('公式块使用显示模式', () => {
  expect(prepareArticleHtml(mathBlock).html).toContain('katex-display');
});

it('坏公式保留原始 TeX 并标记错误', () => {
  const result = prepareArticleHtml('<span data-type="inline-math" data-content="\\frac{1"></span>');
  expect(result.html).toContain('math-error');
  expect(result.html).toContain('\\frac{1');
});

it('没有公式时原样返回，不做 DOM 改写', () => {
  const html = '<p>纯文本</p>';
  const result = prepareArticleHtml(html);
  expect(result.html).toBe(html);
  expect(result.features).toEqual({ math: false, code: false, mermaid: false });
});

it('分别识别代码块与 mermaid 图表', () => {
  expect(prepareArticleHtml(codeBlock).features).toEqual({ math: false, code: true, mermaid: false });
  const plain = codeBlock.replace('protyle-action__language', 'no-language');
  expect(prepareArticleHtml(plain).features.code).toBe(false);
  expect(load(prepareArticleHtml(mermaid).html)('.render-node').text()).toBe('graph TD;A-->B');
  // mermaid 也是 NodeCodeBlock，但走图表渲染，不该再加载代码高亮。
  expect(prepareArticleHtml(mermaid).features).toEqual({ math: false, code: false, mermaid: true });
});

it('表格包裹可聚焦的横向滚动容器', () => {
  const result = prepareArticleHtml('<table><tbody><tr><td>1</td></tr></tbody></table>');
  expect(result.html).toContain('<div class="table-scroll"');
  expect(result.html).toContain('tabindex="0"');
});

it('分享凭据只补到站内资源地址上', () => {
  const result = prepareArticleHtml('<p><img src="/assets/abc/1.png"><a href="https://example.test">外链</a></p>',
    { share: 'share-id-123' });
  expect(result.html).toContain('/assets/abc/1.png?share=share-id-123');
  expect(result.html).toContain('href="https://example.test"');
});

it('嵌入 iframe 在分享页同时携带 embed 标记和分享凭据', () => {
  const result = prepareArticleHtml('<iframe class="syp-html-block" src="/assets/abc/demo.html?embed=1" sandbox="allow-scripts"></iframe>', { share: 'share-id-123' });
  expect(result.html).toContain('src="/assets/abc/demo.html?embed=1&amp;share=share-id-123"');
  expect(result.html).toContain('sandbox="allow-scripts"');
});

it('收集正文 h1—h4 的锚点，生成目录数据', () => {
  const result = prepareArticleHtml('<h1 id="article-top">总标题</h1><p>x</p>'
    + '<h2 id="article-one">第一节</h2><h3 id="article-two">小节</h3>'
    + '<h5 id="article-deep">太深</h5><h2>没有 id 的标题</h2>');
  expect(result.headings).toEqual([
    { id: 'article-top', text: '总标题', level: 1 },
    { id: 'article-one', text: '第一节', level: 2 },
    { id: 'article-two', text: '小节', level: 3 },
  ]);
});

it('没有标题时目录为空', () => {
  expect(prepareArticleHtml('<p>纯文本</p>').headings).toEqual([]);
});

it('灯箱只在含图的当前阅读正文中启用，纯图片分享页不带代码复制工具', () => {
  const imageBody = '<p><img src="/assets/one.png" alt="合成图片"></p>';
  const blog = load(renderArticlePage({ ...readingPage, html: imageBody, blog: { section: 'article' } }));
  expect(blog('[data-lightbox-scope] > article.protyle')).toHaveLength(1);
  expect(blog('script').text()).toContain("document.querySelector('[data-lightbox-scope]')");

  const share = load(renderArticlePage({ ...readingPage, html: imageBody, shareDirectory: '<nav class="share-directory">另一篇</nav>' }));
  expect(share('.share-reading > article > [data-lightbox-scope] > article.protyle')).toHaveLength(1);
  expect(share('.share-directory').text()).toBe('另一篇');
  expect(share('script').text()).toContain("document.querySelector('[data-lightbox-scope]')");
  expect(share('script').text()).not.toContain("document.querySelector('.blog-article-body > article.protyle')");

  const noImage = load(renderArticlePage({ ...readingPage, html: '<p>纯文本</p>' }));
  expect(noImage('[data-lightbox-scope]')).toHaveLength(0);
  expect(noImage('body > script').text()).not.toContain("document.querySelector('[data-lightbox-scope]')");
});

it('分享与博客按正文启用复制和阅读设置，内联脚本可执行，前一张图片优先', () => {
  const body = prepareArticleHtml('<img src="/a"><img src="/b">' + codeBlock + mermaid);
  const images = load(body.html)('img');
  expect(images.first().attr('fetchpriority')).toBe('high');
  expect(images.last().attr('loading')).toBe('lazy');
  for (const options of [{ sharePage: true }, { blog: { section: 'article' as const } }]) {
    const $ = load(renderArticlePage({ ...readingPage, ...options, ...body, manifest: { ...emptyManifest, vendor: { mermaid: 'mermaid.js' } } }));
    expect($('[data-settings]')).toHaveLength(1);
    expect($('script').text()).toContain('复制代码');
    expect($('script').text()).toContain('IntersectionObserver');
    $('script:not([src])').each((_, script) => { expect(() => new Function($(script).text())).not.toThrow(); });
  }
});
it('文章有多个标题锚点时输出目录并转义标题文本', () => {
  const html = renderArticlePage({ title: '测试', html: '<h2 id="article-a">甲</h2>', nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo', blog: { section: 'article' },
    headings: [{ id: 'article-a', text: '甲', level: 2 }, { id: 'article-b', text: '乙 <b>', level: 3 }] });
  expect(html).toContain('data-blog-toc');
  expect(html).toContain('href="#article-a"');
  expect(html).toContain('乙 &lt;b&gt;');
  expect(html).toContain('class="blog-article-body"');
});

it('思源标题块转成语义标题后生成目录锚点', () => {
  // 官方导出把标题写成 div[data-type=NodeHeading]，页面上看着是标题，目录却取不到。
  const body = prepareArticleHtml('<div data-type="NodeHeading" data-subtype="h2" data-node-id="20261203120000-aaaaaaa" class="h2"><div>第一章</div></div>'
    + '<p>正文</p>'
    + '<div data-type="NodeHeading" data-subtype="h3" data-node-id="20261203120001-bbbbbbb" class="h3"><div>小节</div></div>');
  expect(body.html).toContain('<h2');
  expect(body.html).not.toContain('data-type="NodeHeading"');
  expect(body.headings).toEqual([
    expect.objectContaining({ id: 'article-20261203120000-aaaaaaa', text: '第一章', level: 2 }),
    expect.objectContaining({ id: 'article-20261203120001-bbbbbbb', text: '小节', level: 3 }),
  ]);
});

const readingPage = { nonce: 'nonce', manifest: emptyManifest, theme: 'neo', darkTheme: 'neo', title: '甲 & 乙' };

it('分享页在服务端合并思源首标题，Neo 编号不再挂到文章名，随后章节保留原结构', () => {
  const $ = load(renderArticlePage({ ...readingPage, html: '<div class="protyle-wysiwyg">'
    + '<div class="h1" data-type="NodeHeading" data-subtype="h1"><div>甲 &amp; <strong>乙</strong></div></div>'
    + '<div class="h2"><div>第二节</div></div></div>' }));
  expect($('title').text()).toBe(readingPage.title);
  expect($('main h1, main .h1')).toHaveLength(1);
  expect($('.article-title').text()).toBe(readingPage.title);
  expect($('.protyle-wysiwyg .h1 > div')).toHaveLength(0);
  expect($('.protyle-wysiwyg .h2 > div').text()).toBe('第二节');
});

it('原生首标题的锚点随页标题移动，保留目录、文内链接与后续同名章节', () => {
  const body = prepareArticleHtml('<h1 id="article-top">甲 &amp; 乙</h1><a href="#article-top">回到标题</a>'
    + '<h1 id="article-next">甲 &amp; 乙</h1>');
  const $ = load(renderArticlePage({ ...readingPage, ...body, blog: { section: 'article' } }));
  expect($('[id="article-top"]')).toHaveLength(1);
  expect($('.article-title').attr('id')).toBe('article-top');
  expect($('.blog-toc a[href="#article-top"], article a[href="#article-top"]')).toHaveLength(2);
  expect($('article h1').attr('id')).toBe('article-next');
});

it.each(['其他标题', '甲 &amp; 乙 ', '甲  &amp; 乙'])('首个一级标题「%s」不完全相同，后续同名也保留', first => {
  const $ = load(renderArticlePage({ ...readingPage, html: `<h1>${first}</h1><h1>甲 &amp; 乙</h1>` }));
  expect($('article h1')).toHaveLength(2);
});

it('高对比度覆盖只用于暗色序号和引用，窄屏缩进只校正顶层段落', () => {
  const html = '<h1>甲 &amp; 乙</h1>';
  const $ = load(renderArticlePage({ ...readingPage, html, manifest: { ...emptyManifest, base: 'base.css' } }));
  const css = $('style').text();
  expect(css).toMatch(/html\[data-theme-mode="dark"\] \.protyle-wysiwyg \.li > \.protyle-action--order,\s*html\[data-theme-mode="dark"\] \.protyle-wysiwyg :is\(\.bq, blockquote\)\s*\{\s*color: var\(--b3-theme-on-background/);
  expect(css).toMatch(/@media \(max-width: 42rem\)\s*\{[^}]*--reading-inset: 24px;[^}]*\}\s*\.protyle > \.protyle-wysiwyg > :is\(\.p, p\) \{ margin-inline-start: calc\(0px - var\(--reading-inset\)\); padding-inline-start: 0;/);
  const home = load(renderArticlePage({ ...readingPage, html, blog: { section: 'home' } }));
  expect(home('article h1').text()).toBe(readingPage.title);
  expect(home('style').text()).not.toContain('--reading-inset');
});

it('手机端把顶栏可点区域补到 44px', () => {
  const css = load(renderArticlePage({ ...readingPage, html: '<p>x</p>' }))('style').text();
  expect(css).toMatch(/@media \(max-width: 42rem\)[\s\S]*?\.site-bar :is\(\.site-name, \.theme-toggle\), \.blog-bar :is\(\.blog-brand, \.theme-toggle\) \{ min-block-size: 2\.75rem; \}/);
});

it('手机长文提供固定目录入口，选完章节收起并遵循减少动态', () => {
  const $ = load(renderArticlePage({ ...readingPage, html: '<p>x</p>', blog: { section: 'article' },
    headings: [{ id: 'article-a', text: '甲', level: 2 }, { id: 'article-b', text: '乙', level: 3 }] }));
  expect($('[data-toc-jump]')).toHaveLength(1);
  // 无脚本时按钮保持隐藏，不会留下点了没反应的死入口。
  expect($('[data-toc-jump]').attr('hidden')).toBeDefined();
  const script = $('script').text();
  expect(script).toContain('prefers-reduced-motion: reduce');
  expect(script).toContain('if(!wide.matches&&details)details.open=false;');
  expect($('style').text()).toMatch(/@media \(max-width: 65\.999rem\)[\s\S]*?\.blog-toc \.toc-jump:not\(\[hidden\]\)/);
});

it('只有一个标题或没有标题时不输出目录', () => {
  const one = renderArticlePage({ title: '测试', html: '<p>x</p>', nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo', blog: { section: 'article' },
    headings: [{ id: 'article-a', text: '甲', level: 2 }] });
  expect(one).not.toContain('data-blog-toc');
  const none = renderArticlePage({ title: '测试', html: '<p>x</p>', nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo', blog: { section: 'article' } });
  expect(none).not.toContain('data-blog-toc');
  expect(none).not.toContain('data-toc-jump');
});

// 思源数据库块导出的表格快照，外层带 NodeTable 标记。
const avTable = '<div data-type="NodeTable" class="table"><div contenteditable="false"><table>'
  + '<thead><tr><th>名称</th><th>数量</th></tr></thead><tbody>'
  + '<tr><td>第一行</td><td>42</td></tr><tr><td>第二行</td><td>7</td></tr></tbody></table></div></div>';

it('正文含数据库表格时注入筛选排序分页脚本', () => {
  const html = renderArticlePage({ title: '测试', html: avTable, nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo' });
  expect(html).toContain('data-av-table');
});

it('普通正文不注入数据库表格脚本', () => {
  const html = renderArticlePage({ title: '测试', html: '<p>正文</p>', nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo' });
  expect(html).not.toContain('data-av-table');
});

it('公开文章页输出分享卡与 BlogPosting 结构化数据', () => {
  const html = renderArticlePage({ title: '标题 & 摘要', html: '<p>正文</p>', nonce: 'nonce',
    manifest: emptyManifest, theme: 'neo', darkTheme: 'neo', blog: { section: 'article' },
    meta: {
      description: '一段摘要', url: 'https://example.com/blog/a', image: 'https://example.com/a.png',
      keywords: ['笔记', '测试'], author: '作者',
      publishedAt: Date.UTC(2026, 0, 2), updatedAt: Date.UTC(2026, 0, 3),
    } });
  const $ = load(html);
  expect($('meta[name="description"]').attr('content')).toBe('一段摘要');
  expect($('meta[name="keywords"]').attr('content')).toBe('笔记, 测试');
  expect($('link[rel="canonical"]').attr('href')).toBe('https://example.com/blog/a');
  expect($('meta[property="og:type"]').attr('content')).toBe('article');
  // 标题在属性里要转义，读回来仍是原文。
  expect($('meta[property="og:title"]').attr('content')).toBe('标题 & 摘要');
  expect($('meta[property="og:description"]').attr('content')).toBe('一段摘要');
  expect($('meta[property="og:url"]').attr('content')).toBe('https://example.com/blog/a');
  expect($('meta[property="og:image"]').attr('content')).toBe('https://example.com/a.png');
  const ld = JSON.parse($('script[type="application/ld+json"]').text()) as Record<string, unknown>;
  expect(ld['@type']).toBe('BlogPosting');
  expect(ld.headline).toBe('标题 & 摘要');
  expect(ld.datePublished).toBe('2026-01-02T00:00:00.000Z');
  expect(ld.dateModified).toBe('2026-01-03T00:00:00.000Z');
  expect(ld.author).toEqual({ '@type': 'Person', name: '作者' });
  // 结构化数据同样带 nonce，否则 CSP 会拦下这段脚本。
  expect($('script[type="application/ld+json"]').attr('nonce')).toBe('nonce');
});

it('缺省分享卡数据时 head 不输出任何元标签', () => {
  const html = renderArticlePage({ title: '测试', html: '<p>正文</p>', nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo', blog: { section: 'article' } });
  const $ = load(html);
  expect($('meta[property^="og:"]').length).toBe(0);
  expect($('meta[name="description"]').length).toBe(0);
  expect($('link[rel="canonical"]').length).toBe(0);
  expect($('script[type="application/ld+json"]').length).toBe(0);
});

it('空摘要和空标签不产生空内容标签', () => {
  const html = renderArticlePage({ title: '测试', html: '<p>正文</p>', nonce: 'nonce', manifest: emptyManifest,
    theme: 'neo', darkTheme: 'neo', blog: { section: 'article' },
    meta: { description: '', keywords: [], url: undefined, image: undefined } });
  const $ = load(html);
  expect($('meta[name="description"]').length).toBe(0);
  expect($('meta[name="keywords"]').length).toBe(0);
  // 标题和类型始终输出，否则分享卡没有可读内容。
  expect($('meta[property="og:title"]').attr('content')).toBe('测试');
  expect($('meta[property="og:type"]').attr('content')).toBe('article');
});
