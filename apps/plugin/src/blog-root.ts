import { parseUrl, type PublishTransport } from './publish-transport.js';
// 思源文档树右键「设为博客根目录」的入口逻辑：只负责选出唯一来源并解析成站点可校验的参数。
import { pluginError } from './message-error.js';

const siyuanId = /^\d{14}-[a-z0-9]{7}$/;
const sameOrigin = { mode: 'same-origin', credentials: 'same-origin', redirect: 'error' } as const;

export type DocTreeTarget =
  | { kind: 'notebook'; id: ''; notebookId: string }
  | { kind: 'doc'; id: string; notebookId: string };

// hpath 是人类可读路径，后台目录清单要按它记录根路径；站点校验只用内部路径。
export type BlogRootSource = { notebookId: string; path: string; navName: string; hpath: string };

type DocTreeEvent = { type: string; items: { id: string; notebookId: string }[] };

/**
 * 只接受单选笔记本或单选文档；多选无法确定唯一来源，宁可不提供入口。
 * 菜单快照里的 id 可能缺失或异常，先用思源 ID 规则挡一次。
 * 3.8.11 笔记本右键把笔记本 ID 填进 id，因此笔记本只看 type，不看 id 是否为空。
 */
export function docTreeTarget(event: DocTreeEvent): DocTreeTarget | undefined {
  if (event.items.length !== 1) return undefined;
  const [item] = event.items;
  if (!item || !siyuanId.test(item.notebookId)) return undefined;
  if (event.type === 'notebook') return { kind: 'notebook', id: '', notebookId: item.notebookId };
  if (event.type === 'doc' && siyuanId.test(item.id)) return { kind: 'doc', id: item.id, notebookId: item.notebookId };
  return undefined;
}

async function kernelJson(transport: PublishTransport, path: string, body: object): Promise<unknown> {
  const response = await transport(path, {
    ...sameOrigin, method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw pluginError('errorSiyuanTreeInfoReadFailed', '思源未能读取文档树信息。');
  const result = await response.json() as { code?: unknown; data?: unknown } | null;
  if (result?.code !== 0) throw pluginError('errorSiyuanTreeInfoReadFailed', '思源未能读取文档树信息。');
  return result.data;
}

/** 内部路径每段都必须是文档 ID，防止把人类标题路径当成根目录存进站点。 */
function internalPath(value: unknown, documentId: string): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/') || !value.endsWith(`/${documentId}.sy`)) return undefined;
  const parts = value.slice(1, -3).split('/');
  return parts.every((part) => siyuanId.test(part)) ? value.slice(0, -3) : undefined;
}

/**
 * 来源以思源内核为准，不采用菜单事件的 path 快照（离屏元素不可靠）。
 * 笔记本取名称作导航名；文档取内部路径与标题末段。
 */
export async function resolveBlogRootSource(target: DocTreeTarget, transport: PublishTransport = fetch,
  unnamedTitle = '未命名文档'): Promise<BlogRootSource> {
  if (target.kind === 'notebook') {
    const data = await kernelJson(transport, '/api/notebook/lsNotebooks', {}) as
      { notebooks?: Array<{ id?: unknown; name?: unknown } | null> | null } | null;
    const notebook = data?.notebooks?.find((entry) => entry?.id === target.notebookId);
    if (typeof notebook?.name !== 'string' || !notebook.name.trim()) {
      throw pluginError('errorSiyuanNotebookUnconfirmed', '思源未能确认该笔记本。');
    }
    return { notebookId: target.notebookId, path: '/', navName: notebook.name.trim().slice(0, 100),
      hpath: `/${notebook.name.trim()}` };
  }
  const location = await kernelJson(transport, '/api/filetree/getPathByID', { id: target.id }) as
    { notebook?: unknown; path?: unknown } | null;
  const path = location?.notebook === target.notebookId ? internalPath(location.path, target.id) : undefined;
  if (!path) throw pluginError('errorSiyuanDocumentInternalPathUnconfirmed', '思源未能确认该文档的内部路径');
  const hpath = await kernelJson(transport, '/api/filetree/getHPathByID', { id: target.id });
  const title = typeof hpath === 'string' ? hpath.split('/').filter(Boolean).at(-1)?.trim() : undefined;
  return { notebookId: target.notebookId, path, navName: (title || unnamedTitle).slice(0, 100),
    hpath: typeof hpath === 'string' && hpath.startsWith('/') ? hpath : '/' };
}

/** 确认页只接受站内路径，来源参数交由站点重新校验。 */
export function blogRootConfirmUrl(origin: string, source: BlogRootSource): string {
  const site = parseUrl(origin);
  if (!site) throw pluginError('errorSiteAddressInvalid', '发布站地址无效。');
  const query = new URLSearchParams({ notebook: source.notebookId, path: source.path, name: source.navName });
  return `${site.origin}/admin/blog-roots?${query}`;
}

export type PublishRoot = { documentId: string; notebookId: string; path: string; hpath: string };

/**
 * 发布批次需要同时带上内部路径（扫描子树）和人类路径（服务端撤下时按 hpath 比对）。
 * 笔记本根没有对应文档，用笔记本自身作为 target。
 */
export async function resolvePublishRoot(target: DocTreeTarget, transport: PublishTransport = fetch): Promise<PublishRoot> {
  if (target.kind === 'notebook') {
    return { documentId: target.notebookId, notebookId: target.notebookId, path: '/', hpath: '/' };
  }
  const source = await resolveBlogRootSource(target, transport);
  const hpath = await kernelJson(transport, '/api/filetree/getHPathByID', { id: target.id });
  if (typeof hpath !== 'string' || !hpath.startsWith('/')) {
    throw pluginError('errorSiyuanDocumentPathInvalid', '思源未返回有效的文档路径。');
  }
  return { documentId: target.id, notebookId: target.notebookId, path: source.path, hpath };
}
