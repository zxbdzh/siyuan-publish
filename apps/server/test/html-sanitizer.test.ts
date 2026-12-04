import { describe, expect, it } from 'vitest';
import { sanitizeDocumentHtml } from '../src/publish/html-sanitizer.js';

describe('思源正文清洗', () => {
  it('保留块结构、引用、表格和代码文字', () => {
    const input = '<div class="p" data-node-id="20261203120000-abcdefg" data-type="NodeParagraph"><p>正文 <span data-type="block-ref" data-ref-id="20261203120000-bcdefgh">引用</span></p></div><table><tbody><tr><td colspan="2">表格</td></tr></tbody></table><pre><code data-language="html">&lt;div&gt;示例&lt;/div&gt;</code></pre>';
    expect(sanitizeDocumentHtml(input)).toBe(input);
  });

  it('移除编辑器工具栏且保留正文', () => {
    expect(sanitizeDocumentHtml('<div class="p" contenteditable="true" spellcheck="false" draggable="true"><div class="protyle-attr">属性栏</div><span class="protyle-action__drag">拖动</span><svg><use xlink:href="#iconCopy"></use></svg><p>正文</p></div>')).toBe('<div class="p"><p>正文</p></div>');
  });

  it('清除非正文元素和不允许的属性', () => {
    expect(sanitizeDocumentHtml('<script>example</script><style>p { color: red }</style><iframe>预览</iframe><form><input><button>提交</button></form><p style="color:red" onclick="example" data-private="hidden">正文</p>')).toBe('<p style="color:red">正文</p>');
  });

  it('保留对齐和尺寸等内联样式，拦掉能执行脚本或越权加载的写法', () => {
    expect(sanitizeDocumentHtml('<p style="text-align:center;color:red" onclick="x">正文</p>'))
      .toBe('<p style="text-align:center;color:red">正文</p>');
    expect(sanitizeDocumentHtml('<p style="behavior:url(x);color:red">正文</p>')).toBe('<p>正文</p>');
    expect(sanitizeDocumentHtml('<p style="width:expression(alert(1))">正文</p>')).toBe('<p>正文</p>');
    expect(sanitizeDocumentHtml('<p style="background:url(javascript:alert(1))">正文</p>')).toBe('<p>正文</p>');
  });

  it('保留后续改写需要的资源和引用地址，只接受允许的链接类型', () => {
    expect(sanitizeDocumentHtml('<a href="https://example.test/">外链</a><a href="siyuan://blocks/20261203120000-abcdefg">引用</a><a href="unknown:example">未知链接</a><img src="assets/picture.png" alt="图片">')).toBe('<a href="https://example.test/">外链</a><a href="siyuan://blocks/20261203120000-abcdefg">引用</a><a>未知链接</a><img src="assets/picture.png" alt="图片" />');
  });

  it('去掉 PDF 目录空锚点并保留标题内容和有效链接', () => {
    const input = '<div class="h2" data-type="NodeHeading"><div spellcheck="false">'
      + '<a href="pdf-outline://20261128153752-abcdefg"> </a>① 线性一致'
      + ' <a href="https://example.test/">来源</a></div></div>'
      + '<p><a href="pdf-outline://20261128153752-abcdefg">目录说明</a></p>';
    expect(sanitizeDocumentHtml(input)).toBe('<div class="h2" data-type="NodeHeading"><div>① 线性一致'
      + ' <a href="https://example.test/">来源</a></div></div><p><a>目录说明</a></p>');
  });

  it('保留数据库块导出的表格快照', () => {
    // 内核 preview 导出的数据库块是 NodeTable 表格；清洗只需保留结构与单元格文本。
    const output = sanitizeDocumentHtml('<div data-node-id="20261204070113-xw1l9rx" data-type="NodeTable" class="table" colgroup="||">'
      + '<div contenteditable="false"><table contenteditable="false"><thead><tr>'
      + '<th style="white-space: nowrap;">名称</th><th style="white-space: nowrap;">数量</th></tr></thead>'
      + '<tbody><tr><td>第一行</td><td>42</td></tr><tr><td>第二行</td><td></td></tr></tbody></table></div></div>');
    expect(output).toContain('data-type="NodeTable"');
    expect(output).toContain('class="table"');
    // sanitize-html 会把内联样式规范化为无空格写法。
    expect(output).toContain('<th style="white-space:nowrap">名称</th>');
    expect(output).toContain('<td>第一行</td><td>42</td>');
    expect(output.match(/<tr>/g)).toHaveLength(3);
  });

  it('保留列表序号、任务标记与代码语言标签', () => {
    const output = sanitizeDocumentHtml('<div class="li protyle-task--done" data-subtype="t" data-type="NodeListItem">'
      + '<div class="protyle-action protyle-action--task" data-task="X" contenteditable="false"><svg><use xlink:href="#iconCheck"></use></svg></div>'
      + '<div class="p"><div>已完成</div></div></div>'
      + '<div class="protyle-action"><span class="protyle-action__language">javascript</span>'
      + '<span class="protyle-action__copy"><svg></svg></span></div>'
      + '<div class="protyle-attr">属性栏</div>');
    expect(output).toContain('class="protyle-action protyle-action--task" data-task="X"');
    expect(output).toContain('protyle-task--done');
    expect(output).toContain('>javascript<');
    expect(output).not.toContain('protyle-action__copy');
    expect(output).not.toContain('protyle-attr');
  });

  it('标题和文内跳转使用同一个前缀，其他元素不保留 id', () => {
    const output = sanitizeDocumentHtml('<a href=" #章节 ">跳转</a><h2 id="章节">标题</h2><p id="editor">正文</p>');
    expect(output).toBe('<a href="#article-章节">跳转</a><h2 id="article-章节">标题</h2><p>正文</p>');
    expect(sanitizeDocumentHtml(output)).toBe(output);
  });
});
