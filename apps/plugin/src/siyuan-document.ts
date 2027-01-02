import { type PublishTransport, type PublishResponse } from './publish-transport.js';
import { defaultTreeAdapter, parseFragment, type DefaultTreeAdapterTypes, html as htmlConstants } from 'parse5';
import { PluginMessageError, pluginError, type MessageParams } from './message-error.js';
import { MAX_PUBLISH_FILES, SHARE_FILE_MIB, SHARE_SOURCE_MIB, type AvSnapshot, type DynamicScope, type PublishManifest } from '@siyuan-publish/shared';
import { exportDynamicDocument } from './dynamic-document.js';
import { fetchBlogSiblingOrder, type BlogTreeRow } from './blog-tree.js';

export type SourceDocument = {
  documentId: string;
  notebookId: string;
  title: string;
  hpath: string;
  treePath?: string;
  siblingOrder?: number | undefined;
  summary?: string | undefined;
  tags?: string[] | undefined;
  /** 题头图在本篇 assets 里的路径；没有题头图或引用了别的笔记本时为 undefined。 */
  titleImage?: string | undefined;
  sourceUpdatedAt: number;
  html: string;
  assets: { path: string; blob: Blob }[];
  av?: AvSnapshot[];
  dynamicScope?: DynamicScope;
};

const siyuanId = /^\d{14}-[a-z0-9]{7}$/;
const sameOrigin = { mode: 'same-origin', credentials: 'same-origin', redirect: 'error' } as const;
const mib = 1024 * 1024;
// 正文解析比纯字节占用更多内存，单独限制 HTML 和预览体积。
const maxHtml = 4 * mib;
const maxPreview = 20 * mib;
const maxAsset = SHARE_FILE_MIB * mib;
// 博客与普通分享共用同一个单篇上限，整批合计由 SHARE_SOURCE_MIB 控制。
const maxAssets = 99; // 保留单篇导出的附件数量限制，不用于限制整本的文档篇数。
const nonBodyTags = new Set(['script', 'style', 'textarea', 'option', 'xmp', 'noscript', 'iframe',
  'object', 'embed', 'form', 'input', 'button', 'select', 'svg', 'math', 'template']);

type AssetLink = { encoded: string; boxScoped: boolean };

type HtmlEmbed = { id: string; sourcePath?: string; html?: string; style?: string };

const htmlAssetPattern = /\.html$/i;

// 导出预览走 PDF 分支，会把 iframe 块转成超链接；从源 AST 取回原始块内容，避免丢失交互 HTML。
function findHtmlEmbeds(raw: string): HtmlEmbed[] {
  const embeds: HtmlEmbed[] = [];
  const stack: unknown[] = [JSON.parse(raw)];
  while (stack.length) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
      continue;
    }
    if (!node || typeof node !== 'object') continue;
    const record = node as Record<string, unknown>;
    const id = typeof record.ID === 'string' ? record.ID : '';
    const props = record.Properties && typeof record.Properties === 'object'
      ? record.Properties as Record<string, unknown> : {};
    const style = typeof props.style === 'string' ? props.style : undefined;
    if (record.Type === 'NodeHTMLBlock' && typeof record.Data === 'string' && record.Data.trim() && siyuanId.test(id)) {
      embeds.push({ id, html: record.Data, ...(style ? { style } : {}) });
    } else if (record.Type === 'NodeIFrame' && typeof record.Data === 'string' && siyuanId.test(id)) {
      const frame = parseFragment(record.Data).childNodes.find(
        (child): child is DefaultTreeAdapterTypes.Element => 'tagName' in child && child.tagName === 'iframe');
      const src = frame?.attrs.find((attr) => attr.name === 'src')?.value.trim();
      if (!src) continue;
      const [location = ''] = src.split(/[?#]/, 1);
      if (/^(?:\.\/|\/)?assets\//.test(src)) {
        let path: string | undefined;
        try {
          const candidate = decodeURIComponent(location.replace(/^(?:\.\/|\/)/, ''));
          if (assetPath(location.replace(/^(?:\.\/|\/)/, '')) && htmlAssetPattern.test(candidate)) path = candidate;
        } catch { /* 非安全路径按不可嵌入处理。 */ }
        if (path) {
          embeds.push({ id, sourcePath: path, ...(style ? { style } : {}) });
          continue;
        }
      }
      if (/^https?:\/\//i.test(src) && URL.canParse(src)) {
        const safeSrc = src.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
        const safeStyle = (style ?? 'width:100%;aspect-ratio:16/9;border:0').replace(/[<>"]/g, '');
        embeds.push({ id,
          html: `<!doctype html><meta charset="utf-8"><body style="margin:0"><iframe src="${safeSrc}" style="${safeStyle}" allowfullscreen loading="lazy"></iframe></body>`,
          ...(style ? { style } : {}) });
      }
    }
    if (Array.isArray(record.Children)) {
      for (let i = record.Children.length - 1; i >= 0; i--) stack.push(record.Children[i]);
    }
  }
  return embeds;
}

// 只把宽高等几何样式交给嵌入框架，其余布局样式仍留在正文容器上。
function frameSizeStyle(style: string | undefined): string | undefined {
  if (!style) return undefined;
  const allowed = /^(?:width|height|min-height|max-height|aspect-ratio)$/i;
  const declarations = style.split(';').map((part) => part.trim()).filter((part) => {
    const [name, value = ''] = part.split(':', 2).map((item) => item.trim());
    return Boolean(name && allowed.test(name) && value && !/url\(|expression\(|javascript:|!important/i.test(value));
  });
  return declarations.length ? declarations.join(';') : undefined;
}

function replaceHtmlEmbedBlocks(html: string, embeds: readonly HtmlEmbed[],
  blockPath: (embed: HtmlEmbed) => string): string {
  if (!embeds.length) return html;
  const byId = new Map(embeds.map((embed) => [embed.id, embed]));
  const root = parseFragment(html, { sourceCodeLocationInfo: true });
  const edits: { start: number; end: number; value: string }[] = [];
  const stack: DefaultTreeAdapterTypes.ChildNode[] = [...root.childNodes];
  while (stack.length) {
    const node = stack.pop()!;
    if (!('tagName' in node)) continue;
    const id = node.attrs.find((attr) => attr.name === 'data-node-id')?.value;
    const embed = id ? byId.get(id) : undefined;
    if (embed) {
      const location = node.sourceCodeLocation;
      const path = blockPath(embed);
      const size = frameSizeStyle(embed.style);
      // 属性值仅含安全相对路径，直接写入占位属性供服务端校验映射。
      if (location) edits.push({ start: location.startOffset, end: location.endOffset,
        value: `<div data-syp-html-block="${encodeURIComponent(path)}"${size ? ` style="${size}"` : ''}></div>` });
      continue;
    }
    for (const child of node.childNodes) stack.push(child);
  }
  const parts: string[] = [];
  let offset = 0;
  for (const { start, end, value } of edits.sort((a, b) => a.start - b.start)) {
    if (start < offset) continue;
    parts.push(html.slice(offset, start), value);
    offset = end;
  }
  parts.push(html.slice(offset));
  return parts.join('');
}

function assetPath(encoded: string): string | undefined {
  try {
    // 与服务端一致：逐段解码一次，分隔符必须出现在原始路径中。
    const segments = encoded.split('/').map(decodeURIComponent);
    if (segments.some((part) => !part || part === '.' || part === '..' || /[/\\:\u0000-\u001f\u007f]/u.test(part))) return;
    const path = segments.join('/');
    if (path.length <= 1024) return path;
  } catch { /* 畸形的百分号转义不作为附件。 */ }
}

/**
 * 题头图存在文档 IAL 的 title-img 属性里，值是 CSS 声明串（如 background-image:url("assets/a.png")）。
 * 正文和导出 HTML 都不含它，只能从属性另取。
 */
function titleImagePath(value: unknown, notebookId: string): string | undefined {
  if (typeof value !== 'string') return;
  const address = /url\(\s*['"]?([^'")]+)['"]?\s*\)/.exec(value)?.[1]?.replace(/[\t\r\n]/g, '').trim();
  if (!address || !/^(?:\.\/|\/)?assets\//.test(address)) return;
  const [location] = address.split(/[?#]/, 1);
  // 跨笔记本的同名附件不能当作本篇题头图，与正文附件的判定保持一致。
  const query = address.slice(location!.length).split('#', 1)[0];
  if (new URLSearchParams(query).getAll('box').some((box) => box !== notebookId)) return;
  return assetPath(location!.replace(/^(?:\.\/|\/)/, ''));
}

function collectAssets(html: string, notebookId: string, blog: boolean) {
  let elements = 0;
  const root = parseFragment(html, {
    sourceCodeLocationInfo: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement(...args) {
        // 限制解析器创建的节点数，避免大量短标签让小正文也消耗过多内存。
        if (++elements > 50_000) throw pluginError('errorSiyuanDocumentStructureTooLarge', '思源正文结构超过大小上限。');
        return defaultTreeAdapter.createElement(...args);
      },
    },
  });
  const paths = new Map<string, AssetLink>();
  const edits: { start: number; end: number; value: string }[] = [];
  const stack: DefaultTreeAdapterTypes.ChildNode[] = [];
  const visitChildren = (node: DefaultTreeAdapterTypes.ParentNode) => {
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
  };
  visitChildren(root);
  while (stack.length) {
    const node = stack.pop()!;
    if (!('tagName' in node) || node.namespaceURI !== htmlConstants.NS.HTML || nonBodyTags.has(node.tagName)) continue;
    if (node.attrs.some(({ name, value }) =>
      (name === 'class' && /(?:^|\s)protyle-(?:attr|action|icons)(?:__[-\w]+)?(?=\s|$)/.test(value)) ||
      (name === 'data-type' && /(?:^|\s)(?:tag|block-ref)(?=\s|$)/.test(value)))) continue;
    visitChildren(node);
    if (blog) {
      const locations = node.sourceCodeLocation?.attrs;
      const id = locations?.id;
      const updated = locations?.updated;
      // 思源 3.8.12 会交换块属性 id 和 updated 的顺序。只交换这对相邻属性，保留正文、属性值和附件引用原样。
      if (id && updated && updated.endOffset < id.startOffset &&
          node.attrs.some(({ name, value }) => name === 'data-type' && value.startsWith('Node')) &&
          node.attrs.find(({ name }) => name === 'id')?.value === node.attrs.find(({ name }) => name === 'data-node-id')?.value) {
        const space = html.slice(updated.endOffset, id.startOffset);
        if (/^\s+$/.test(space)) edits.push({ start: updated.startOffset, end: id.endOffset,
          value: html.slice(id.startOffset, id.endOffset) + space + html.slice(updated.startOffset, updated.endOffset) });
      }
    }
    const attribute = node.tagName === 'img' ? 'src' : node.tagName === 'a' ? 'href' : undefined;
    if (!attribute) continue;
    const address = node.attrs.find(({ name }) => name === attribute)?.value.replace(/[\t\r\n]/g, '').trim();
    if (!address || !/^(?:\.\/|\/)?assets\//.test(address)) continue;
    const [location] = address.split(/[?#]/, 1);
    const path = assetPath(location!.replace(/^(?:\.\/|\/)/, ''));
    const source = node.sourceCodeLocation?.attrs?.[attribute];
    if (!path || !source) continue;
    const query = address.slice(location!.length).split('#', 1)[0];
    const boxes = new URLSearchParams(query).getAll('box');
    if (boxes.some((box) => box !== notebookId)) {
      // 同一清单路径可能也有有效引用；去掉跨笔记本地址，避免服务端按路径把它改写为本篇附件。
      edits.push({ start: source.startOffset, end: source.endOffset, value: '' });
      continue;
    }
    if (boxes.length && path.includes('?')) {
      // box 解析器会再把解码后的问号视为查询分隔符，不能让它误读同名前缀附件。
      throw pluginError('errorSiyuanAssetPathAmbiguous', '思源附件路径有歧义，无法安全导出。');
    }
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const boxScoped = boxes.length > 0;
    const previous = paths.get(path);
    // 清单只有一个路径键，不能把两个作用域下可能不同的字节合并为同一个附件。
    if (previous && previous.boxScoped !== boxScoped) throw pluginError('errorSiyuanAssetPathAmbiguous', '思源附件路径有歧义，无法安全导出。');
    paths.set(path, { encoded, boxScoped });
    edits.push({ start: source.startOffset, end: source.endOffset, value: `${attribute}="${encoded}"` });
  }
  // 只应用已定位的改动，其余 HTML 和实体原样交给服务端清洗。
  const parts: string[] = [];
  let offset = 0;
  for (const { start, end, value } of edits.sort((a, b) => a.start - b.start)) {
    if (start < offset) continue; // HTML 容错解析可能为同一源码节点创建多个副本。
    parts.push(html.slice(offset, start), value);
    offset = end;
  }
  parts.push(html.slice(offset));
  return { html: parts.join(''), paths };
}

function cancelBody(body: ReadableStream | null) {
  void body?.cancel().catch(() => undefined);
}

async function readChunks(response: PublishResponse, limit: number, key: Parameters<typeof pluginError>[0], message: string,
  params?: MessageParams): Promise<ArrayBuffer[]> {
  const chunks: ArrayBuffer[] = [];
  if (Number(response.headers.get('content-length')) > limit) {
    cancelBody(response.body);
    throw pluginError(key, message, params);
  }
  const reader = response.body?.getReader();
  if (!reader) return chunks;
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return chunks;
      size += chunk.value.byteLength;
      if (size > limit) {
        // 缺少长度、压缩传输或长度不准时，实际读到的字节仍不能超过上限。
        void reader.cancel().catch(() => undefined);
        throw pluginError(key, message, params);
      }
      // 传输可返回带偏移的视图，不能把整个底层缓冲区写进附件。
      chunks.push(new Uint8Array(chunk.value).buffer);
    }
  } finally {
    reader.releaseLock();
  }
}

const mimePattern = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

async function readAsset(transport: PublishTransport, path: string, link: AssetLink, notebookId: string, directory: string,
  remaining: number, sourceLimitMib: number) {
  // 普通附件走 dataPath 精确读取，避免无作用域的 /assets 从其他笔记本命中同名文件。
  // 带 box 的是内核的笔记本作用域（含加密附件），不能降级到普通目录。
  const locations = link.boxScoped ? [{ box: notebookId }] : [path, `${directory}/${path}`, `${notebookId}/${path}`]
    .filter((value, index, all) => all.indexOf(value) === index)
    .map((dataPath) => ({ dataPath }));
  for (const scope of locations) {
    const query = new URLSearchParams({ download: 'true', ...scope });
    const response = await transport(`/${link.encoded}?${query}`, {
      ...sameOrigin, method: 'GET', signal: AbortSignal.timeout(30_000),
    });
    if (response.status !== 200) {
      cancelBody(response.body);
      if (response.status === 404) continue;
      throw pluginError('errorSiyuanAssetReadFailed', `思源附件读取失败（${response.status}）。`, { status: response.status });
    }
    const chunks = remaining >= maxAsset
      ? await readChunks(response, maxAsset, 'errorSiyuanAssetTooLarge', `思源附件大小超过 ${SHARE_FILE_MIB} MiB。`,
        { limit: SHARE_FILE_MIB })
      : await readChunks(response, remaining, 'errorSiyuanDocumentTotalTooLarge',
        `思源正文与附件总大小超过 ${sourceLimitMib} MiB。`, { limit: sourceLimitMib });
    // 清单与 multipart 都只接收媒体类型的主体，不包含 charset 等参数。
    const type = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
    return new Blob(chunks, { type: type.length <= 255 && mimePattern.test(type) ? type : 'application/octet-stream' });
  }
  throw pluginError('errorSiyuanAssetMissing', '思源附件不存在，未能导出文档。');
}

async function kernelJson(transport: PublishTransport, path: string, body: object, metadataLimit = 64 * 1024): Promise<unknown> {
  const response = await transport(path, {
    ...sameOrigin, method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    cancelBody(response.body);
    throw pluginError('errorSiyuanRequestFailed', `思源请求失败（${response.status}）。`, { status: response.status });
  }
  const preview = path === '/api/export/exportPreviewHTML';
  const chunks = await readChunks(response, preview ? maxPreview : metadataLimit,
    preview ? 'errorSiyuanPreviewTooLarge' : 'errorSiyuanMetadataTooLarge',
    preview ? '思源预览响应超过大小上限。' : '思源文档元数据超过大小上限。');
  const result = JSON.parse(await new Blob(chunks).text()) as { code?: unknown; data?: unknown } | null;
  if (result?.code !== 0) throw pluginError('errorSiyuanExportFailed', '思源未能导出文档。');
  return result.data;
}

function sourceTimestamp(value: unknown): number {
  const parts = typeof value === 'string' && /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(value);
  if (!parts) return 0;
  const [year, month, day, hour, minute, second] = parts.slice(1).map(Number) as [number, number, number, number, number, number];
  // IAL 的时间是本地时间，没有时区。缺失或非法时用 0 标记未知，不制造一次新修改。
  const date = new Date(year, month - 1, day, hour, minute, second);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day ||
      date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) return 0;
  return Math.max(0, date.getTime());
}

export async function documentPath(documentId: string, notebookId: string, transport: PublishTransport) {
  if (!siyuanId.test(documentId) || !siyuanId.test(notebookId)) {
    throw pluginError('errorSiyuanDocumentIdInvalid', '思源文档或笔记本 ID 无效。');
  }
  const location = await kernelJson(transport, '/api/filetree/getPathByID', { id: documentId }) as { notebook?: unknown; path?: unknown } | null;
  const path = location?.path;
  if (location?.notebook !== notebookId || typeof path !== 'string' ||
      !path.endsWith(`/${documentId}.sy`) || !path.slice(1, -3).split('/').every((part) => siyuanId.test(part)) || !path.startsWith('/')) {
    throw pluginError('errorSiyuanDocumentNotebookMismatch', '文档与当前思源笔记本不匹配。');
  }
  return path;
}

type ShareBudget = { files: number; bytes: number };
const tooManyShareFiles = () => pluginError('shareTooManyFiles', '一次分享最多上传 {limit} 个文件（含正文和附件）。', { limit: MAX_PUBLISH_FILES });
/** 整批已用掉的 MiB，保留一位小数；用「已读取 N 篇共 X MiB」说清还差多少。 */
const usedShareMib = (remaining: number) =>
  Math.round(Math.max(0, SHARE_SOURCE_MIB - Math.max(0, remaining) / mib) * 10) / 10;
const shareTooLarge = () => pluginError('shareTooLarge', `本次分享的正文和附件超过 ${SHARE_SOURCE_MIB} MiB。`, { limit: SHARE_SOURCE_MIB });

/** 预览可能已把动态块渲染成普通 HTML，后台必须检查落盘源文档。 */
export async function readAutomaticSource(documentId: string, notebookId: string, path: string, transport: PublishTransport) {
  if (!siyuanId.test(notebookId) || !siyuanId.test(documentId) || !path.startsWith('/') ||
      !path.endsWith(`/${documentId}.sy`) || !path.slice(1, -3).split('/').every((part) => siyuanId.test(part))) {
    throw pluginError('errorSiyuanDocumentPathInvalid', '思源未返回有效的文档路径。');
  }
  const response = await transport('/api/file/getFile', { ...sameOrigin, method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: `/data/${notebookId}${path}` }), signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) {
    cancelBody(response.body);
    throw pluginError('errorSiyuanDocumentTreeReadFailed', '思源未能读取源文档。');
  }
  const raw = await new Blob(await readChunks(response, maxPreview, 'errorSiyuanPreviewTooLarge', '思源源文档超过大小上限。')).text();
  const document = JSON.parse(raw) as { ID?: unknown; Type?: unknown; Children?: unknown } | null;
  if (document?.ID !== documentId || document.Type !== 'NodeDocument') {
    throw pluginError('errorSiyuanDocumentPreviewInvalid', '思源未返回有效的根文档。');
  }
  return raw;
}

// 逐篇替换沿用线上目录位置，不能把本地树路径当成一次目录调整。
export function standaloneDocument(source: SourceDocument): SourceDocument {
  const doc = { ...source };
  delete doc.treePath;
  delete doc.siblingOrder;
  return doc;
}

export async function exportDocument(documentId: string, notebookId: string, transport: PublishTransport = fetch,
  blog = false, untitledTitle = '无标题', budget?: ShareBudget): Promise<SourceDocument> {
  return (await readExport(documentId, notebookId, transport, blog, untitledTitle, budget)).source;
}

/** 分享和博客取同一份源稿。题头图不在正文中时只能进入博客，不能凭文件名跨去向补图。 */
export async function freezeDocument(documentId: string, notebookId: string, transport: PublishTransport, blog: boolean, untitled: string) {
  const snapshot = await readExport(documentId, notebookId, transport, blog, untitled);
  const { source, content, raw, path, paths, inlinePaths, fileEmbeds, directory } = snapshot;
  const shared = collectAssets(content, notebookId, false);
  const keepPaths = new Set<string>();
  for (const assetPath of [...inlinePaths, ...fileEmbeds.keys()]) {
    if (shared.html.includes(`data-syp-html-block="${encodeURIComponent(assetPath)}"`)) keepPaths.add(assetPath);
  }
  const share: SourceDocument = { documentId, notebookId, title: source.title, hpath: source.hpath,
    sourceUpdatedAt: source.sourceUpdatedAt, html: shared.html,
    assets: source.assets.filter(asset => shared.paths.has(asset.path) || keepPaths.has(asset.path)),
    ...(source.av ? { av: source.av } : {}), dynamicScope: source.dynamicScope ?? [] };
  const unchanged = async () => {
    if (await documentPath(documentId, notebookId, transport) !== path ||
        await readAutomaticSource(documentId, notebookId, path, transport) !== raw) return false;
    if (source.dynamicScope?.length) {
      const dynamic = await exportDynamicDocument(raw, documentId,
        (endpoint, body) => kernelJson(transport, endpoint, body, maxPreview));
      if (dynamic?.html !== content || JSON.stringify(dynamic.dynamicScope) !== JSON.stringify(source.dynamicScope) ||
          JSON.stringify(dynamic.av) !== JSON.stringify(source.av)) return false;
    }
    for (const asset of source.assets) {
      const link = paths.get(asset.path);
      // 内联 HTML 块字节来自 raw（上面已核对未变）；磁盘文件与 HTML 嵌入都复核字节内容。
      if (!link || (inlinePaths.includes(asset.path))) continue;
      const fresh = await readAsset(transport, asset.path, link, notebookId, directory, maxAsset, SHARE_SOURCE_MIB);
      if (fresh.size !== asset.blob.size || (!fileEmbeds.has(asset.path) && fresh.type !== asset.blob.type)) return false;
      const bytes = new Uint8Array(await fresh.arrayBuffer());
      const before = new Uint8Array(await asset.blob.arrayBuffer());
      if (!bytes.every((value, index) => before[index] === value)) return false;
    }
    return true;
  };
  return { share, blog: source, path, raw, unchanged };
}

async function readExport(documentId: string, notebookId: string, transport: PublishTransport,
  blog: boolean, untitledTitle: string, budget?: ShareBudget) {
  const id = { id: documentId };
  const path = await documentPath(documentId, notebookId, transport);
  const hpath = await kernelJson(transport, '/api/filetree/getHPathByID', id);
  if (typeof hpath !== 'string' || !hpath.startsWith('/')) {
    throw pluginError('errorSiyuanDocumentPathInvalid', '思源未返回有效的文档路径。');
  }
  const raw = await readAutomaticSource(documentId, notebookId, path, transport);
  const preview = await kernelJson(transport, '/api/export/exportPreviewHTML', {
    ...id, addTitle: false, merge: false, keepJSEmbed: false,
  }) as { id?: unknown; type?: unknown; content?: unknown; name?: unknown;
    attrs?: { title?: unknown; updated?: unknown; tags?: unknown; 'title-img'?: unknown;
      'custom-blog-summary'?: unknown } } | null;
  if (preview?.id !== documentId || preview.type !== 'NodeDocument' || typeof preview.content !== 'string') {
    throw pluginError('errorSiyuanDocumentPreviewInvalid', '思源未返回有效的根文档预览。');
  }
  // attrs.title 已经由内核解码。阅读页按纯文本转义，文件名 name 只作兜底。
  const title = [preview.attrs?.title, hpath.split('/').at(-1), preview.name]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0) ?? untitledTitle;
  if (title.length > 512) {
    throw pluginError('errorSiyuanDocumentTitleTooLong', '文档标题超过发布上限（512 字符）。', { limit: 512 });
  }
  // 动态内容从保留原块身份的 DOM 生成同一份展示与范围，避免预览导出再次执行查询。
  const dynamic = await exportDynamicDocument(raw, documentId,
    (endpoint, body) => kernelJson(transport, endpoint, body, maxPreview));
  const content = dynamic?.html ?? preview.content;
  if (await readAutomaticSource(documentId, notebookId, path, transport) !== raw) {
    throw pluginError('errorSiyuanDocumentTreeChanged', '导出期间源文档已变化，请重新预览。');
  }
  const encoder = new TextEncoder();
  const embeds = findHtmlEmbeds(raw);
  const inlineBytes = new Map<string, string>();
  const fileEmbeds = new Map<string, AssetLink>();
  for (const embed of embeds) {
    const assetPath = embed.sourcePath ?? `embeds/${embed.id}.html`;
    if (embed.html !== undefined) inlineBytes.set(assetPath, embed.html);
    else fileEmbeds.set(assetPath, { encoded: assetPath.split('/').map(encodeURIComponent).join('/'), boxScoped: false });
  }
  const contentHtml = replaceHtmlEmbedBlocks(content, embeds,
    (embed) => embed.sourcePath ?? `embeds/${embed.id}.html`);
  // collectAssets 会收集普通 a[href]，占位块已替换完原链接，不会重复收集嵌入 HTML 附件。
  const { html, paths } = collectAssets(contentHtml, notebookId, blog);
  const htmlBytes = encoder.encode(html).byteLength;
  if (htmlBytes > maxHtml) throw pluginError('errorSiyuanDocumentBodyTooLarge', '思源正文超过 4 MiB。');
  const activeFileEmbeds = new Map<string, AssetLink>();
  for (const [assetPath, link] of fileEmbeds) {
    if (!html.includes(`data-syp-html-block="${encodeURIComponent(assetPath)}"`)) continue;
    activeFileEmbeds.set(assetPath, link);
    if (!paths.has(assetPath)) paths.set(assetPath, link);
  }
  const inlinePaths = [...inlineBytes.keys()].filter((assetPath) =>
    html.includes(`data-syp-html-block="${encodeURIComponent(assetPath)}"`));
  if (paths.size + inlinePaths.length > maxAssets) {
    throw pluginError('errorSiyuanTooManyAssets', '思源附件数量超过 99 个。', { limit: 99 });
  }
  // 题头图通常不在正文里出现过，需要单独并入本篇附件一起上传，服务端才能取到它。
  const titleImage = blog ? titleImagePath(preview.attrs?.['title-img'], notebookId) : undefined;
  if (titleImage && !paths.has(titleImage)) {
    paths.set(titleImage, { encoded: titleImage.split('/').map(encodeURIComponent).join('/'), boxScoped: false });
  }
  // 批次预算包含每篇正文和独立附件，在读取下一批附件前就检查剩余空间。
  if (budget && paths.size + inlinePaths.length + 1 > budget.files) throw tooManyShareFiles();
  if (budget && htmlBytes > budget.bytes) throw shareTooLarge();
  const directory = `${notebookId}${path.slice(0, path.lastIndexOf('/'))}`;
  const assets: SourceDocument['assets'] = [];
  const sourceLimitMib = SHARE_SOURCE_MIB;
  const batchBytes = budget?.bytes ?? Infinity;
  // 整批剩余额度低于单篇上限时，超限是批次装不下而不是这一篇太大，提示要指向减少勾选。
  const batchLimited = batchBytes < sourceLimitMib * mib;
  let remaining = Math.min(sourceLimitMib * mib, batchBytes) - htmlBytes;
  for (const assetPath of inlinePaths) {
    const blob = new Blob([inlineBytes.get(assetPath)!], { type: 'text/html' });
    remaining -= blob.size;
    if (remaining < 0) throw shareTooLarge();
    assets.push({ path: assetPath, blob });
  }
  for (const [path, link] of paths) {
    let blob: Blob;
    try {
      blob = await readAsset(transport, path, link, notebookId, directory, remaining, sourceLimitMib);
      if (activeFileEmbeds.has(path)) blob = new Blob([await blob.arrayBuffer()], { type: 'text/html' });
    } catch (error) {
      if (batchLimited && error instanceof PluginMessageError && error.key === 'errorSiyuanDocumentTotalTooLarge') {
        throw pluginError('errorSiyuanShareBatchTooLarge', `本次选择的正文与附件合计超过 ${SHARE_SOURCE_MIB} MiB。`,
          { limit: SHARE_SOURCE_MIB });
      }
      throw error;
    }
    remaining -= blob.size;
    assets.push({ path, blob });
  }
  const source = { documentId, notebookId, title, hpath, sourceUpdatedAt: sourceTimestamp(preview.attrs?.updated), html, assets,
    ...(dynamic ? { av: dynamic.av, dynamicScope: dynamic.dynamicScope } : {}) };
  const finish = (source: SourceDocument) => ({ source, raw, path, paths, inlinePaths, fileEmbeds: activeFileEmbeds, directory, content });
  if (!blog) return finish(budget ? { ...source, treePath: path.slice(0, -3) } : source);
  const attrs = preview.attrs;
  const summary = typeof attrs?.['custom-blog-summary'] === 'string' ? attrs['custom-blog-summary'].trim().slice(0, 2_000) : undefined;
  const tags = typeof attrs?.tags === 'string' ? attrs.tags.split(',').map((tag) => tag.trim()) : [];
  return finish({ ...source, dynamicScope: dynamic?.dynamicScope ?? [], treePath: path.slice(0, -3), summary: summary || undefined, titleImage,
    tags: tags.filter((tag) => tag && tag.length <= 128).slice(0, 100) });
}

/** 普通分享只查询指定范围的目录，不请求或继承博客草稿属性。 */
async function shareRows(notebookId: string, root: string, transport: PublishTransport, untitledTitle: string): Promise<BlogTreeRow[]> {
  const rows: BlogTreeRow[] = [];
  const ids = new Set<string>();
  const scope = root === '/' ? '' : ` AND (path = '${root}.sy' OR path LIKE '${root}/%')`;
  for (;;) {
    // 路径和笔记本 ID 已经由 documentPath 严格校验；分页直到空页，防止内核隐式截断。
    const data = await kernelJson(transport, '/api/query/sql', {
      stmt: `SELECT id, path, hpath, content FROM blocks WHERE type = 'd' AND box = '${notebookId}'${scope}` +
        ` ORDER BY path LIMIT 50 OFFSET ${rows.length}`,
    }, 1024 * 1024);
    if (!Array.isArray(data)) throw pluginError('errorSiyuanDocumentTreeReadFailed', '思源未能读取文档树。');
    if (!data.length) return rows;
    for (const entry of data) {
      const { id, path, hpath, content } = (entry ?? {}) as Record<string, unknown>;
      if (typeof id !== 'string' || !siyuanId.test(id) || ids.has(id) || typeof path !== 'string' ||
          !path.startsWith('/') || !path.endsWith(`/${id}.sy`) || !path.slice(1, -3).split('/').every((part) => siyuanId.test(part)) ||
          (root !== '/' && path !== `${root}.sy` && !path.startsWith(`${root}/`))) {
        throw pluginError('errorSiyuanDocumentTreeChanged', '读取顺序时文档树已变化，请重新发布。');
      }
      ids.add(id);
      rows.push({ id, path, hpath: typeof hpath === 'string' ? hpath : '',
        title: typeof content === 'string' && content.trim() ? content.trim() : untitledTitle, ownDraft: false });
      // 每篇至少上传一个正文文件，超出时整批拒绝，不能预览或发布成部分范围。
      if (rows.length > MAX_PUBLISH_FILES) throw tooManyShareFiles();
    }
  }
}

async function readShareTree(documentId: string, notebookId: string, scope: PublishManifest['target']['scope'],
  transport: PublishTransport, untitledTitle: string) {
  const currentPath = await documentPath(documentId, notebookId, transport);
  const treePath = scope === 'notebook' ? '/' : currentPath.slice(0, -3);
  const rows = await shareRows(notebookId, treePath, transport, untitledTitle);
  if (!rows.some((row) => row.id === documentId && row.path === currentPath)) {
    throw pluginError('errorSiyuanDocumentTreeChanged', '读取顺序时文档树已变化，请重新发布。');
  }
  return { rows, treePath };
}

/** 实时预览只读目录索引，正文和附件留到用户查看最终清单时打包。 */
export async function previewShareDocuments(documentId: string, notebookId: string, scope: PublishManifest['target']['scope'],
  transport: PublishTransport, untitledTitle: string) {
  const { rows } = await readShareTree(documentId, notebookId, scope, transport, untitledTitle);
  return rows.map(({ id, title, hpath, path }) => ({ documentId: id, title, hpath, treePath: path.slice(0, -3) }));
}

export async function exportSelectedShareDocuments(documentId: string, notebookId: string,
  members: readonly { documentId: string; title: string }[], keepDirectory: boolean,
  transport: PublishTransport, untitledTitle: string, progress: (current: number, total: number) => void,
  failed: (title: string, error: unknown) => void): Promise<{ sources: SourceDocument[]; target: PublishManifest['target'] } | undefined> {
  if (members.length > MAX_PUBLISH_FILES) throw tooManyShareFiles();
  const budget: ShareBudget = { files: MAX_PUBLISH_FILES, bytes: SHARE_SOURCE_MIB * mib };
  const sources: SourceDocument[] = [];
  for (const [index, member] of members.entries()) {
    progress(index + 1, members.length);
    try {
      // 精确读取作者保留或加入的成员，不用当前子树替代原清单。
      const source = await exportDocument(member.documentId, notebookId, transport, false, untitledTitle,
        { files: budget.files - (members.length - index - 1), bytes: budget.bytes });
      sources.push(source);
      budget.files -= 1 + source.assets.length;
      budget.bytes -= new Blob([source.html]).size + source.assets.reduce((sum, asset) => sum + asset.blob.size, 0);
    } catch (error) {
      // 整批装不下就立刻停：继续逐篇试只会把同一条错误重复几十遍，也看不出该减多少。
      if (error instanceof PluginMessageError && error.key === 'errorSiyuanShareBatchTooLarge') {
        throw pluginError('errorSiyuanShareBatchTooLarge', `本次选择的正文与附件合计超过 ${SHARE_SOURCE_MIB} MiB。`, {
          limit: SHARE_SOURCE_MIB, count: sources.length, used: usedShareMib(budget.bytes),
          title: member.title || untitledTitle,
        });
      }
      failed(member.title || untitledTitle, error);
    }
  }
  if (sources.length !== members.length) return;
  const current = sources.find((source) => source.documentId === documentId);
  if (!current?.treePath) throw pluginError('errorSiyuanDocumentTreeChanged', '文档树已变化，请重新核对。');
  if (sources.length === 1 && !keepDirectory) {
    return { sources: [standaloneDocument(current)], target: { documentId, notebookId, scope: 'doc', rootPath: current.hpath } };
  }
  const treePath = current.treePath;
  const sameTree = sources.every((source) => source.treePath === treePath || source.treePath?.startsWith(`${treePath}/`));
  return { sources: sources.map((source, siblingOrder) => ({ ...source, siblingOrder })),
    target: { documentId, notebookId, scope: sameTree ? 'tree' : 'notebook',
      rootPath: sameTree ? current.hpath : '/', treePath: sameTree ? treePath : '/' } };
}

export async function exportShareDocuments(documentId: string, notebookId: string, scope: PublishManifest['target']['scope'],
  transport: PublishTransport, untitledTitle: string, progress: (current: number, total: number) => void):
  Promise<{ sources: SourceDocument[]; target: PublishManifest['target'] }> {
  const budget: ShareBudget = { files: MAX_PUBLISH_FILES, bytes: SHARE_SOURCE_MIB * mib };
  if (scope === 'doc') {
    progress(1, 1);
    const source = await exportDocument(documentId, notebookId, transport, false, untitledTitle, budget);
    return { sources: [standaloneDocument(source)], target: { documentId, notebookId, scope, rootPath: source.hpath } };
  }
  const { rows, treePath } = await readShareTree(documentId, notebookId, scope, transport, untitledTitle);
  // 复用思源的目录排序；只读一次每个目录，并限制排序元数据的响应体。
  const boundedTransport: PublishTransport = async (input, init) => {
    const response = await transport(input, init);
    if (!response.ok) { cancelBody(response.body); return response; }
    const chunks = await readChunks(response, 4 * mib, 'errorSiyuanMetadataTooLarge', '思源文档元数据超过大小上限。');
    return new Response(new Blob(chunks), { status: response.status });
  };
  const order = await fetchBlogSiblingOrder(notebookId, rows, boundedTransport);
  const sources: SourceDocument[] = [];
  for (const [index, row] of rows.entries()) {
    progress(index + 1, rows.length);
    // 给其他待导出的正文预留文件位置，避免在已确定超限时继续读附件。
    let source: SourceDocument;
    try {
      source = await exportDocument(row.id, notebookId, transport, false, untitledTitle,
        { files: budget.files - (rows.length - index - 1), bytes: budget.bytes });
    } catch (error) {
      // 新建整树分享也共享一个额度，超限时补上已导出篇数，别让占位符原样露给作者。
      if (error instanceof PluginMessageError && error.key === 'errorSiyuanShareBatchTooLarge') {
        throw pluginError('errorSiyuanShareBatchTooLarge', `本次选择的正文与附件合计超过 ${SHARE_SOURCE_MIB} MiB。`, {
          limit: SHARE_SOURCE_MIB, count: sources.length, used: usedShareMib(budget.bytes), title: row.title,
        });
      }
      throw error;
    }
    if (source.treePath !== row.path.slice(0, -3)) {
      throw pluginError('documentMovedDuringExport', '导出时文档位置已变化，请重新发布。');
    }
    sources.push({ ...source, siblingOrder: order.get(row.id)! });
    budget.files -= 1 + source.assets.length;
    budget.bytes -= new Blob([source.html]).size + source.assets.reduce((sum, asset) => sum + asset.blob.size, 0);
  }
  // 清单的标题、人类路径来自本次真实导出；确认上传时不再查询目录或重新导出。
  const current = sources.find((source) => source.documentId === documentId)!;
  return { sources, target: { documentId, notebookId, scope, rootPath: scope === 'notebook' ? '/' : current.hpath, treePath } };
}
