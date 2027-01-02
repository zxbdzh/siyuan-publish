import { load } from 'cheerio';

export function blogBodyMetadata(html: string) {
  const $ = load(html, {}, false);
  const plainText = (text: string) => text.replace(/[​-‍﻿]/g, '').replace(/\s+/g, ' ').trim();
  const bodyText = plainText($.root().text());
  // 思源段落也会导出为 div；空段和已经过滤掉的标签不能成为摘要。
  const firstParagraph = $('p, [data-type="NodeParagraph"], div.p').toArray()
    .map((element) => plainText($(element).text())).find(Boolean);
  return {
    // 无文字的图片、图表和分隔线仍然是正文，空编辑器占位则只是目录。
    hasBody: Number(Boolean(bodyText || $('img[src], hr, [data-content]:not([data-content=""]), iframe.syp-html-block[src]').length)),
    autoSummary: firstParagraph ? [...firstParagraph].slice(0, 160).join('') + ([...firstParagraph].length > 160 ? '…' : '') : null,
    // 搜索索引与短词 LIKE 兜底都读这份纯文本，避免每次查询再从 HTML 里剥标签。
    text: bodyText,
  };
}
