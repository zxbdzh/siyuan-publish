import { load } from 'cheerio';
import katex from 'katex';

/**
 * 把思源导出的公式节点换成 KaTeX 输出。
 * 失败时保留源码并标记 math-error，不阻断整篇正文。
 */
export function renderMath(html: string): string {
  // 没有公式时不做 DOM 解析，多数文章不需要承担这份开销。
  if (!html.includes('data-type="inline-math"') && !html.includes('data-type="NodeMathBlock"')) return html;
  const $ = load(html, {}, false);

  const render = (node: ReturnType<typeof $>, source: string, displayMode: boolean) => {
    node.attr('data-math-source', source);
    try {
      node.html(katex.renderToString(source, {
        displayMode, throwOnError: true, output: 'html', strict: 'ignore',
      }));
      node.addClass('math-rendered');
    } catch {
      // 坏公式显示原始 LaTeX，方便作者回编辑器修正。
      node.text(source).addClass('math-error');
    }
  };

  $('[data-type="inline-math"]').each((_, element) => {
    const node = $(element);
    render(node, node.attr('data-content') ?? '', false);
  });
  // 公式块原本只有空白占位，整块替换为 KaTeX 的 display 模式输出。
  $('[data-type="NodeMathBlock"]').each((_, element) => {
    const node = $(element);
    render(node, node.attr('data-content') ?? '', true);
  });
  return $.html();
}
