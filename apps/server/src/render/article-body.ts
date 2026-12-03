import { load } from 'cheerio';

/**
 * 把清洗后的正文整理成阅读结构：表格可横向滚动，附件地址补上访问凭据。
 * 分享页需要凭据；博客文章的资源按文章授权，不需要 query。
 */
export function prepareArticleHtml(html: string, options: { share?: string } = {}): string {
  const $ = load(html, {}, false);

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
  return $.html();
}
