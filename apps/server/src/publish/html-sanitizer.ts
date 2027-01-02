import sanitizeHtml from 'sanitize-html';
import { documentIdSchema } from '@siyuan-publish/shared';

// 编辑器控件连同子内容丢弃；列表序号、任务标记和代码语言标签要留给阅读页。
const editorClasses = /^(?:protyle-attr|protyle-icons|protyle-action__(?!language$)[-\w]+)$/;
const heading = /^h[1-6]$/;
const anchor = /^[\p{L}\p{N}_-]{1,128}$/u;
const blockLink = /^siyuan:\/\/blocks\/\d{14}-[a-z0-9]{7}$/;

const anchorPrefix = 'article-';

function prefixedId(id: string): string | undefined {
  const value = id.startsWith(anchorPrefix) ? id.slice(anchorPrefix.length) : id;
  return anchor.test(value) ? `${anchorPrefix}${value}` : undefined;
}

// 思源导出会用内联样式表达对齐、图片宽度和主题色；只拦能执行脚本或越权加载的写法。
const unsafeStyle = /expression\s*\(|javascript\s*:|behavior\s*:|-moz-binding|@import/i;

function cleanStyle(style: string): string | undefined {
  const value = style.trim();
  return value && !unsafeStyle.test(value) ? value : undefined;
}

/** 清洗后的正文仍需改写资源和引用地址，才能交给阅读页。 */
export function sanitizeDocumentHtml(html: string): string {
  const pdfOutlineAnchors = new WeakSet<object>();
  return sanitizeHtml(html, {
    allowedTags: [
      'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li',
      'blockquote', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'pre', 'code',
      'hr', 'br', 'img', 'a', 'strong', 'em', 'b', 'i', 's', 'u', 'sup', 'sub', 'mark',
    ],
    allowedAttributes: {
      '*': ['class', 'style', 'data-node-id', 'data-type', 'data-subtype', 'data-content', 'data-task',
        'data-language', 'data-ref-id'],
      div: ['data-syp-html-block'],
      h1: ['id'], h2: ['id'], h3: ['id'], h4: ['id'], h5: ['id'], h6: ['id'],
      a: ['href', 'title'], img: ['src', 'alt', 'title', 'width', 'height'],
      td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan', 'scope'], ol: ['start'],
    },
    allowedSchemes: ['http', 'https'],
    allowedSchemesByTag: { a: ['http', 'https', 'mailto', 'siyuan'] },
    allowProtocolRelative: false,
    // 编辑器控件与非正文容器连同子内容丢弃，普通未知标签则保留文字。
    nonTextTags: ['script', 'style', 'textarea', 'option', 'xmp', 'noscript', 'iframe',
      'object', 'embed', 'form', 'input', 'button', 'select', 'svg', 'math', 'template'],
    exclusiveFilter: (frame) => {
      if (pdfOutlineAnchors.has(frame.attribs) && !frame.text.trim() && frame.mediaChildren.length === 0) return true;
      return frame.attribs.class?.split(/\s+/).some((name) => editorClasses.test(name)) ?? false;
    },
    transformTags: {
      '*': (tagName, attribs) => {
        if (attribs.style !== undefined) {
          const style = cleanStyle(attribs.style);
          if (style) attribs.style = style;
          else delete attribs.style;
        }
        // 官方导出把块引用目标放在 data-id，统一为发布正文使用的字段。
        if (attribs['data-type']?.split(/\s+/).includes('block-ref')) {
          const id = documentIdSchema.safeParse(attribs['data-ref-id'] ?? attribs['data-id']);
          if (id.success) attribs['data-ref-id'] = id.data;
          else delete attribs['data-ref-id'];
        }
        if (heading.test(tagName) && attribs.id) {
          const id = prefixedId(attribs.id);
          if (id) attribs.id = id;
          else delete attribs.id;
        }
        if (tagName === 'a' && attribs.href) {
          // 统一浏览器会忽略的换行、制表符和两端空白，再判断文内地址类型。
          const href = attribs.href.replace(/[\t\r\n]/g, '').trim();
          // 记录思源的 PDF 目录占位链接，协议被清洗掉后就无法与普通空链接区分。
          if (/^pdf-outline:\/\//i.test(href)) pdfOutlineAnchors.add(attribs);
          if (/^siyuan:/i.test(href)) {
            // 只保留下一阶段能够解析的思源块引用。
            if (blockLink.test(href)) attribs.href = href;
            else delete attribs.href;
          } else if (href.startsWith('#')) {
            const id = prefixedId(href.slice(1));
            if (id) attribs.href = `#${id}`;
          }
        }
        return { tagName, attribs };
      },
    },
  });
}
