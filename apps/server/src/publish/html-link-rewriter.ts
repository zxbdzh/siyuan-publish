import { load } from 'cheerio';
import { isSafeRelativePath, sha256HexSchema, type AssetRef } from '@siyuan-publish/shared';
import { sanitizeDocumentHtml } from './html-sanitizer.js';

function resourcePath(address: string): string | undefined {
  const [path = ''] = address.replace(/^\.\//, '').split(/[?#]/, 1);
  try {
    // 按路径段解码，URL 转义不能改变资源的目录结构。
    const segments = path.split('/').map(decodeURIComponent);
    if (segments.some((segment) => segment.includes('/'))) return undefined;
    const decoded = segments.join('/');
    return isSafeRelativePath(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/** 资源列表必须来自当前文档已校验并保存的资源。 */
export function rewriteDocumentLinks(html: string, assets: readonly Pick<AssetRef, 'path' | 'hash'>[]): string {
  const resources = new Map(assets.map(({ path, hash }) => [path, hash]));
  const $ = load(sanitizeDocumentHtml(html), {}, false);

  // M1 没有标签公开配置，按 D40 隐藏正文中的标签。
  $('[data-type~="tag"]').remove();

  // 嵌入占位只接受本篇已上传且存在的 .html 附件，拒绝外部地址或未声明路径。
  $('div[data-syp-html-block]').each((_, element) => {
    const node = $(element);
    let path = '';
    try { path = decodeURIComponent(node.attr('data-syp-html-block') ?? ''); } catch { path = ''; }
    const hash = sha256HexSchema.safeParse(path.toLowerCase().endsWith('.html') ? resources.get(path) : undefined);
    if (!hash.success) {
      node.remove();
      return;
    }
    const filename = path.slice(path.lastIndexOf('/') + 1);
    const frame = $('<iframe></iframe>').attr({
      class: 'syp-html-block',
      src: `/assets/${hash.data}/${encodeURIComponent(filename)}?embed=1`,
      sandbox: 'allow-scripts',
      referrerpolicy: 'no-referrer',
      loading: 'lazy',
    });
    const style = node.attr('style');
    if (style) frame.attr('style', style);
    node.replaceWith(frame);
  });

  // 仅链接分享不可自动发现，思源引用保留原文。
  const blockRefs = '[data-type~="block-ref"]';
  $(`a[href^="siyuan:"], ${blockRefs}, ${blockRefs} a, a:has(${blockRefs})`).each((_, element) => {
    const node = $(element).addClass('ref-unavailable');
    // 链接不再可点，但目标 ID 要留给反链和块引用悬浮预览。
    const target = node.attr('data-ref-id')
      ?? /^siyuan:\/\/blocks\/([A-Za-z0-9_-]{1,64})$/.exec(node.attr('href') ?? '')?.[1];
    if (target) node.attr('data-ref-id', target);
    if (element.name === 'a') {
      node.removeAttr('href');
      // 移动已经清洗的节点，保留行内格式和块引用属性。
      node.replaceWith($('<span>').attr(node.attr() ?? {}).append(node.contents()));
    }
  });

  $('img[src], a[href]').each((_, element) => {
    const node = $(element);
    const attribute = element.name === 'img' ? 'src' : 'href';
    const address = (node.attr(attribute) ?? '').replace(/[\t\r\n]/g, '').trim();
    if (!/^(?:\.\/)?assets\//.test(address)) {
      if (attribute === 'href' && address.startsWith('#')) return;
      // 站内地址由发布服务生成，正文提供的其他相对地址无效。
      const external = attribute === 'href' ? /^(?:https?:\/\/|mailto:)/i : /^https?:\/\//i;
      if (!external.test(address) || !URL.canParse(address)) {
        node.removeAttr(attribute);
        return;
      }
      node.attr(attribute, address);
      if (attribute === 'href') node.attr({ target: '_blank', rel: 'noopener noreferrer' });
      return;
    }
    const path = resourcePath(address);
    const hash = sha256HexSchema.safeParse(path && resources.get(path));
    if (!path || !hash.success) {
      node.removeAttr(attribute);
      return;
    }
    const filename = path.slice(path.lastIndexOf('/') + 1);
    node.attr(attribute, `/assets/${hash.data}/${encodeURIComponent(filename)}`);
  });
  return $.html();
}
