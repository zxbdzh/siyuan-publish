import { expect, it, vi } from 'vitest';
import { exportDocument, freezeDocument, exportSelectedShareDocuments } from '../src/siyuan-document.js';

const documentId = '20261203120000-abcdefg';
const notebookId = '20261203110000-hijklmn';
const parentId = '20261203113000-opqrstu';
const hpath = '/父文档/A & B <示例> &amp;';
const content = '<p>正文 &amp; 示例</p>';

function kernel(html = content, preview: Record<string, unknown> = {}, readAsset?: typeof fetch, children: unknown[] = []) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.startsWith('/assets/') && readAsset) return readAsset(input, init);
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body));
    if (url === '/api/file/getFile') return Response.json({ ID: documentId, Type: 'NodeDocument', Children: children });
    expect(body.id).toBe(documentId);
    const success = (data: unknown) => Response.json({ code: 0, msg: '', data });
    switch (url) {
      case '/api/export/exportPreviewHTML':
        expect(body).toMatchObject({ addTitle: false, merge: false, keepJSEmbed: false });
        return success({ id: documentId, name: 'A & B 示例', type: 'NodeDocument', content: html,
          attrs: { title: 'A & B <示例> &amp;', updated: '20261203123456' }, ...preview });
      case '/api/filetree/getHPathByID': return success(hpath);
      case '/api/filetree/getPathByID': return success({ notebook: notebookId, path: `/${parentId}/${documentId}.sy` });
      default: throw new Error(`意外的合成请求 ${url}`);
    }
  });
}

it('一次导出分成分享与博客，题头图不进入分享，附件同路径变化也不能沿用确认', async () => {
  let bytes = 'old';
  const transport = kernel(content, { attrs: { 'title-img': 'background-image: url("assets/cover.png")', tags: '博客' } },
    async () => new Response(bytes, { headers: { 'content-type': 'image/png' } }));
  const frozen = await freezeDocument(documentId, notebookId, transport, true, '无标题');
  expect(frozen.blog.titleImage).toBe('assets/cover.png');
  expect(frozen.share.assets).toHaveLength(0);
  expect(frozen.share.tags).toBeUndefined();
  expect(await frozen.unchanged()).toBe(true);
  bytes = 'new';
  expect(await frozen.unchanged()).toBe(false);
  expect(transport.mock.calls.filter(([path]) => path === '/api/export/exportPreviewHTML')).toHaveLength(1);
});
it('从根文档导出纯文本标题、正文和本地 IAL 更新时间', async () => {
  const transport = kernel();
  await expect(exportDocument(documentId, notebookId, transport)).resolves.toEqual({
    documentId, notebookId, title: 'A & B <示例> &amp;', hpath,
    sourceUpdatedAt: new Date(2026, 11, 3, 12, 34, 56).getTime(), html: content, assets: [],
  });
  expect(transport.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
    '/api/export/exportPreviewHTML', '/api/filetree/getHPathByID', '/api/filetree/getPathByID',
  ]));
  for (const [url, init] of transport.mock.calls) {
    expect(String(url)).toMatch(/^\/api\//);
    expect(init).toMatchObject({ mode: 'same-origin', credentials: 'same-origin', redirect: 'error' });
  }
});

it('HTML 块和 iframe 块按块 ID 转为嵌入附件占位，不误收链接查询串', async () => {
  const htmlBlockId = '20261203120100-aaaaaaa';
  const frameBlockId = '20261203120200-bbbbbbb';
  const frameHtml = '<!doctype html><script>let n = 1;</script><p>互动组件</p>';
  const exportHtml = [
    `<div data-node-id="${htmlBlockId}" data-type="NodeHTMLBlock" class="render-node"><protyle-html></protyle-html></div>`,
    `<div data-node-id="${frameBlockId}" class="p"><div class="protyle-attr"></div><p><a href="assets/demo.html?iframe=true">assets/demo.html?iframe=true</a></p></div>`,
  ].join('');
  const children = [
    { ID: htmlBlockId, Type: 'NodeHTMLBlock', Data: frameHtml, Properties: { style: 'height: 300px; position: fixed' } },
    { ID: frameBlockId, Type: 'NodeIFrame',
      Data: '<iframe src="assets/demo.html?iframe=true"></iframe>',
      Properties: { style: 'width: 100%; height: 480px' } },
  ];
  const readAsset = vi.fn<typeof fetch>(async () =>
    new Response('<p>磁盘互动文件</p>', { headers: { 'content-type': 'application/octet-stream' } }));
  const result = await exportDocument(documentId, notebookId, kernel(exportHtml, {}, readAsset, children));

  expect(result.html).toContain(`data-syp-html-block="embeds%2F${htmlBlockId}.html"`);
  expect(result.html).toContain('style="height: 300px"');
  expect(result.html).not.toContain('position: fixed');
  expect(result.html).toContain('data-syp-html-block="assets%2Fdemo.html"');
  expect(result.html).toContain('style="width: 100%;height: 480px"');
  expect(result.html).not.toContain('<a ');
  expect(result.assets.map((asset) => asset.path).sort()).toEqual([`embeds/${htmlBlockId}.html`, 'assets/demo.html'].sort());
  const inlineAsset = result.assets.find((asset) => asset.path.startsWith('embeds/'))!;
  expect(await inlineAsset.blob.text()).toBe(frameHtml);
  expect(inlineAsset.blob.type).toBe('text/html');
  expect(readAsset).toHaveBeenCalledTimes(1);
});

it('普通附件链接即使指向 .html 也不会被当作嵌入 iframe', async () => {
  const html = '<p><a href="assets/manual.html">普通下载</a></p>';
  const readAsset = vi.fn<typeof fetch>(async () => new Response('普通文件'));
  const result = await exportDocument(documentId, notebookId, kernel(html, {}, readAsset));
  expect(result.html).toContain('href="assets/manual.html"');
  expect(result.html).not.toContain('data-syp-html-block');
  expect(result.assets).toHaveLength(1);
});

it('只读取正文引用的本地附件，并为服务端保留可解码的相对地址', async () => {
  const html = '<IMG SRC="/assets/组/一%20张%23图.png" alt="插图">' +
    '<a href="./assets/说明%25&amp;表.pdf#page=2">附件 &amp; 文本</a>' +
    '<img src="assets/%E7%BB%84/一%20张%23图.png">' +
    '<img src="https://example.test/assets/out.png" srcset="assets/ignore.png 2x">' +
    '<!-- <img src="assets/comment.png"> --><template><img src="assets/template.png"></template>' +
    '<div class="protyle-action"><img src="assets/editor.png"></div>' +
    '<a href="//example.test/assets/out.pdf">外链</a><p>&lt;img src="assets/text.png"&gt;</p>' +
    '<img src="assets/../private.png"><img src="assets/%2E%2E/private.png">' +
    '<img src="assets/a%2Fb.png"><img src="assets/a%5Cb.png"><img src="assets/坏%.png">';
  const read = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), 'https://siyuan.test');
    expect(init).toMatchObject({ method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error' });
    expect(url.searchParams.get('download')).toBe('true');
    const path = decodeURI(url.pathname);
    switch (url.searchParams.get('dataPath')) {
      case 'assets/组/一 张#图.png':
        expect(path).toBe('/assets/组/一 张%23图.png');
        return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/png' } });
      case 'assets/说明%&表.pdf': return new Response(null, { status: 404 });
      case `${notebookId}/${parentId}/assets/说明%&表.pdf`:
        return new Response('PDF', { headers: { 'content-type': 'application/pdf; charset=utf-8' } });
      default: throw new Error(`不应读取 ${input}`);
    }
  });
  const result = await exportDocument(documentId, notebookId, kernel(html, {}, read));
  expect(result.assets.map(({ path, blob }) => [path, blob.type, blob.size])).toEqual([
    ['assets/组/一 张#图.png', 'image/png', 2], ['assets/说明%&表.pdf', 'application/pdf', 3],
  ]);
  expect(new Uint8Array(await result.assets[0]!.blob.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
  expect(result.html).toContain('src="assets/%E7%BB%84/%E4%B8%80%20%E5%BC%A0%23%E5%9B%BE.png"');
  expect(result.html).toContain('href="assets/%E8%AF%B4%E6%98%8E%25%26%E8%A1%A8.pdf"');
  expect(result.html).toContain('附件 &amp; 文本');
  expect(result.html).toContain('https://example.test/assets/out.png');
  expect(read).toHaveBeenCalledTimes(3);
});

it('附件数量超限时，在发送任何附件请求前失败', async () => {
  const html = Array.from({ length: 100 }, (_, i) => `<img src="assets/${i}.png">`).join('');
  const read = vi.fn<typeof fetch>(async () => new Response('图片'));
  await expect(exportDocument(documentId, notebookId, kernel(html, {}, read))).rejects.toThrow('附件数量');
  expect(read).not.toHaveBeenCalled();
});

const mib = 1024 * 1024;

it('附件超限时取消响应，Content-Length 缺失或偏小也受实际字节数限制', async () => {
  for (const length of [String(64 * mib + 1), '4', undefined]) {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(64 * mib + 1)); },
      cancel,
    }), { headers: length ? { 'content-length': length } : undefined });
    const read = vi.fn<typeof fetch>(async () => response);
    await expect(exportDocument(documentId, notebookId, kernel('<img src="assets/big.png">', {}, read)))
      .rejects.toThrow('附件大小');
    expect(cancel).toHaveBeenCalledOnce();
  }
});

it('累计超限后停止读取后续附件', async () => {
  // 12 × 17 MiB = 204 MiB，第 12 个附件越过 200 MiB 上限后不该再读第 13 个。
  const html = Array.from({ length: 13 }, (_, i) => `<img src="assets/${i}.png">`).join('');
  const read = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(17 * mib)); controller.close(); },
  })));
  await expect(exportDocument(documentId, notebookId, kernel(html, {}, read))).rejects.toThrow('总大小');
  expect(read).toHaveBeenCalledTimes(12);
});

it('博客与其他分享共用 200 MiB 的正文与附件总量上限', async () => {
  const chunk = new Uint8Array(17 * mib);
  const withAssets = (count: number) => kernel(
    Array.from({ length: count }, (_, index) => `<img src="assets/${index}.png">`).join(''),
    {},
    vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(chunk); controller.close(); },
    }))),
  );
  await expect(exportDocument(documentId, notebookId, withAssets(3), true)).resolves.toMatchObject({
    assets: [0, 1, 2].map((index) => ({ path: `assets/${index}.png`, blob: expect.objectContaining({ size: 17 * mib }) })),
  });
  // 12 × 17 MiB = 204 MiB，刚过 200 MiB 上限。
  await expect(exportDocument(documentId, notebookId, withAssets(12), true)).rejects.toMatchObject({
    message: '思源正文与附件总大小超过 200 MiB。',
    params: { limit: 200 },
  });
});

it('把文档属性里的题头图并入附件并记录路径', async () => {
  const read = vi.fn<typeof fetch>(async () => new Response('img'));
  const transport = kernel(content, { attrs: { title: '标题', updated: '20261203123456',
    'title-img': 'background-image:url("assets/cover.png")' } }, read);
  await expect(exportDocument(documentId, notebookId, transport, true)).resolves.toMatchObject({
    titleImage: 'assets/cover.png',
    assets: [{ path: 'assets/cover.png' }],
  });
});

it.each([
  'background-image:url("https://example.test/cover.png")',
  'background-image:url("assets/cover.png?box=20261203110000-zzzzzzz")',
  'background-color:#fff',
  '',
])('题头图不是本篇附件时 %s 不记路径', async (titleImg) => {
  const read = vi.fn<typeof fetch>();
  const transport = kernel(content, { attrs: { title: '标题', updated: '20261203123456', 'title-img': titleImg } }, read);
  await expect(exportDocument(documentId, notebookId, transport, true)).resolves.toMatchObject({ assets: [] });
  expect(read).not.toHaveBeenCalled();
});

it('解析正文前拒绝过大的思源预览响应', async () => {
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({ cancel }), { headers: { 'content-length': String(21 * mib) } });
  const transport = kernel();
  const oversized: typeof fetch = (input, init) => String(input) === '/api/export/exportPreviewHTML'
    ? Promise.resolve(response) : transport(input, init);
  await expect(exportDocument(documentId, notebookId, oversized)).rejects.toThrow('预览响应');
  expect(cancel).toHaveBeenCalledOnce();
});

it('解析前限制 HTML 节点数量，避免短标签堆积消耗过多内存', async () => {
  const read = vi.fn<typeof fetch>();
  await expect(exportDocument(documentId, notebookId, kernel('<p>'.repeat(100_001), {}, read)))
    .rejects.toThrow('正文结构');
  expect(read).not.toHaveBeenCalled();
});

it.each([undefined, '20260230123456', 'not-a-date'])('缺失或无效的更新时间 %s 以 0 表示', async (updated) => {
  await expect(exportDocument(documentId, notebookId, kernel('', { attrs: { updated } })))
    .resolves.toMatchObject({ sourceUpdatedAt: 0, title: 'A & B <示例> &amp;', html: '', assets: [] });
});

it('根文档或笔记本不匹配、内核返回错误时不读取正文附件', async () => {
  const wrongBook = kernel();
  await expect(exportDocument(documentId, parentId, wrongBook)).rejects.toThrow('笔记本不匹配');
  expect(wrongBook.mock.calls.map(([url]) => url)).toEqual(['/api/filetree/getPathByID']);
  await expect(exportDocument(documentId, notebookId, kernel(content, { type: 'NodeParagraph' })))
    .rejects.toThrow('根文档预览');
  const transport = kernel();
  const failed: typeof fetch = (input, init) => String(input) === '/api/export/exportPreviewHTML'
    ? Promise.resolve(Response.json({ code: -1, msg: '导出失败', data: null })) : transport(input, init);
  await expect(exportDocument(documentId, notebookId, failed)).rejects.toThrow('未能导出文档');
});

it('按当前笔记本读取显式 box 附件，隔离其他 box 并补齐未知 MIME', async () => {
  const backing = Buffer.from([0, 1, 9]);
  const read = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input), 'https://siyuan.test');
    expect(url.pathname).toBe('/assets/file.bin');
    expect(url.searchParams.get('box')).toBe(notebookId);
    expect(url.searchParams.get('dataPath')).toBeNull();
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(backing.subarray(1, 2)); controller.close(); },
    }));
  });
  const result = await exportDocument(documentId, notebookId, kernel(
    `<a href="assets/file.bin?box=${parentId}">其他笔记本</a><a href="assets/file.bin?box=${notebookId}">本笔记本</a>`, {}, read));
  expect(result.html).not.toMatch(/href[^>]*>其他笔记本/);
  expect(result.html).toContain('href="assets/file.bin">本笔记本');
  expect(result.assets[0]?.blob.type).toBe('application/octet-stream');
  expect(new Uint8Array(await result.assets[0]!.blob.arrayBuffer())).toEqual(new Uint8Array([1]));
  expect(read).toHaveBeenCalledOnce();
});

it('找不到本篇引用的附件时报告失败，避免发布缺图的版本', async () => {
  const read = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }));
  await expect(exportDocument(documentId, notebookId, kernel('<img src="assets/missing.png">', {}, read)))
    .rejects.toThrow('附件不存在');
  expect(read.mock.calls.every(([input]) => new URL(String(input), 'https://siyuan.test').searchParams.has('dataPath')))
    .toBe(true);
});

it('按清单顺序精确导出旧成员，不扫描新增子文档；主文档在中段仍保留正确顺序', async () => {
  const sibling = '20261203114000-qrstuvw';
  const secondChild = '20261203114500-rstuvwx';
  const newChild = '20261203115000-abcdefg';
  const members = [
    { documentId: sibling, title: '旧成员' },
    { documentId, title: '主文档' },
    { documentId: secondChild, title: '另一旧成员' },
  ];
  const transport = selectedKernel({
    [sibling]: { parentId: `${parentId}/${documentId}`, title: '旧成员' },
    [documentId]: { parentId, title: '主文档' },
    [secondChild]: { parentId: `${parentId}/${documentId}`, title: '另一旧成员' },
    [newChild]: { parentId: `${parentId}/${documentId}`, title: '新子文档' },
  });
  const result = await exportSelectedShareDocuments(documentId, notebookId, members, true, transport, '无标题', vi.fn(), vi.fn());
  expect(result?.sources.map(({ documentId: id, siblingOrder }) => [id, siblingOrder]))
    .toEqual([[sibling, 0], [documentId, 1], [secondChild, 2]]);
  expect(result?.target).toEqual({ documentId, notebookId, scope: 'tree', rootPath: '/主文档', treePath: `/${parentId}/${documentId}` });
  expect(transport.mock.calls.filter(([url]) => url === '/api/filetree/getPathByID').map(([, init]) =>
    JSON.parse(String(init?.body)).id)).toEqual([sibling, documentId, secondChild]);
  expect(transport.mock.calls.some(([url]) => url === '/api/query/sql')).toBe(false);
});

it('跨树成员将精确导出目标提升为笔记本范围', async () => {
  const otherParent = '20261203116000-bcdefgh';
  const otherDocument = '20261203117000-cdefghi';
  const transport = selectedKernel({
    [documentId]: { parentId, title: '主文档' },
    [otherDocument]: { parentId: otherParent, title: '另一棵树' },
  });
  const result = await exportSelectedShareDocuments(documentId, notebookId,
    [{ documentId, title: '主文档' }, { documentId: otherDocument, title: '另一棵树' }], true, transport, '无标题', vi.fn(), vi.fn());
  expect(result?.target).toEqual({ documentId, notebookId, scope: 'notebook', rootPath: '/', treePath: '/' });
});

it('任一成员读取失败时列出失败标题并丢弃整份导出结果', async () => {
  const failedId = '20261203118000-defghij';
  const sibling = '20261203119000-efghijk';
  const transport = selectedKernel({
    [documentId]: { parentId, title: '主文档' },
    [failedId]: { parentId, title: '读取失败', failPreview: true },
    [sibling]: { parentId, title: '成功成员' },
  });
  const progress = vi.fn();
  const failed = vi.fn();
  const result = await exportSelectedShareDocuments(documentId, notebookId,
    [{ documentId, title: '主文档' }, { documentId: failedId, title: '清单标题' }, { documentId: sibling, title: '成功成员' }],
    true, transport, '无标题', progress, failed);
  expect(result).toBeUndefined();
  expect(failed).toHaveBeenCalledOnce();
  expect(failed.mock.calls[0]?.[0]).toBe('清单标题');
  expect(progress.mock.calls).toEqual([[1, 3], [2, 3], [3, 3]]);
  expect(transport.mock.calls.filter(([url]) => url === '/api/export/exportPreviewHTML')).toHaveLength(3);
});

it('整批额度不够时只报一条并停止，不再逐篇重复，也不上传部分结果', async () => {
  const docA = '20261203120001-aaaaaaa';
  const docB = '20261203120002-bbbbbbb';
  const docC = '20261203120003-ccccccc';
  const transport = selectedKernel({
    [documentId]: { parentId, title: '主文档' },
    [docA]: { parentId, title: '第一篇', html: '<img src="assets/a1.png"><img src="assets/a2.png">' },
    [docB]: { parentId, title: '第二篇', html: '<img src="assets/b1.png"><img src="assets/b2.png">' },
    [docC]: { parentId, title: '第三篇', html: '<img src="assets/c1.png">' },
  }, { 'assets/a1.png': 50 * mib, 'assets/a2.png': 50 * mib,
    'assets/b1.png': 50 * mib, 'assets/b2.png': 50 * mib, 'assets/c1.png': 1024 });
  const failed = vi.fn();
  // 第一篇用掉 100 MiB，第二篇读到第二个附件时只剩不到 50 MiB，装不下就是整批问题。
  await expect(exportSelectedShareDocuments(documentId, notebookId,
    [{ documentId, title: '主文档' }, { documentId: docA, title: '第一篇' },
      { documentId: docB, title: '第二篇' }, { documentId: docC, title: '第三篇' }],
    true, transport, '无标题', vi.fn(), failed))
    .rejects.toMatchObject({ key: 'errorSiyuanShareBatchTooLarge', params: { limit: 200, count: 2, title: '第二篇' } });
  expect(failed).not.toHaveBeenCalled();
  expect(transport.mock.calls.filter(([url]) => String(url) === '/api/export/exportPreviewHTML')).toHaveLength(3);
});

function selectedKernel(documents: Record<string, { parentId: string; title: string; failPreview?: boolean; html?: string }>,
  assets: Record<string, number> = {}) {
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.startsWith('/assets/')) {
      const path = url.split('?', 1)[0]!.slice(1);
      if (assets[path] === undefined) throw new Error(`意外读取了未声明的附件 ${path}`);
      // 按声明大小流式重复同一个 1 MiB 块，避免上限提到 200 MiB 后测试真的分配几百兆。
      const bytes = assets[path]!;
      const chunk = new Uint8Array(Math.min(bytes, mib));
      return new Response(new ReadableStream({
        start(controller) {
          for (let left = bytes; left > 0; left -= chunk.byteLength) {
            controller.enqueue(left >= chunk.byteLength ? chunk : chunk.subarray(0, left));
          }
          controller.close();
        },
      }));
    }
    expect(init).toMatchObject({ method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error' });
    const body = JSON.parse(String(init?.body));
    if (url === '/api/file/getFile') {
      const id = String(body.path).split('/').at(-1)!.slice(0, -3);
      if (!documents[id]) throw new Error(`意外读取了未指定文档 ${id}`);
      return Response.json({ ID: id, Type: 'NodeDocument', Children: [] });
    }
    const document = documents[body.id];
    if (!document) throw new Error(`意外读取了未指定文档 ${body.id}`);
    const success = (data: unknown) => Response.json({ code: 0, data });
    if (url === '/api/filetree/getPathByID') {
      return success({ notebook: notebookId, path: `/${document.parentId}/${body.id}.sy` });
    }
    if (url === '/api/filetree/getHPathByID') return success(`/${document.title}`);
    if (url === '/api/export/exportPreviewHTML') {
      if (document.failPreview) return Response.json({ code: -1, data: null });
      return success({ id: body.id, name: document.title, type: 'NodeDocument', content: document.html ?? content,
        attrs: { title: document.title, updated: '20261203123456' } });
    }
    throw new Error(`意外的合成请求 ${url}`);
  });
  return transport;
}

it.each([
  `<img src="assets/a.png"><img src="assets/a.png?box=${notebookId}">`,
  `<img src="assets/a%3Fb.png?box=${notebookId}">`,
])('存在歧义的附件路径不会发起读取：%s', async (html) => {
  const read = vi.fn<typeof fetch>(async () => new Response('图片'));
  await expect(exportDocument(documentId, notebookId, kernel(html, {}, read))).rejects.toThrow('附件路径有歧义');
  expect(read).not.toHaveBeenCalled();
});
