import { expect, it } from 'vitest';
import { rewriteDocumentLinks } from '../src/publish/html-link-rewriter.js';

const imageHash = 'a'.repeat(64);
const attachmentHash = 'b'.repeat(64);

it('只改写当前文档已入库的图片和附件，保留中文文件名', () => {
  const output = rewriteDocumentLinks([
    '<img src="./assets/分组/示例%20图.png" alt="插图">',
    '<a href="assets/说明%23一.pdf">附件</a>',
    '<img src="assets/丢失.png" alt="缺图">',
    '<a href="assets/未上传.pdf">未上传</a>',
  ].join(''), [
    { path: 'assets/分组/示例 图.png', hash: imageHash },
    { path: 'assets/说明#一.pdf', hash: attachmentHash },
  ]);

  expect(output).toBe([
    `<img src="/assets/${imageHash}/%E7%A4%BA%E4%BE%8B%20%E5%9B%BE.png" alt="插图">`,
    `<a href="/assets/${attachmentHash}/%E8%AF%B4%E6%98%8E%23%E4%B8%80.pdf">附件</a>`,
    '<img alt="缺图">',
    '<a>未上传</a>',
  ].join(''));
});

it('思源文档链接和块引用保留文字及行内格式，访客无法点击', () => {
  const output = rewriteDocumentLinks([
    '<a href="siyuan://blocks/20261203120000-abcdefg"><strong>文档 &amp; 示例</strong></a>',
    '<span data-type="block-ref" data-id="20261203120000-abcdefg">导出块引用</span>',
    '<a data-type="block-ref" data-ref-id="20261203120000-bcdefgh" href="https://example.test/">块引用</a>',
  ].join(''), []);

  expect(output).toBe([
    '<span class="ref-unavailable" data-ref-id="20261203120000-abcdefg"><strong>文档 &amp; 示例</strong></span>',
    '<span data-type="block-ref" data-ref-id="20261203120000-abcdefg" class="ref-unavailable">导出块引用</span>',
    '<span data-type="block-ref" data-ref-id="20261203120000-bcdefgh" class="ref-unavailable">块引用</span>',
  ].join(''));
});

it('普通外链用新窗口打开，文内锚点仍在本页跳转', () => {
  const output = rewriteDocumentLinks([
    '<a href="HTTPS://example.test/" target="_self">网页</a>',
    '<a href="http://example.test/">旧网页</a>',
    '<a href="mailto:hello@example.test">邮件</a>',
    '<a href="#简介">跳转</a><h2 id="简介">简介</h2>',
    '<a href="custom:example">未知协议</a><a href="//example.test/">无协议外链</a>',
  ].join(''), []);

  expect(output).toBe([
    '<a href="HTTPS://example.test/" target="_blank" rel="noopener noreferrer">网页</a>',
    '<a href="http://example.test/" target="_blank" rel="noopener noreferrer">旧网页</a>',
    '<a href="mailto:hello@example.test" target="_blank" rel="noopener noreferrer">邮件</a>',
    '<a href="#article-简介">跳转</a><h2 id="article-简介">简介</h2>',
    '<a>未知协议</a><a>无协议外链</a>',
  ].join(''));
});

it('按正文公开规则隐藏标签，保留周围正文', () => {
  expect(rewriteDocumentLinks(
    '<p>前文 <span data-type="strong tag">私有标签</span><a data-type="tag" href="/tags/private">另一标签</a> 后文</p>',
    [],
  )).toBe('<p>前文  后文</p>');
});

it('缺失或格式无效的资源降级，原始 HTML 不能指定站内路由', () => {
  const output = rewriteDocumentLinks([
    '<a href="/p/example">站内地址</a><img src="other.png" alt="未声明">',
    '<a href="assets/分组%2F说明.pdf">目录格式无效</a><img src="assets/未完成%" alt="无效地址">',
    '<a href="assets/未入库.pdf">未入库</a>',
    '<script>示例</script><p onclick="example">正文</p>',
  ].join(''), [
    { path: 'assets/分组/说明.pdf', hash: attachmentHash },
    { path: 'assets/未入库.pdf', hash: 'unregistered' },
  ]);

  expect(output).toBe('<a>站内地址</a><img alt="未声明"><a>目录格式无效</a><img alt="无效地址"><a>未入库</a><p>正文</p>');
});

it('嵌入占位只匹配已声明的 HTML 附件并生成沙箱 iframe，普通 iframe 仍删除', () => {
  const output = rewriteDocumentLinks([
    '<div data-syp-html-block="assets%2Fdemo.html" style="height: 320px"></div>',
    '<div data-syp-html-block="embeds%2F20261203120000-abcdefg.html"></div>',
    '<div data-syp-html-block="https%3A%2F%2Fevil.test%2Fa.html"></div>',
    '<div data-syp-html-block="assets%2Fmissing.html"></div>',
    '<iframe src="https://evil.test/"></iframe>',
  ].join(''), [
    { path: 'assets/demo.html', hash: attachmentHash },
    { path: 'assets/other.html', hash: imageHash },
  ]);

  expect(output).toBe(`<iframe class="syp-html-block" src="/assets/${attachmentHash}/demo.html?embed=1" sandbox="allow-scripts" referrerpolicy="no-referrer" loading="lazy" style="height:320px"></iframe>`);
});
