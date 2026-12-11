import { load } from 'cheerio';
import { renderMath } from './math.js';

export type ArticleHeading = { id: string; text: string; level: number };

/** 与清洗器一致：锚点只允许字母、数字、下划线和连字符。 */
const anchorText = /^[\p{L}\p{N}_-]{1,128}$/u;

export type PreparedBody = {
  html: string;
  /** 页面是否需要额外加载公式、代码高亮或图表资源。 */
  features: { math: boolean; code: boolean; mermaid: boolean };
  /** 正文标题锚点，供目录导航使用；只收 h1—h4 且必须有 id。 */
  headings: ArticleHeading[];
};

/**
 * 把清洗后的正文整理成阅读结构：先渲染公式，再补表格与附件地址。
 * 分享页需要凭据；博客文章的资源按文章授权，不需要 query。
 */
export function prepareArticleHtml(html: string, options: { share?: string } = {}): PreparedBody {
  const rendered = renderMath(html);
  const $ = load(rendered, {}, false);

  if (options.share) {
    // 附件地址必须携带当前分享凭据，内容哈希本身不代表访问权限。
    for (const [tag, attr] of [['img', 'src'], ['a', 'href']] as const) {
      $(`${tag}[${attr}^="/assets/"]`).each((_, element) => {
        const node = $(element);
        const value = node.attr(attr)!;
        if (!value.includes('?')) node.attr(attr, `${value}?share=${options.share}`);
      });
    }
  }

  // 滚动容器单独接受键盘焦点，表格本身保留原生表头与单元格语义。
  $('table').each((_, element) => {
    const node = $(element);
    if (node.parent().is('.table-scroll')) return;
    node.wrap('<div class="table-scroll" role="region" aria-label="表格" tabindex="0"></div>');
  });
  $('pre').attr('tabindex', '0');

  // 特征要在包裹前后都能识别，统一按最终正文判断。
  // mermaid 也是 NodeCodeBlock，单独走图表渲染，不再算代码高亮。
  const mermaid = $('[data-subtype="mermaid"]').length > 0;
  const features = {
    math: $('.katex').length > 0 || $('.math-error').length > 0,
    code: $('[data-type="NodeCodeBlock"]').not('[data-subtype]').length > 0,
    mermaid,
  };
  // 思源把标题块导出成 div[data-type=NodeHeading]，目录与锚点跳转只认 hN，这里转成语义标题。
  $('[data-type="NodeHeading"]').each((_, element) => {
    const node = $(element);
    const level = Number(/^h([1-6])$/.exec(node.attr('data-subtype') ?? '')?.[1] ?? 2);
    const heading = $(`<h${Math.min(Math.max(level, 1), 6)}></h${Math.min(Math.max(level, 1), 6)}>`);
    heading.attr(node.attr() as Record<string, string>);
    heading.removeAttr('data-type');
    heading.removeAttr('data-subtype');
    // 没有现成 id 时用思源块 ID 生成稳定锚点，重新发布也不会漂移。
    const blockId = node.attr('data-node-id') ?? '';
    if (!heading.attr('id') && anchorText.test(blockId)) heading.attr('id', `article-${blockId}`);
    heading.append(node.contents());
    node.replaceWith(heading);
  });
  // 目录只依赖已有锚点：清洗器已把标题 id 统一加上 article- 前缀。
  const headings: ArticleHeading[] = [];
  $('h1[id], h2[id], h3[id], h4[id]').each((_, element) => {
    const node = $(element);
    headings.push({
      id: node.attr('id')!,
      text: node.text().trim(),
      level: Number(element.tagName.slice(1)),
    });
  });
  return { html: $.html(), features, headings };
}
