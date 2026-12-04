import { load } from 'cheerio';

export function blogBodyMetadata(html: string) {
  const $ = load(html, {}, false);
  const plainText = (text: string) => text.replace(/[​-‍﻿]/g, '').replace(/\s+/g, ' ').trim();
  // 思源段落也会导出为 div；空段和已经过滤掉的标签不能成为摘要。
  const firstParagraph = $('p, [data-type="NodeParagraph"], div.p').toArray()
    .map((element) => plainText($(element).text())).find(Boolean);
  return {
    // 无文字的图片、图表和分隔线仍然是正文，空编辑器占位则只是目录。
    hasBody: Number(Boolean(plainText($.root().text()) || $('img[src], hr, [data-content]:not([data-content=""])').length)),
    autoSummary: firstParagraph ? [...firstParagraph].slice(0, 160).join('') + ([...firstParagraph].length > 160 ? '…' : '') : null,
  };
}
