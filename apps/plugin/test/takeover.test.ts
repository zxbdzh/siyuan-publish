import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IMenu } from 'siyuan';
import SiyuanPublish from '../src/index.js';
import zh_CN from '../src/i18n/zh_CN.json' with { type: 'json' };
import { resolveBlogRootSource, type DocTreeTarget } from '../src/blog-root.js';
import type { DeviceState } from '../src/site.js';
import { appendDynamicPreview } from '../src/dynamic-preview.js';
import { autoSharesFile, autoShareStatusFile } from '../src/auto-share.js';

// 用最小宿主替身验证发布入口与 Dialog 生命周期，无需启动思源或引入 DOM 依赖。
const host = vi.hoisted(() => {
  class Element extends EventTarget {
    children: Element[] = [];
    private text = '';
    // 与真实 DOM 一致：写 textContent 会丢掉所有子节点，列表刷新和图标丢失才观察得到。
    get textContent() { return this.text; }
    set textContent(value: string) { this.text = value; this.children.length = 0; }
    className = '';
    title = '';
    value = '';
    hidden = false;
    disabled = false;
    setAttribute(name: string, _value: string) { if (name === 'disabled') this.disabled = true; }
    removeAttribute(name: string) { if (name === 'disabled') this.disabled = false; }
    // 替身不渲染图标：真实 DOM 的按钮会插入 svg，这里只要调用不抛错。
    insertAdjacentHTML() {}
    after() {}
    classList = { add() {}, toggle() {} };
    href = '';
    clicked = false;
    checked = false;
    type = '';
    dataset: Record<string, string> = {};
    onclick: (() => void) | undefined;
    // 同一选择器必须返回同一节点，否则面板初始化与测试断言会拿到不同替身。
    found = new Map<string, Element>();
    private all = new Map<string, Element[]>();
    querySelector(selector: string) {
      let element = this.found.get(selector);
      if (!element) { element = new Element(); this.found.set(selector, element); }
      return element;
    }
    querySelectorAll(selector: string) { return this.all.get(selector) ?? []; }
    setAll(selector: string, items: Element[]) { this.all.set(selector, items); }
    append(...children: Element[]) { this.children.push(...children); }
    // 分享首屏会在“更多”前插入核对按钮，替身必须实际维护子节点顺序。
    insertBefore(child: Element, reference: Element | null) {
      if (reference !== null && !this.children.includes(reference)) throw new Error('Reference node is not a child');
      if (child === reference) return child;
      this.children = this.children.filter(node => node !== child);
      this.children.splice(reference === null ? this.children.length : this.children.indexOf(reference), 0, child);
      return child;
    }
    replaceChildren(...children: Element[]) { this.children = children; }
    prepend(...children: Element[]) { this.children.unshift(...children); }
    focused = false;
    focus() { this.focused = true; }
    select() {}
    click() { this.clicked = true; this.onclick?.(); }
  }
  const dialogs: Dialog[] = [];
  const menuHandlers: Record<string, (event: unknown) => void> = {};
  let topBar: { callback: () => void } | undefined;
  let topBarElement: Element | undefined;
  class Dialog {
    nodes = new Map(['[data-preview]', '[data-confirm]', '[data-cancel]'].map((key) => [key, new Element()]));
    element = new Element();
    destroyed = false;
    constructor(readonly options: { destroyCallback: () => void; title?: string; content?: string }) {
      dialogs.push(this);
      this.element.found = this.nodes;
      this.element.setAll('[data-center-tab]', Array.from(options.content?.matchAll(/data-center-tab="([^"]+)"/g) ?? [], match => {
        const button = new Element();
        button.dataset.centerTab = match[1]!;
        return button;
      }));
      // 仅首页 HTML 有三个入口；其他 Dialog 不应被测试替身伪造这些按钮。
      if (options.content?.includes('data-home-document')) {
        const actions = [...options.content.matchAll(/data-home-action="([^"]+)"/g)].map(([, action]) => action!);
        this.element.setAll('[data-home-action]', actions.map((action) => {
          const button = new Element();
          button.dataset.homeAction = action;
          return button;
        }));
      }
    }
    destroy() { this.destroyed = true; this.options.destroyCallback(); }
    click(selector: string) { this.nodes.get(selector)!.dispatchEvent(new Event('click')); }
    homeButtons() { return this.element.querySelectorAll('[data-home-action]'); }
  }
  // 插件私有存储模拟内核与前端共用的 /data/storage/petal 目录。
  const petal = new Map<string, unknown>();
  class Plugin {
    addTopBar(options: { callback: () => void }) { topBar = options; topBarElement = new Element(); return topBarElement; }
    addCommand() {}
    loadData(name: string) { return Promise.resolve(petal.get(name)); }
    saveData(name: string, data: unknown) { petal.set(name, data); return Promise.resolve(); }
    eventBus = { off: (name: string) => { delete menuHandlers[name]; }, on: (name: string, handler: (event: unknown) => void) => { menuHandlers[name] = handler; } };
  }
  // 活动编辑器由各用例注入，首页要据此显示当前文档标题。
  let activeEditor: unknown;
  return { Element, Dialog, Plugin, dialogs, menuHandlers, petal, getTopBar: () => topBar, getTopBarElement: () => topBarElement,
    getActiveEditor: () => activeEditor, setActiveEditor: (value: unknown) => { activeEditor = value; },
    closeMenu: vi.fn(), showMessage: vi.fn(), request: vi.fn<typeof fetch>(),
    frontend: vi.fn(() => 'desktop'),
    readDraft: vi.fn(async (_id: string) => false), setDraft: vi.fn(async (_id: string, _draft: boolean) => undefined),
    exportSelected: vi.fn(), previewShare: vi.fn(), fetchDrafts: vi.fn(async () => new Set<string>()) };
});

vi.mock('siyuan', () => ({
  Plugin: host.Plugin, Dialog: host.Dialog, showMessage: host.showMessage,
  getActiveEditor: () => host.getActiveEditor(), getFrontend: host.frontend,
}));
vi.mock('../src/siyuan-transport.js', () => ({ createSiyuanTransport: () => host.request }));
vi.mock('../src/blog-draft.js', () => ({ readDraft: host.readDraft, setDraft: host.setDraft }));
vi.mock('../src/blog-root.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/blog-root.js')>();
  return {
    ...actual,
    resolvePublishRoot: async () => ({ documentId: '20261204120000-doc0001', notebookId: 'notebook',
      hpath: '/笔记', path: '/20261204120000-doc0001' }),
    // 菜单与首页入口只关心标题，标题读取走替身，避免额外模拟内核请求。
    resolveBlogRootSource: vi.fn(async (source: DocTreeTarget) => ({ notebookId: source.notebookId, path: '/',
      navName: source.kind === 'notebook' ? '博客笔记本' : '笔记', hpath: '/笔记' })),
  };
});
vi.mock('../src/blog-tree.js', () => ({
  fetchDrafts: (...args: unknown[]) => host.fetchDrafts(...args),
  fetchBlogTree: async () => [],
  scanBlogTree: () => [{ id: '20261204120000-doc0001', title: '笔记', path: '/20261204120000-doc0001.sy', draft: false }, ...scannedDrafts],
  fetchBlogSiblingOrder: async () => new Map([['20261204120000-doc0001', 0]]),
}));
vi.mock('../src/siyuan-document.js', () => ({
  exportShareDocuments: async (_id: string, notebookId: string, scope: string) => ({
    sources: [{ documentId: target.id, notebookId, title: '笔记', treePath: `/${target.id}`,
      hpath: '/笔记', html: '<p>正文</p>', assets: [], sourceUpdatedAt: 1 }],
    target: { documentId: target.id, notebookId, scope, rootPath: '/笔记',
      ...(scope === 'doc' ? {} : { treePath: `/${target.id}` }) },
  }),
  exportSelectedShareDocuments: (...args: unknown[]) => host.exportSelected(...args),
  previewShareDocuments: (...args: unknown[]) => host.previewShare(...args),
  freezeDocument: async () => {
    onExport?.();
    return { path: `/${target.id}.sy`, unchanged: async () => true, raw: '{}',
      blog: { documentId: target.id, notebookId: 'notebook', title: '笔记',
        hpath: '/笔记', treePath: `/${target.id}`, html: '<p>正文</p>', assets: [], sourceUpdatedAt: 1760000000000 } };
  },
}));

const device = { deviceId: '00000000-0000-4000-8000-000000000001', deviceToken: 'a'.repeat(43) };
const target: DocTreeTarget = { kind: 'doc', id: '20261204120000-doc0001', notebookId: '20261204120000-noteb00' };
const epochKey = `siyuan-publish:takeover-epoch:${device.deviceId}`;
const sourceKey = `siyuan-publish:blog-published:https://share.example.test:${device.deviceId}:notebook:/${target.id}`;
let onExport: (() => void) | undefined;
const entry = { documentId: target.id, title: '<新标题>', alias: 'post' };
let me: DeviceState = { id: device.deviceId, name: '思源设备', platform: 'desktop', autoPublish: true,
  autoPostDevice: 'current', otherAuthorizedDevices: false, epoch: 3 };
let preview = { epoch: 3, added: [entry], modified: [{ ...entry, currentTitle: '旧标题' }], withdrawn: [entry] };
let previewFails = false;
let firstPublish: boolean | undefined = false;
let publishedPosts: { documentId: string; alias: string; url: string; hasBody?: boolean }[] = [];
let publishedRecords: unknown[] = [];
let documentShares: unknown[] = [];
let onlinePost: Record<string, unknown> | null = null;
let postReadFails = false;
let postWithdrawFails = false;
let recordsHistoryGate: Promise<void> | undefined;
let scannedDrafts: { id: string; title: string; path: string; draft: boolean; ownDraft: boolean }[] = [];
let storage: Map<string, string>;
let plugin: { publishTree(target: DocTreeTarget): Promise<void>; blogBusy: boolean; onunload(): void;
  onload(): void; openSetting(): void; openForCurrentDocument(): void; toggleDraft(id: string, draft: boolean): Promise<void>;
  open(target: { id: string; notebookId: string; title: string }): void };
let openedLinks: host.Element[];
const callsTo = (path: string) => host.request.mock.calls.filter(([url]) => String(url).split('?')[0]!.endsWith(path));

function treeMenu() {
  type Entry = { label: string; disabled: boolean; type?: IMenu['type']; submenu?: Entry[]; click: () => unknown };
  const items: Entry[] = [];
  const roots: Entry[] = [];
  const remove = host.closeMenu;
  const bind = (item: IMenu): Entry => {
    const element = new host.Element();
    const label = element.querySelector('.b3-menu__label');
    label.textContent = item.label ?? '';
    element.disabled = !!item.disabled;
    const entry: Entry = {
      get label() { return label.textContent; },
      get disabled() { return element.disabled; },
      type: item.type,
      click: () => {
        if (element.disabled) return;
        const result = item.click?.(element as unknown as HTMLElement, new Event('click') as MouseEvent);
        if (item.click && (!result || result instanceof Promise)) remove();
        return result;
      },
      submenu: item.submenu?.map(bind),
    };
    items.push(entry);
    item.bind?.(element as unknown as HTMLElement);
    return entry;
  };
  return { roots, items, addItem: (item: IMenu) => roots.push(bind(item)) };
}

beforeEach(() => {
  vi.clearAllMocks();
  host.request.mockReset();
  host.frontend.mockReturnValue('desktop');
  host.setActiveEditor(undefined);
  host.dialogs.length = 0;
  me = { ...me, autoPublish: true, autoPostDevice: 'current', otherAuthorizedDevices: false, epoch: 3 };
  preview = { epoch: 3, added: [entry], modified: [{ ...entry, currentTitle: '旧标题' }], withdrawn: [entry] };
  previewFails = false;
  firstPublish = false;
  onExport = undefined;
  publishedPosts = [];
  publishedRecords = [];
  documentShares = [];
  onlinePost = null;
  postReadFails = postWithdrawFails = false;
  host.previewShare.mockResolvedValue([]);
  host.exportSelected.mockImplementation(async (_id: string, notebookId: string, members: { documentId: string; title: string }[]) => ({
    sources: members.map(({ documentId, title }) => ({ documentId, title, notebookId,
      treePath: documentId === target.id ? `/${target.id}` : `/${target.id}/${documentId}`,
      hpath: `/笔记/${title}`, html: '<p>正文</p>', assets: [], siblingOrder: 0, sourceUpdatedAt: 1 })),
    target: { documentId: target.id, notebookId, scope: 'tree', rootPath: '/笔记', treePath: `/${target.id}` },
  }));
  recordsHistoryGate = undefined;
  scannedDrafts = [];
  openedLinks = [];
  storage = new Map([['siyuan-publish:device:v1', JSON.stringify({ origin: 'https://share.example.test', device })]]);
  host.petal.clear();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null });
  vi.stubGlobal('window', { siyuan: { config: { lang: 'zh_CN' }, menus: { menu: { remove: host.closeMenu } } } });
  vi.stubGlobal('document', { createTextNode: (text: string) => {
    const node = new host.Element(); node.textContent = text; return node;
  }, createElement: () => {
    const link = new host.Element();
    openedLinks.push(link);
    return link;
  } });
  host.request.mockImplementation(async (url, options) => {
    if (String(url).endsWith('/api/device/me')) return Response.json({ code: 0, data: me });
    if (String(url).includes('/api/device/protection/')) return Response.json({ code: 0, data: { documentId: target.id, version: 0, paused: false } });
    if (String(url).includes('/api/device/destinations/')) return Response.json({ code: 0, data: { shares: documentShares, next: null, verifiedAt: 1 } });
    if (String(url).endsWith('/impact')) {
      if (!String(url).endsWith('011/impact')) return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
      return Response.json({ code: 0, data: { count: 12, total: 2, others: [
        { publicationId: '00000000-0000-4000-8000-000000000012', kind: 'post', title: '合成文章', remark: '', reading: false },
        { publicationId: '00000000-0000-4000-8000-000000000015', kind: 'share', title: '合成分享', remark: '客户版', reading: true }
      ] } });
    }
    if (String(url).endsWith('/api/device/records/search')) {
      const { filter } = JSON.parse(String(options?.body));
      if (filter === 'history' && recordsHistoryGate) await recordsHistoryGate;
      const records = (publishedRecords as { status: string }[])
        .filter((record) => (filter === 'active') === (record.status === 'active'));
      return Response.json({ code: 0, data: { records, hasMore: false } });
    }
    if (String(url).includes('/api/device/related-shares/')) return Response.json({ code: 0, data: { shares: [] } });
    if (String(url).includes('/api/device/shares/') && (options?.method ?? 'GET') === 'GET') {
      // 站点声明支持逐链接自动更新；具体分享是否开启仍按成员完整性判断。
      return Response.json({ code: 0, data: { shares: documentShares, automaticShare: true } });
    }
    if (String(url).includes('/api/device/shares/')) {
      const status = String(url).endsWith('/restore') ? 'active' : 'revoked';
      return Response.json({ code: 0, data: { publicationId: new URL(String(url)).pathname.split('/')[4], status } });
    }
    if (String(url).includes('/api/device/posts/')) {
      if ((options?.method ?? 'GET') === 'GET') return onlinePost && !postReadFails
        ? Response.json({ code: 0, data: onlinePost }) : Response.json({ code: postReadFails ? 'UNREACHABLE' : 'NOT_FOUND' },
          { status: postReadFails ? 503 : 404 });
      if (postWithdrawFails) return Response.json({ code: 'INTERNAL_ERROR' }, { status: 500 });
      return Response.json({ code: 0, data: {
        publicationId: new URL(String(url)).pathname.split('/')[4], status: 'withdrawn',
      } });
    }
    if (String(url).split('?')[0]!.endsWith('/api/publish/preview')) {
      return previewFails ? Response.json({ code: 'INVALID_MANIFEST' }, { status: 400 })
        : Response.json({ code: 0, data: { ...preview, firstPublish } });
    }
    const form = callsTo('/api/publish/jobs')[0]?.[1]?.body as FormData;
    const { jobId } = JSON.parse(((options?.body instanceof FormData ? options.body : form).get('manifest')) as string);
    return Response.json({ code: 0, data: { jobId, state: 'done', posts: publishedPosts } });
  });
  const TestPlugin = SiyuanPublish as unknown as new () => typeof plugin;
  plugin = new TestPlugin();
  // 真实宿主在加载插件时注入当前语言，测试替身也补齐相同前置条件。
  Object.assign(plugin, { i18n: { ...zh_CN, readingBlogDraft: '正在读取博客草稿状态…',
    retryBlogDraftRead: '重试读取博客草稿状态' } });
  plugin.onload();
});

afterEach(() => { plugin.onunload(); vi.unstubAllGlobals(); });

it('博客未启用时仍标出本机课程分享的自动更新风险', async () => {
  const publicationId = '00000000-0000-4000-8000-000000000021';
  me = { ...me, autoPublish: false, autoPostDevice: null, otherAuthorizedDevices: false };
  host.petal.set(autoSharesFile, [{ origin: 'https://share.example.test', deviceId: device.deviceId,
    publicationId, documentId: target.id, notebookId: target.notebookId }]);
  documentShares = [{ publicationId, revisionId: '00000000-0000-4000-8000-000000000022', rootDocumentId: target.id,
    notebookId: target.notebookId, rootTitle: 'Power BI 课程', remark: '校外版',
    shareUrl: `https://share.example.test/p/${'A'.repeat(22)}`, visibility: 'link', burnAfterRead: false,
    historyPaused: false, position: 0, memberCount: 1, updatedAt: 1, memberUpdatedAt: null, latestFailure: null }];
  host.setActiveEditor({ protyle: { block: { rootID: target.id }, notebookId: target.notebookId,
    title: { getText: () => '笔记' } } });
  host.menuHandlers['switch-protyle']!({});
  await vi.waitFor(() => expect(host.getTopBarElement()?.dataset.protection).toBe('automatic'));
  expect(host.getTopBarElement()?.title).toContain('校外版');
});

it('本机未设置博客时仍把其他授权设备标为未核实', async () => {
  me = { ...me, autoPublish: false, autoPostDevice: null, otherAuthorizedDevices: true };
  host.petal.set(autoSharesFile, []);
  host.setActiveEditor({ protyle: { block: { rootID: target.id }, notebookId: target.notebookId,
    title: { getText: () => '笔记' } } });
  host.menuHandlers['switch-protyle']!({});
  await vi.waitFor(() => expect(host.getTopBarElement()?.dataset.protection).toBe('unknown'));
  expect(host.getTopBarElement()?.title).toContain('其他授权设备未核实');
});

it('顶栏与文档核对复用同一轮查询，切换笔记时迟到结果不串篇', async () => {
  const publicationId = '00000000-0000-4000-8000-000000000021';
  const otherId = '20261204120000-doc0002';
  me = { ...me, autoPublish: false, autoPostDevice: null, otherAuthorizedDevices: false };
  host.petal.set(autoSharesFile, [{ origin: 'https://share.example.test', deviceId: device.deviceId,
    publicationId, documentId: target.id, notebookId: target.notebookId }]);
  documentShares = [{ publicationId, revisionId: '00000000-0000-4000-8000-000000000022', rootDocumentId: target.id,
    notebookId: target.notebookId, rootTitle: 'Power BI 课程', remark: '校外版', shareUrl: sharedUrl,
    visibility: 'link', burnAfterRead: false, historyPaused: false, hasDirectory: false, position: 0, memberCount: 100,
    updatedAt: 1, memberUpdatedAt: null, latestFailure: null }];
  const release = new Map<string, () => void>();
  const gates = new Map([target.id, otherId].map(id => [id, new Promise<void>(resolve => release.set(id, resolve))]));
  const counts = new Map<string, number>();
  const original = host.request.getMockImplementation()!;
  host.request.mockImplementation(async (url, options) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.includes('/api/device/protection/')) {
      return Response.json({ code: 0, data: { documentId: parsed.pathname.split('/').at(-1), version: 0, paused: false } });
    }
    if (parsed.pathname.includes('/api/device/destinations/')) {
      const id = parsed.pathname.split('/').at(-1)!;
      counts.set(id, (counts.get(id) ?? 0) + 1);
      await gates.get(id);
      return Response.json({ code: 0, data: { shares: id === target.id ? documentShares : [], next: null, verifiedAt: 1 } });
    }
    return original(url, options);
  });

  const editor = (id: string) => ({ protyle: { block: { rootID: id }, notebookId: target.notebookId,
    title: { getText: () => '笔记' } } });
  host.setActiveEditor(editor(target.id));
  host.menuHandlers['switch-protyle']!({});
  await vi.waitFor(() => expect(counts.get(target.id)).toBe(1));
  host.getTopBar()!.callback();
  const home = host.dialogs.at(-1)!;
  expect(home.options.title).toBe(zh_CN.publishHome);
  expect(counts.get(target.id)).toBe(1);

  host.setActiveEditor(editor(otherId));
  host.menuHandlers['switch-protyle']!({});
  await vi.waitFor(() => expect(counts.get(otherId)).toBe(1));
  release.get(otherId)!();
  await vi.waitFor(() => expect(host.getTopBarElement()?.title).toBe(zh_CN.reviewFixed));
  release.get(target.id)!();
  await vi.waitFor(() => expect(home.element.querySelector('[data-home-direct-status]')?.textContent)
    .not.toBe(zh_CN.readingShareLinks));
  await vi.waitFor(() => expect(home.element.querySelector('[data-home-blog-status]')?.textContent)
    .toBe(zh_CN.homeBlogUnpublished));
  expect(counts.get(target.id)).toBe(1);
  // 去向摘要足以渲染首屏，切篇也不应提前下载整套成员或准备发布。
  expect(home.element.querySelector('[data-home-direct]').children.map(row => row.dataset.publicationId)).toEqual([publicationId]);
  const paths = host.request.mock.calls.map(([url]) => new URL(String(url)).pathname);
  const details = ['/api/device/related-shares/', '/api/device/shares/', '/api/publish/'];
  expect(paths.filter(path => details.some(prefix => path.startsWith(prefix)))).toEqual([]);
  expect(host.exportSelected).not.toHaveBeenCalled();
  expect(host.previewShare).not.toHaveBeenCalled();
  expect(host.getTopBarElement()?.title).toBe(zh_CN.reviewFixed);
});

it('文档树多选时不注入单篇命令，也不读取发布或草稿状态', () => {
  const addItem = vi.fn();
  host.menuHandlers['open-menu-doctree']!({ detail: {
    type: 'doc', items: [target, { ...target, id: '20261204120000-doc0002' }], menu: { addItem },
  } });
  expect(addItem).not.toHaveBeenCalled();
  expect(host.readDraft).not.toHaveBeenCalled();
  expect(host.request).not.toHaveBeenCalled();
});

it('草稿菜单立即出现并在状态读取后更新', async () => {
  let resolveDraft!: (draft: boolean) => void;
  const readDraft = host.readDraft.getMockImplementation();
  if (readDraft) host.readDraft.mockImplementation((...args) => readDraft(...args));
  host.readDraft.mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveDraft = resolve; }));
  const menu = treeMenu();
  const menuItems = menu.items;
  host.menuHandlers['open-menu-doctree']!({ detail: { type: 'doc', items: [target], menu } });

  const draft = menuItems.find((item) => item.label === '正在读取博客草稿状态…');
  expect(draft, JSON.stringify(menuItems.map((item) => item.label))).toBeDefined();
  expect(draft!.disabled).toBe(true);
  resolveDraft(false);
  await vi.waitFor(() => expect(draft!.label).toBe('标记为博客草稿'));
  expect(draft!.disabled).toBe(false);
  expect(host.request).not.toHaveBeenCalled();
  expect(host.dialogs).toHaveLength(0);
  draft!.click();
  await vi.waitFor(() => expect(host.setDraft).toHaveBeenCalledWith(target.id, true, expect.any(Function)));
});

it('草稿状态读取失败后可从菜单重试', async () => {
  host.readDraft.mockRejectedValueOnce(new Error('读取失败')).mockResolvedValueOnce(false);
  const menu = treeMenu();
  const menuItems = menu.items;
  host.menuHandlers['open-menu-doctree']!({ detail: { type: 'doc', items: [target], menu } });

  const draft = menuItems.find((item) => item.label === '正在读取博客草稿状态…')!;
  await vi.waitFor(() => expect(draft.label).toBe('重试读取博客草稿状态'));
  draft.click();
  expect(host.closeMenu).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(draft.label).toBe('标记为博客草稿'));
  expect(draft.disabled).toBe(false);
  expect(host.readDraft).toHaveBeenCalledTimes(2);
});

it('发布状态中心只显示本机可核实的信息', async () => {
  host.getTopBar()!.callback();
  const panel = host.dialogs.at(-1)!;
  expect(panel.options.title).toBe(zh_CN.reviewCenter);
  expect(callsTo('/api/device/management')).toHaveLength(0);
  await vi.waitFor(() => expect(panel.element.querySelector('[data-status-job]').textContent).toBe(zh_CN.statusNoJob));
  expect(callsTo('/api/device/status')).toHaveLength(0);
  const request = host.request.getMockImplementation()!;
  let state = 'active';
  host.request.mockImplementation(async (url, init) => {
    if (!String(url).endsWith('/api/device/status')) return request(url, init);
    if (state === 'offline') throw new Error('offline');
    if (state === 'revoked') return Response.json({ code: 'DEVICE_REVOKED' }, { status: 401 });
    return Response.json({ code: 0, data: { deviceId: device.deviceId, checkedAt: 5000, readingStyles: false,
      autoDevice: { name: '合成设备', current: false }, freeBytes: 0, minFreeBytes: 256 * 1024 * 1024,
      backups: [{ target: 'local', state: 'failed', lastSuccessAt: 1000 }, { target: 's3', state: 'none', lastSuccessAt: null }] } });
  });
  const row = (name: string) => panel.element.querySelector('[data-status-' + name + ']');
  panel.element.querySelectorAll('[data-center-tab]').find(tab => tab.dataset.centerTab === 'site')!.click();
  await vi.waitFor(() => expect(row('device').textContent).toBe(zh_CN.statusDeviceBound));
  const summary = () => row('summary').children.flatMap(line => line.children.map(c => c.textContent)).join(' ');
  expect(summary()).toContain('合成设备');
  expect(summary()).toContain('空间不足');
  expect(summary()).toContain('最近一次失败');
  expect(summary()).toContain(new Date(1000).toLocaleString());
  expect(summary()).toContain(zh_CN.statusBackupNone);
  expect(summary()).toContain(zh_CN.statusStylesMissing);
  state = 'offline';
  row('refresh').click();
  await vi.waitFor(() => expect(row('device').textContent).toBe(zh_CN.statusDeviceUnknown));
  expect(summary()).not.toContain('合成设备');
  expect(row('rebind').hidden).toBe(true);
  state = 'revoked';
  row('refresh').click();
  await vi.waitFor(() => expect(row('device').textContent).toBe(zh_CN.errorSiteDeviceRevoked));
  expect(row('rebind').hidden).toBe(false);
  await vi.waitFor(() => expect(panel.element.querySelector('[data-status-share]').textContent).toBe(zh_CN.statusAutoUnknown));
  await vi.waitFor(() => expect(panel.element.querySelector('[data-status-blog]').textContent).toBe(zh_CN.statusAutoUnknown));
  // 测试环境没有可用的健康接口，状态中心只说明无法连接，不编造版本。
  await vi.waitFor(() => expect(panel.element.querySelector('[data-status-health]').textContent)
    .toBe(zh_CN.statusHealthFail));
});

it('未打开文档时顶栏进入发布中心，仍能访问设置和博客导航', async () => {
  expect(host.getTopBar()?.callback).toBeTypeOf('function');
  host.getTopBar()!.callback();
  const home = host.dialogs.at(-1)!;
  expect(home.options.title).toBe(zh_CN.reviewCenter);
  expect(home.element.querySelector('[data-center-current]').hidden).toBe(true);
  expect(home.homeButtons()).toHaveLength(0);
  home.element.querySelector('[data-center-settings]').click();
  expect(host.dialogs.at(-1)?.options.title).toBe('思源发布站');
  expect(host.dialogs.at(-1)?.options.content).toContain('发布站地址');
  host.dialogs.at(-1)!.element.querySelector('[data-blog-navigation]').click();
  expect(openedLinks.at(-1)?.href).toBe('https://share.example.test/admin/blog-roots');
  host.dialogs.at(-1)!.destroy();
  host.getTopBar()!.callback();
  expect(callsTo('/api/publish/preview')).toHaveLength(0);
  host.dialogs.at(-1)!.element.querySelector('[data-status-published]').click();
  expect(host.dialogs.at(-1)?.options.title).toBe('已发布');
  // W6：列表默认只拉「可访问」记录，空列表给出明确的下一步提示。
  await vi.waitFor(() => expect(host.dialogs.at(-1)?.element.querySelector('[data-records-status]').textContent)
    .toBe('还没有发布记录。'));
  expect(JSON.parse(String(callsTo('/api/device/records/search')[0]?.[1]?.body))).toEqual({ filter: 'active', category: '', query: '', offset: 0 });
});

it('已发布列表默认只列可访问记录，切换历史后标明状态并按状态给出动作', async () => {
  const share = (id: string, status: string) => ({
    publicationId: id, kind: 'share', documentId: target.id, notebookId: target.notebookId,
    title: '合成分享', path: '/p/abcdefghijklmnopqrstuv', status, updatedAt: 1,
    visibility: 'link', hasPassword: false, expiresAt: null,
  });
  const post = (id: string, status: string) => ({
    publicationId: id, kind: 'post', documentId: target.id, notebookId: target.notebookId,
    title: '合成文章', path: '/blog/post', alias: 'post', status, updatedAt: 2,
  });
  publishedRecords = [
    share('00000000-0000-4000-8000-000000000011', 'active'),
    post('00000000-0000-4000-8000-000000000012', 'active'),
    share('00000000-0000-4000-8000-000000000013', 'expired'),
    share('00000000-0000-4000-8000-000000000014', 'revoked'),
    post('00000000-0000-4000-8000-000000000015', 'withdrawn'),
  ];
  host.getTopBar()!.callback();
  host.dialogs.at(-1)!.element.querySelector('[data-status-published]').click();
  const dialog = host.dialogs.at(-1)!;
  const list = dialog.element.querySelector('[data-records]');
  type Row = InstanceType<typeof host.Element>;
  const labels = (row: Row) => row.children[1]!.children.map((button) => button.textContent);
  const meta = (row: Row) => row.children[0]!.children[1]!.textContent;

  // 默认「可访问」只显示有效分享和在线文章。
  await vi.waitFor(() => expect(list.children).toHaveLength(2));
  expect(dialog.element.querySelector('[data-records-status]').textContent).toBe('共 2 条');
  expect(labels(list.children[0]!)).toEqual(['复制链接', '更新内容', '改分享设置', '撤销分享', '版本历史']);
  expect(meta(list.children[0]!)).toBe('分享 · 有效 · 仅链接');
  expect(labels(list.children[1]!)).toEqual(['复制链接', '更新内容', '下线文章', '版本历史']);
  expect(meta(list.children[1]!)).toBe('博客 · 有效');

  list.children[0]!.children[1]!.children.at(-1)!.click();
  expect(openedLinks.at(-1)?.href).toBe('https://share.example.test/admin/history?publication=00000000-0000-4000-8000-000000000011');

  // 标题即链接；剪贴板不可用时可以从打开的页面手动复制。
  expect(list.children[0]!.children[0]!.children[0]!.href)
    .toBe('https://share.example.test/p/abcdefghijklmnopqrstuv');
  list.children[0]!.children[0]!.children[0]!.click();
  expect(openedLinks.at(-1)?.href).toBe('https://share.example.test/p/abcdefghijklmnopqrstuv');
  expect(openedLinks.at(-1)?.clicked).toBe(true);
  list.children[0]!.children[1]!.children[0]!.click();
  await vi.waitFor(() => expect(host.showMessage)
    .toHaveBeenCalledWith('复制失败，请点击标题打开链接后手动复制。'));

  // 历史筛选显示过期、撤销和下线项，并只保留各自可用的动作。
  const filter = dialog.element.querySelector('[data-records-filter]');
  filter.value = 'history';
  filter.onchange!();
  await vi.waitFor(() => expect(list.children).toHaveLength(3));
  expect(dialog.element.querySelector('[data-records-status]').textContent).toBe('共 3 条');
  expect(list.children.map(meta)).toEqual(['分享 · 已过期 · 仅链接', '分享 · 已撤销 · 仅链接', '博客 · 已下线']);
  expect(labels(list.children[0]!)).toEqual(['复制链接', '改分享设置', '版本历史']);
  expect(labels(list.children[1]!)).toEqual(['复制链接', '恢复分享', '版本历史']);
  expect(labels(list.children[2]!)).toEqual(['复制链接', '版本历史']);

  // 恢复分享直接调用接口并刷新列表。
  list.children[1]!.children[1]!.children[1]!.click();
  await vi.waitFor(() => expect(callsTo('/api/device/shares/00000000-0000-4000-8000-000000000014/restore'))
    .toHaveLength(1));
  await vi.waitFor(() => expect(host.showMessage).toHaveBeenCalledWith('分享已恢复。'));

  // 撤销分享与下线文章都必须先经过确认层。
  filter.value = 'active';
  filter.onchange!();
  await vi.waitFor(() => expect(list.children).toHaveLength(2));
  list.children[0]!.children[1]!.children[3]!.click();
  expect(host.dialogs.at(-1)!.element.querySelector('[data-confirm-message]').textContent)
    .toContain('确定撤销「合成分享」');
  const impact = host.dialogs.at(-1)!.element.querySelector('[data-confirm-impact]');
  expect(host.dialogs.at(-1)!.element.querySelector('[data-confirm-ok]').disabled).toBe(true);
  await vi.waitFor(() => expect(impact.textContent).toContain('这条分享包含 12 篇'));
  expect(impact.textContent).toContain('博客 · 合成文章');
  expect(impact.textContent).toContain('客户版 · 合成分享 · 仅原读者');
  expect(callsTo('/api/device/shares/00000000-0000-4000-8000-000000000011/revoke')).toHaveLength(0);
  host.dialogs.at(-1)!.element.querySelector('[data-confirm-ok]').click();
  await vi.waitFor(() => expect(callsTo('/api/device/shares/00000000-0000-4000-8000-000000000011/revoke'))
    .toHaveLength(1));
  await vi.waitFor(() => expect(host.showMessage).toHaveBeenCalledWith('分享已撤销。'));

  list.children[1]!.children[1]!.children[2]!.click();
  expect(host.dialogs.at(-1)!.element.querySelector('[data-confirm-message]').textContent)
    .toContain('确定下线「合成文章」');
  await vi.waitFor(() => expect(host.dialogs.at(-1)!.element.querySelector('[data-confirm-impact]').textContent)
    .toContain('未能核实其他去向'));
  host.dialogs.at(-1)!.element.querySelector('[data-confirm-ok]').click();
  await vi.waitFor(() => expect(callsTo('/api/device/posts/00000000-0000-4000-8000-000000000012/withdraw'))
    .toHaveLength(1));
  await vi.waitFor(() => expect(host.showMessage).toHaveBeenCalledWith('文章已下线。'));
});

it('快速切回可访问时，较慢的历史请求不会覆盖当前列表', async () => {
  const share = (id: string, status: string, updatedAt: number) => ({ publicationId: id, kind: 'share',
    documentId: target.id, notebookId: target.notebookId, title: '合成分享', path: `/p/${'C'.repeat(22)}`,
    status, updatedAt, visibility: 'link', hasPassword: false, expiresAt: null });
  publishedRecords = [share('00000000-0000-4000-8000-000000000021', 'active', 1),
    share('00000000-0000-4000-8000-000000000022', 'revoked', 2),
    share('00000000-0000-4000-8000-000000000023', 'revoked', 3)];
  host.getTopBar()!.callback();
  host.dialogs.at(-1)!.element.querySelector('[data-status-published]').click();
  const dialog = host.dialogs.at(-1)!;
  const list = dialog.element.querySelector('[data-records]') as InstanceType<typeof host.Element>;
  const filter = dialog.element.querySelector('[data-records-filter]');
  await vi.waitFor(() => expect(list.children).toHaveLength(1));

  let release!: () => void;
  recordsHistoryGate = new Promise<void>((resolve) => { release = resolve; });
  filter.value = 'history';
  filter.onchange!();
  filter.value = 'active';
  filter.onchange!();
  await vi.waitFor(() => expect(dialog.element.querySelector('[data-records-status]').textContent).toBe('共 1 条'));
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(list.children).toHaveLength(1);
  expect(dialog.element.querySelector('[data-records-status]').textContent).toBe('共 1 条');
});

it('从已发布列表更新博客只导出选中的文章', async () => {
  publishedRecords = [{ publicationId: '00000000-0000-4000-8000-000000000012', kind: 'post',
    documentId: target.id, notebookId: target.notebookId, title: '合成文章', path: '/blog/post', alias: 'post',
    status: 'active', updatedAt: 2 }];
  // 扫描结果里还有一篇未发布、非草稿的子文档：单条更新不能把它一起带上线。
  scannedDrafts = [{ id: '20261204120000-child01', title: '子篇', path: `/${target.id}/child.sy`,
    draft: false, ownDraft: false }];
  // 线上误报首发时，单条记录更新仍须走“仅新增和修改”，不能弹首发确认并放开撤下。
  firstPublish = true;
  host.getTopBar()!.callback();
  host.dialogs.at(-1)!.element.querySelector('[data-status-published]').click();
  const list = host.dialogs.at(-1)!.element.querySelector('[data-records]') as InstanceType<typeof host.Element>;
  await vi.waitFor(() => expect(list.children).toHaveLength(1));
  list.children[0]!.children[1]!.children[1]!.click();
  await vi.waitFor(() => expect(host.dialogs.at(-1)?.options.title).toBe('更新博客（仅新增和修改）'));
  host.dialogs.at(-1)!.click('[data-confirm]');
  await vi.waitFor(() => expect(callsTo('/api/publish/jobs')).toHaveLength(1));
  const [url, request] = callsTo('/api/publish/jobs')[0]!;
  const manifest = JSON.parse((request!.body as FormData).get('manifest') as string);
  expect(manifest.documents.map((doc: { documentId: string }) => doc.documentId)).toEqual([target.id]);
  expect(new URL(String(url)).searchParams.get('withdraw')).toBe('0');
  // 预览与提交使用同一撤下标记，避免把不会恢复的文章算作新增。
  expect(new URL(String(callsTo('/api/publish/preview')[0]![0])).searchParams.get('withdraw')).toBe('0');
});

it('从分享记录更新只认所选链接，不替换成同文档的其他分享', async () => {
  publishedRecords = [{ publicationId: '00000000-0000-4000-8000-000000000011', kind: 'share',
    documentId: target.id, notebookId: target.notebookId, title: '合成分享', path: `/p/${'A'.repeat(22)}`,
    status: 'active', updatedAt: 1, visibility: 'link', hasPassword: false, expiresAt: null }];
  // 所选链接已在站点失效，查询只剩同文档的另一条分享；面板不得自动改选它。
  documentShares = [{ revisionId: '00000000-0000-4000-8000-000000000099',
    shareUrl: `https://share.example.test/p/${'B'.repeat(22)}`, hasDirectory: false }];
  host.getTopBar()!.callback();
  host.dialogs.at(-1)!.element.querySelector('[data-status-published]').click();
  const records = host.dialogs.at(-1)!.element.querySelector('[data-records]') as InstanceType<typeof host.Element>;
  await vi.waitFor(() => expect(records.children).toHaveLength(1));
  records.children[0]!.children[1]!.children[1]!.click();
  const panel = host.dialogs.at(-1)!;
  await vi.waitFor(() => expect(callsTo(`/api/device/shares/${target.id}`).length).toBeGreaterThan(0));
  await vi.waitFor(() => expect(panel.element.querySelector('[data-status]').textContent)
    .toBe('这条分享已不可更新，请重新选择链接。'));
  expect(panel.element.querySelector('#syp-share-target').value).toBe('');
});

it.each(['share', 'blog'])('首次绑定中断后从原文继续 %s，核对前不上传', async action => {
  const origin = 'https://share.example.test';
  plugin.onunload();
  storage.set('siyuan-publish:device:v1', JSON.stringify({ origin }));
  plugin = new (SiyuanPublish as unknown as new () => typeof plugin)();
  Object.assign(plugin, { i18n: zh_CN });
  plugin.onload();
  const request = host.request.getMockImplementation()!;
  let disconnected = true;
  host.request.mockImplementation(async (url, init) => {
    const ok = (data: unknown) => Response.json({ code: 0, data });
    if (String(url).endsWith('/api/auth/device/info')) return ok({ service: 'siyuan-publish', origin, pairingReady: true });
    if (String(url).endsWith('/api/auth/device/start')) return ok({ deviceCode: 'a'.repeat(43), userCode: 'ABCD-2345',
      expiresAt: Date.now() + 60_000, verificationUrl: origin + '/admin/devices' });
    if (String(url).endsWith('/api/auth/device/status')) {
      if (disconnected) throw Error('offline');
      return ok({ state: 'awaitingClaim' });
    }
    if (String(url).endsWith('/api/auth/device/token')) return ok(device);
    return request(url, init);
  });
  host.setActiveEditor({ protyle: { block: { rootID: target.id }, notebookId: target.notebookId,
    title: { getText: () => '原文' } } });
  host.getTopBar()!.callback();
  host.dialogs.at(-1)!.homeButtons().find(button => button.dataset.homeAction === action)!.click();
  const setup = host.dialogs.at(-1)!;
  const bind = setup.element.querySelector('[data-bind]');
  setup.element.querySelector('[data-test-connection]').click();
  await vi.waitFor(() => expect(bind.disabled).toBe(false));
  bind.click();
  await vi.waitFor(() => expect(bind.textContent).toBe(zh_CN.resumePairing));
  expect(callsTo('/api/auth/device/token')).toHaveLength(0);
  disconnected = false;
  host.setActiveEditor(undefined);
  bind.click();
  await vi.waitFor(() => expect(setup.destroyed).toBe(true));
  const next = host.dialogs.at(-1)!.element;
  if (action === 'share') {
    expect(next.querySelector('[data-title]').textContent).toBe('原文');
    await vi.waitFor(() => expect(next.querySelector('#syp-share-target').value).toBe('new'));
  } else expect(next.querySelector('[data-blog-document]').textContent).toContain('原文');
  expect(callsTo('/api/auth/device/start')).toHaveLength(1);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
});
it('打开文档时首页显示标题，分享入口带入该文档', () => {
  host.setActiveEditor({ protyle: { block: { rootID: target.id }, notebookId: target.notebookId,
    title: { getText: () => '笔记' } } });
  host.getTopBar()!.callback();
  const home = host.dialogs.at(-1)!;
  expect(home.element.querySelector('[data-home-document]').textContent).toBe('当前文档：笔记');
  home.homeButtons().find(button => button.dataset.homeAction === 'share')!.click();
  expect(host.dialogs.at(-1)?.options.title).toBe('思源发布站');
  expect(host.dialogs.at(-1)?.element.querySelector('[data-title]').textContent).toBe('笔记');
  host.setActiveEditor(undefined);
});

it('右键面板同步出现，关闭重开后迟到的标题不会覆盖新目标', async () => {
  let resolveTitle!: (value: Awaited<ReturnType<typeof resolveBlogRootSource>>) => void;
  host.setActiveEditor({ protyle: { block: { rootID: '20261204120000-doc0002' }, notebookId: target.notebookId } });
  const menu = treeMenu();
  host.menuHandlers['open-menu-doctree']!({ detail: { type: 'doc', items: [target], menu } });
  vi.mocked(resolveBlogRootSource).mockReturnValueOnce(new Promise(resolve => { resolveTitle = resolve; }));
  menu.items.find(item => item.label === zh_CN.shareAndPublish)!.click();
  const first = host.dialogs.at(-1)!;
  expect(first.options.title).toBe(zh_CN.publishHome);
  expect(first.element.querySelector('[data-home-document]').textContent).toContain(target.id);
  expect(first.element.querySelector('[data-home-action="share"]').focused).toBe(true);
  expect(host.closeMenu).toHaveBeenCalledTimes(1);
  first.destroy();

  const nextTarget = { ...target, id: '20261204120000-doc0003' };
  const nextMenu = treeMenu();
  host.menuHandlers['open-menu-doctree']!({ detail: { type: 'doc', items: [nextTarget], menu: nextMenu } });
  nextMenu.items.find(item => item.label === zh_CN.shareAndPublish)!.click();
  const next = host.dialogs.at(-1)!;
  await vi.waitFor(() => expect(next.element.querySelector('[data-home-document]').textContent).toBe('当前文档：笔记'));
  resolveTitle({ notebookId: target.notebookId, path: '/', navName: '迟到的旧标题', hpath: '/迟到的旧标题' });
  await Promise.resolve();
  expect(first.destroyed).toBe(true);
  expect(next.destroyed).toBe(false);
  expect(next.element.querySelector('[data-home-document]').textContent).toBe('当前文档：笔记');
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
});

it.each(['me', 'protection', 'destinations', 'posts'])('首页的 %s 慢响应只等待关联区域，同篇在途查询复用', async (slow) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = host.request.getMockImplementation()!;
  const suffix = (name: string) => `/api/device/${name === 'me' ? 'me' : `${name}/${target.id}`}`;
  host.request.mockImplementation(async (url, options) => {
    if (new URL(String(url)).pathname === suffix(slow)) await gate;
    return original(url, options);
  });
  host.setActiveEditor({ protyle: { block: { rootID: target.id }, notebookId: target.notebookId } });
  host.menuHandlers['switch-protyle']!({});
  plugin.openForCurrentDocument();
  let panel = host.dialogs.at(-1)!;
  try {
    if (slow !== 'destinations') {
      await vi.waitFor(() => expect(panel.element.querySelector('[data-home-direct-status]').textContent).toBe(zh_CN.homeNoDirect));
    }
    if (slow !== 'posts') {
      await vi.waitFor(() => expect(panel.element.querySelector('[data-home-blog-status]').textContent).toBe(zh_CN.homeBlogUnpublished));
    }
    if (slow === 'me') expect(host.getTopBarElement()?.dataset.protection).toBe('checking');
    if (slow === 'posts') {
      panel.destroy();
      plugin.openForCurrentDocument();
      panel = host.dialogs.at(-1)!;
      await vi.waitFor(() => expect(panel.element.querySelector('[data-home-direct-status]').textContent).toBe(zh_CN.homeNoDirect));
    }
    for (const name of ['me', 'protection', 'destinations', 'posts']) expect(callsTo(suffix(name))).toHaveLength(1);
    expect(host.exportSelected).not.toHaveBeenCalled();
    expect(host.previewShare).not.toHaveBeenCalled();
    expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  } finally {
    release();
  }
  await vi.waitFor(() => expect(panel.element.querySelector('[data-home-blog-status]').textContent).toBe(zh_CN.homeBlogUnpublished));
  await vi.waitFor(() => expect(panel.element.querySelector('[data-home-direct-status]').textContent).toBe(zh_CN.homeNoDirect));
});

it('设备核实尚未结束时，手动刷新会重新读取已返回的状态', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = host.request.getMockImplementation()!;
  let paused = false;
  const protectionPath = `/api/device/protection/${target.id}`;
  host.request.mockImplementation(async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/device/me') await gate;
    if (path === protectionPath) return Response.json({ code: 0, data: { documentId: target.id, version: paused ? 2 : 1, paused } });
    return original(url, options);
  });
  host.setActiveEditor({ protyle: { block: { rootID: target.id }, notebookId: target.notebookId } });
  host.getTopBar()!.callback();
  const protection = host.dialogs.at(-1)!.element.querySelector('[data-protection]');
  const button = (label: string) => protection.children.find(child =>
    child.textContent === label || child.children.some(node => node.textContent === label));
  try {
    await vi.waitFor(() => expect(button(zh_CN.reviewPause)).toBeDefined());
    paused = true;
    button(zh_CN.refreshRecords)!.click();
    await vi.waitFor(() => expect(button(zh_CN.reviewResume)).toBeDefined());
    expect(callsTo(protectionPath)).toHaveLength(2);
    expect(callsTo(`/api/device/destinations/${target.id}`)).toHaveLength(2);
  } finally {
    release();
  }
  await vi.waitFor(() => expect(host.getTopBarElement()?.dataset.protection).toBe('paused'));
});

it('文档树右键分享会打开并带入所选笔记，笔记本仍保留博客操作', async () => {
  const menu = treeMenu();
  const menuItems = menu.items;
  const handler = host.menuHandlers['open-menu-doctree']!;
  const notebookId = '20261204120000-noteb00';

  handler({ detail: { type: 'doc', items: [{ id: target.id, notebookId }], menu } });
  expect(menu.roots.map(item => item.label)).toEqual([zh_CN.shareAndPublish, zh_CN.blogActions]);
  const blogItems = menu.roots[1]!.submenu!;
  expect(blogItems.map(item => item.type === 'separator' ? 'separator' : item.label)).toEqual([
    zh_CN.publishBlogTree, zh_CN.updateBlog, 'separator', zh_CN.setBlogRoot, zh_CN.enableAutoUpdate, zh_CN.readingBlogDraft,
  ]);
  expect(blogItems.every(item => !item.submenu)).toBe(true);
  const share = menuItems.find((item) => item.label === zh_CN.shareAndPublish);
  expect(share).toBeDefined();
  share!.click();
  expect(host.closeMenu).toHaveBeenCalledTimes(1);
  const shareDialog = host.dialogs.at(-1)!;
  expect(shareDialog.options.title).toBe(zh_CN.publishHome);
  expect(shareDialog.element.querySelector('[data-home-action="share"]').focused).toBe(true);
  await vi.waitFor(() => expect(shareDialog.element.querySelector('[data-home-document]').textContent).toBe('当前文档：笔记'));
  expect(shareDialog.options.content).toContain(zh_CN.homeDirectoryLinks);

  expect(menuItems.filter((item) => ['发到博客', '发布到博客（含子文档）'].includes(item.label))
    .map((item) => item.label)).toEqual(['发布到博客（含子文档）']);
  expect(menuItems.some((item) => item.label === '设为博客根目录')).toBe(true);
  await vi.waitFor(() => expect(menuItems.some((item) => item.label === '标记为博客草稿')).toBe(true));

  // 分享面板已占住 Dialog，先关闭再验证另一个入口。
  shareDialog.destroy();

  const blog = menuItems.find((item) => item.label === '发布到博客（含子文档）')!;
  blog.click();
  const canceled = host.dialogs.at(-1)!;
  expect(canceled.options.title).toBe('发布到博客（含子文档）');
  expect(canceled.options.content).toContain(zh_CN.blogPublishDescription);
  canceled.element.querySelector('[data-blog-cancel]').click();
  expect(canceled.destroyed).toBe(true);
  expect(callsTo('/api/publish/preview')).toHaveLength(0);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);

  blog.click();
  const blogDialog = host.dialogs.at(-1)!;
  await vi.waitFor(() => expect(blogDialog.element.querySelector('[data-blog-document]').textContent)
    .toBe('当前文档：笔记'));
  expect(callsTo('/api/publish/preview')).toHaveLength(0);
  blogDialog.element.querySelector('[data-blog-confirm]').click();
  await vi.waitFor(() => expect(host.dialogs.at(-1)?.nodes.get('[data-preview]')?.children).toHaveLength(4));
  expect(callsTo('/api/publish/preview')).toHaveLength(1);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  host.dialogs.at(-1)!.click('[data-cancel]');
  await vi.waitFor(() => expect(plugin.blogBusy).toBe(false));

  // 已首发的手动设备依旧先看真实清单，期间不提交发布。
  Object.assign(me, { autoPublish: false, autoPostDevice: null });
  blog.click();
  const manualDialog = host.dialogs.at(-1)!;
  manualDialog.element.querySelector('[data-blog-confirm]').click();
  await vi.waitFor(() => expect(host.dialogs.at(-1)?.options.title).toBe('核对博客发布清单'));
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  host.dialogs.at(-1)!.click('[data-confirm]');
  await vi.waitFor(() => expect(callsTo('/api/publish/jobs')).toHaveLength(1));
  expect(callsTo('/api/publish/preview')).toHaveLength(2);
  await vi.waitFor(() => expect(plugin.blogBusy).toBe(false));

  const notebookMenu = treeMenu();
  handler({ detail: { type: 'notebook', items: [{ id: notebookId, notebookId }], menu: notebookMenu } });
  expect(notebookMenu.roots.map(item => item.label)).toEqual([zh_CN.blogActions]);
  expect(notebookMenu.items.some(item => item.label === zh_CN.shareAndPublish || item.label === zh_CN.readingBlogDraft)).toBe(false);
  const publishNotebook = notebookMenu.items.find((item) => item.label === zh_CN.publishBlogTree)!;
  expect(publishNotebook).toBeDefined();
  publishNotebook.click();
  const notebookDialog = host.dialogs.at(-1)!;
  await vi.waitFor(() => expect(notebookDialog.element.querySelector('[data-blog-document]').textContent)
    .toContain('博客笔记本'));
  expect(notebookDialog.options.content).toContain('将发布整个笔记本');
  notebookDialog.element.querySelector('[data-blog-cancel]').click();
  expect(notebookDialog.destroyed).toBe(true);
  expect(callsTo('/api/publish/preview')).toHaveLength(2);
  expect(callsTo('/api/publish/jobs')).toHaveLength(1);
});

it('确认前保持忙碌并阻止重复发布，逐组展示标题，确认后记住轮次并上传同一清单', async () => {
  const publishing = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs).toHaveLength(1));
  expect(plugin.blogBusy).toBe(true);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  expect(JSON.parse(storage.get('siyuan-publish:device:v1')!)).not.toHaveProperty('jobId');
  await plugin.publishTree(target);
  expect(callsTo('/api/device/me')).toHaveLength(2);
  const dialog = host.dialogs[0]!;
  const [summary, ...sections] = dialog.nodes.get('[data-preview]')!.children;
  expect(summary!.textContent).toContain('扫描 1');
  expect(sections.map((section) => section.children[0]!.textContent)).toEqual(['新增 1 篇', '修改 1 篇', '撤下 1 篇']);
  expect(sections.slice(0, 3).map((section) => section.children[1]!.children[0]!.textContent))
    .toEqual(['<新标题>', '旧标题 → <新标题>（正文、附件或文章信息有变化）', '<新标题>']);
  dialog.click('[data-confirm]');
  await publishing;
  expect(storage.get(epochKey)).toBe('3');
  expect(plugin.blogBusy).toBe(false);
  expect(dialog.destroyed).toBe(true);
  const [url, request] = callsTo('/api/publish/jobs')[0]!;
  expect(new URL(String(url)).searchParams.get('previewEpoch')).toBe('3');
  const upload = request!.body as FormData;
  const manifest = JSON.parse(upload.get('manifest') as string);
  expect(JSON.parse(callsTo('/api/publish/preview')[0]![1]!.body as string))
    .toEqual({ target: manifest.target, documents: manifest.documents });
  // 已销毁 Dialog 的按钮不能再次触发生命周期回调。
  const destroy = vi.spyOn(dialog, 'destroy');
  dialog.click('[data-confirm]');
  dialog.click('[data-cancel]');
  expect(destroy).not.toHaveBeenCalled();
});

it.each(['cancel', 'close', 'unload'])('%s 结束确认时不上传、不记录轮次或任务，并清理忙碌状态', async (action) => {
  const publishing = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs).toHaveLength(1));
  if (action === 'cancel') host.dialogs[0]!.click('[data-cancel]');
  if (action === 'close') host.dialogs[0]!.destroy();
  if (action === 'unload') plugin.onunload();
  await publishing;
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  expect(storage.has(epochKey)).toBe(false);
  expect(JSON.parse(storage.get('siyuan-publish:device:v1')!)).not.toHaveProperty('jobId');
  expect(host.showMessage).toHaveBeenCalledWith('已取消发布，网站内容没有变化。');
  expect(plugin.blogBusy).toBe(false);
});

it.each(['same-epoch', 'manual-device'])('%s 时已发布的目录也先确认清单', async (mode) => {
  if (mode === 'same-epoch') storage.set(epochKey, '3');
  else Object.assign(me, { autoPublish: false, autoPostDevice: null });
  const publishing = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs).toHaveLength(1));
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  host.dialogs[0]!.click('[data-confirm]');
  await publishing;
  expect(callsTo('/api/publish/preview')).toHaveLength(1);
  expect(callsTo('/api/publish/jobs')).toHaveLength(1);
});

it('手动设备首发列出发布项和跳过原因，取消后重试才上传同一清单', async () => {
  Object.assign(me, { autoPublish: false, autoPostDevice: null });
  firstPublish = true;
  preview = { epoch: 3, added: [entry], modified: [], withdrawn: [] };
  scannedDrafts = [
    { id: '20261204120000-doc0002', title: '草稿', path: '/draft.sy', draft: true, ownDraft: true },
    { id: '20261204120000-doc0003', title: '草稿子篇', path: '/draft/child.sy', draft: true, ownDraft: false },
  ];
  const start = async (dialogCount: number) => {
    const item = host.dialogs[dialogCount - 1]!;
    const sections = item.nodes.get('[data-preview]')!.children.slice(1);
    return sections.map((section) => section.children[1]!.children.map(({ textContent }) => textContent));
  };
  const canceled = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs).toHaveLength(1));
  expect(await start(1)).toEqual([['笔记'], ['草稿（已标记为博客草稿）', '草稿子篇（上级文档是博客草稿）']]);
  host.dialogs[0]!.click('[data-cancel]');
  await canceled;
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  expect(storage.has(epochKey)).toBe(false);
  expect(JSON.parse(storage.get('siyuan-publish:device:v1')!)).not.toHaveProperty('jobId');

  const confirmed = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs).toHaveLength(2));
  expect(await start(2)).toEqual(await start(1));
  host.dialogs[1]!.click('[data-confirm]');
  await confirmed;
  expect(callsTo('/api/publish/jobs')).toHaveLength(1);
  const form = callsTo('/api/publish/jobs')[0]![1]!.body as FormData;
  const { target: scope, documents } = JSON.parse(form.get('manifest') as string);
  expect(JSON.parse(callsTo('/api/publish/preview')[1]![1]!.body as string)).toEqual({ target: scope, documents });
  expect(documents.map(({ title }: { title: string }) => title)).toEqual(['笔记']);
});

it('站点恢复到首发前时，本地有成功记录也必须确认', async () => {
  Object.assign(me, { autoPublish: false, autoPostDevice: null });
  storage.set(sourceKey, '1');
  firstPublish = true;
  preview = { epoch: 3, added: [entry], modified: [], withdrawn: [] };
  const publishing = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs.at(-1)?.options.title).toBe('确认博客首发'));
  host.dialogs.at(-1)!.click('[data-cancel]');
  await publishing;
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
});

it.each([false, true])('旧站未返回首发状态时按本机记录处理：%s', async (knownPublished) => {
  Object.assign(me, { autoPublish: false, autoPostDevice: null });
  firstPublish = undefined;
  if (knownPublished) storage.set(sourceKey, '1');
  const publishing = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs.at(-1)?.options.title).toBe(knownPublished ? '核对博客发布清单' : '确认博客首发'));
  host.dialogs.at(-1)!.click(knownPublished ? '[data-confirm]' : '[data-cancel]');
  await publishing;
  expect(callsTo('/api/publish/jobs')).toHaveLength(knownPublished ? 1 : 0);
});

it('导出期间接管的设备按新轮次显示差异，取消后不上载', async () => {
  Object.assign(me, { autoPublish: false, autoPostDevice: null });
  storage.set(sourceKey, '1');
  storage.set(epochKey, '3');
  onExport = () => {
    me = { ...me, autoPublish: true, autoPostDevice: 'current', otherAuthorizedDevices: false, epoch: 4 };
    preview.epoch = 4;
  };
  const publishing = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs.at(-1)?.options.title).toBe(zh_CN.confirmDeviceTakeover));
  host.dialogs.at(-1)!.click('[data-cancel]');
  await publishing;
  expect(storage.get(epochKey)).toBe('3');
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
});

it.each([true, false, undefined])('发布提示按成功结果的正文标记计数：%s', async (hasBody) => {
  Object.assign(me, { autoPublish: false, autoPostDevice: null });
  publishedPosts = [{ ...entry, url: '/blog/post', hasBody }];
  const publishing = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs).toHaveLength(1));
  host.dialogs[0]!.click('[data-confirm]');
  await publishing;
  expect(host.showMessage).toHaveBeenLastCalledWith(`已发布 ${hasBody === false ? 0 : 1} 篇文章。`, 6_000);
});

it('全量发布无差异时也展示清单并等待确认', async () => {
  preview = { epoch: 3, added: [], modified: [], withdrawn: [] };
  storage.set(epochKey, '2');
  const publishing = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs).toHaveLength(1));
  host.dialogs.at(-1)!.click('[data-confirm]');
  await publishing;
  expect(storage.get(epochKey)).toBe('3');
  expect(host.dialogs[0]!.nodes.get('[data-preview]')!.children.at(-1)?.children[0]?.textContent).toBe('不变 1 篇');
  expect(callsTo('/api/publish/jobs')).toHaveLength(1);
});

it.each(['request-failure', 'epoch-changed'])('%s 时显示错误并中止，不写轮次也不上传', async (mode) => {
  if (mode === 'request-failure') previewFails = true;
  else preview.epoch = 4;
  await plugin.publishTree(target);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  expect(storage.has(epochKey)).toBe(false);
  expect(host.dialogs).toHaveLength(0);
  expect(host.showMessage).toHaveBeenLastCalledWith(expect.any(String), 15_000, 'error');
  expect(plugin.blogBusy).toBe(false);
});

it('预览连接失败提示具体发布阶段，保留绑定且不上传', async () => {
  const normal = host.request.getMockImplementation()!;
  host.request.mockImplementation(async (url, options) => {
    if (String(url).split('?')[0]!.endsWith('/api/publish/preview')) throw new TypeError('network secret');
    return normal(url, options);
  });
  await plugin.publishTree(target);
  const [message, duration, type] = host.showMessage.mock.lastCall!;
  expect(message).toContain('发布预览');
  expect(message).toContain('耗时');
  expect(message).not.toContain('secret');
  expect(duration).toBe(15_000);
  expect(type).toBe('error');
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  expect(JSON.parse(storage.get('siyuan-publish:device:v1')!).device).toEqual(device);
});


it('目录自动更新开关写入内核读取的后台清单', async () => {
  const roots = () => host.petal.get('background-roots.json');
  const toggle = () => (plugin as unknown as { toggleAutoUpdate(target: DocTreeTarget): Promise<void> }).toggleAutoUpdate(target);
  await toggle();
  expect(roots()).toEqual([{ origin: 'https://share.example.test', deviceId: device.deviceId,
    notebookId: target.notebookId, path: '/', hpath: '/笔记' }]);
  await toggle();
  expect(roots()).toEqual([]);
});

it('旧版本的目录开关迁移到后台清单后清除本机键', async () => {
  const key = `siyuan-publish:auto-update:v1:https://share.example.test:${device.deviceId}:${target.notebookId}|/`;
  storage.set(key, '1');
  await (plugin as unknown as { migrateAutoUpdate(): Promise<void> }).migrateAutoUpdate();
  expect(host.petal.get('background-roots.json')).toEqual([{ origin: 'https://share.example.test',
    deviceId: device.deviceId, notebookId: target.notebookId, path: '/', hpath: '/笔记' }]);
  expect(storage.has(key)).toBe(false);
});

it('后台状态按固定分类码说明目录为什么没有更新', async () => {
  const text = (id: string) => (plugin as unknown as {
    backgroundStatusText(target: DocTreeTarget): Promise<string | undefined>;
  }).backgroundStatusText({ kind: 'doc', id, notebookId: target.notebookId });
  host.petal.set('background-status.json', { state: 'no-secret' });
  // 目录没开启自动更新时，后台状态与这篇文档无关。
  expect(await text(target.id)).toBeUndefined();
  host.petal.set('background-roots.json', [{ origin: 'https://share.example.test', deviceId: device.deviceId,
    notebookId: target.notebookId, path: '/', hpath: '/笔记' }]);
  expect(await text(target.id)).toBe(zh_CN.backgroundNoSecret);
  host.petal.set('background-status.json', { origin: 'https://share.example.test', deviceId: device.deviceId,
    state: 'error', code: 'FORBIDDEN' });
  expect(await text(target.id)).toBe(zh_CN.backgroundNotAutoDevice);
  // 旧格式缺身份的状态不能当成本机结论。
  host.petal.set('background-status.json', { state: 'error', code: 'FORBIDDEN' });
  expect(await text(target.id)).toBeUndefined();
  host.petal.set('background-status.json', { state: 'ready' });
  expect(await text(target.id)).toBeUndefined();
});

it('待确认篇目按站点和文档归属显示，其它篇成功不清掉原因', async () => {
  const text = () => (plugin as unknown as { backgroundStatusText(target: DocTreeTarget): Promise<string | undefined> })
    .backgroundStatusText(target);
  host.petal.set('background-roots.json', [{ origin: 'https://share.example.test', deviceId: device.deviceId,
    notebookId: target.notebookId, path: '/', hpath: '/笔记' }]);
  const state = { origin: 'https://share.example.test', deviceId: device.deviceId, state: 'ready', documents: [
    { id: target.id, notebookId: target.notebookId, path: `/${target.id}.sy`, title: '<动态文章>', code: 'DYNAMIC_SCOPE_EXPANDED' },
  ] };
  host.petal.set('background-status.json', state);
  expect(await text()).toBe(`<动态文章>：${zh_CN.backgroundScopeExpanded}`);
  host.petal.set('background-status.json', { ...state, origin: 'https://other.example.test' });
  expect(await text()).toBeUndefined();
});

it('快照确认只显示静态表格与查询文字，不执行笔记HTML', () => {
  const container = new host.Element();
  const blockId = '20261208120000-block01';
  const queryId = '20261208120000-query01';
  appendDynamicPreview(container as unknown as HTMLElement, [{
    documentId: target.id, notebookId: target.notebookId, title: '<文章>', hpath: '/', sourceUpdatedAt: 1, assets: [],
    html: `<div data-node-id="${queryId}"><p>查询文字</p><img src="assets/test.png" onerror="evil()"><script>evil()</script></div>`,
    av: [{ blockId, avId: blockId, viewId: blockId, viewType: 'table', columns: [{ id: 'name', name: '<表头>', type: 'text' }],
      rows: [{ id: 'row', cells: [{ text: '<img onerror=evil()>' }] }] }],
    dynamicScope: [{ blockId, kind: 'av', sourceId: blockId, viewId: blockId, rowIds: ['row'], fieldIds: ['name'], sourceIds: [] },
      { blockId: queryId, kind: 'query', sourceId: queryId, viewId: '', rowIds: [], fieldIds: [], sourceIds: [] }],
  }], '快照');
  const texts = (node: host.Element): string => node.textContent + node.children.map(texts).join('');
  expect(texts(container)).toContain('<表头><img onerror=evil()>');
  expect(texts(container)).toContain('查询文字');
  expect(texts(container)).not.toContain('<script>');
  expect(texts(container)).not.toContain('evil()</script>');
});

it('标草稿后保留线上文章，下线确认可取消且失败能重查', async () => {
  const publicationId = '00000000-0000-4000-8000-000000000022';
  onlinePost = { documentId: target.id, publicationId, title: '<合成文章>', alias: 'post',
    status: 'active', readable: true, autoUpdatePaused: false };
  await plugin.toggleDraft(target.id, true);
  const draft = host.dialogs.at(-1)!;
  const status = draft.element.querySelector('[data-draft-status]');
  await vi.waitFor(() => expect(status.textContent).toContain('线上版本仍可访问'));
  expect(callsTo('/api/device/posts/' + publicationId + '/withdraw')).toHaveLength(0);
  draft.element.querySelector('[data-draft-withdraw]').click();
  const cancel = host.dialogs.at(-1)!;
  expect(cancel.element.querySelector('[data-confirm-message]').textContent).toContain('只影响这一篇');
  expect(cancel.element.querySelector('[data-confirm-message]').textContent).toContain('<合成文章>');
  cancel.element.querySelector('[data-confirm-cancel]').click();
  await vi.waitFor(() => expect(draft.element.querySelector('[data-draft-withdraw]').disabled).toBe(false));
  expect(callsTo('/api/device/posts/' + publicationId + '/withdraw')).toHaveLength(0);
  postWithdrawFails = true;
  draft.element.querySelector('[data-draft-withdraw]').click();
  await vi.waitFor(() => expect(host.dialogs.at(-1)!.element.querySelector('[data-confirm-ok]').disabled).toBe(false));
  host.dialogs.at(-1)!.element.querySelector('[data-confirm-ok]').click();
  await vi.waitFor(() => expect(status.textContent).toContain('未能确认下线结果'));
  expect(draft.element.querySelector('[data-draft-retry]').hidden).toBe(false);
  postWithdrawFails = false;
  draft.element.querySelector('[data-draft-retry]').click();
  await vi.waitFor(() => expect(status.textContent).toContain('线上版本仍可访问'));
  draft.element.querySelector('[data-draft-withdraw]').click();
  await vi.waitFor(() => expect(host.dialogs.at(-1)!.element.querySelector('[data-confirm-ok]').disabled).toBe(false));
  host.dialogs.at(-1)!.element.querySelector('[data-confirm-ok]').click();
  await vi.waitFor(() => expect(status.textContent).toBe('文章已下线。'));
  expect(callsTo('/api/device/posts/' + publicationId + '/withdraw')).toHaveLength(2);
});

it.each(['unpublished', 'unknown', 'old-server'])('草稿 %s 状态不冒充仍在线', async (mode) => {
  if (mode === 'unknown') postReadFails = true;
  if (mode === 'old-server') onlinePost = { documentId: target.id, alias: 'post', status: 'active', autoUpdatePaused: false };
  await plugin.toggleDraft(target.id, true);
  const draft = host.dialogs.at(-1)!;
  await vi.waitFor(() => expect(draft.element.querySelector('[data-draft-status]').textContent)
    .toContain(mode === 'unpublished' ? '没有可阅读' : '暂时无法确认'));
  expect(draft.element.querySelector('[data-draft-withdraw]').hidden).toBe(true);
});

const oldIds = [target.id, '20261204120000-child01', '20261204120000-child02', '20261204120000-child03'];
const addedIds = ['20261204120000-child04', '20261204120000-child05'];
const sharedUrl = 'https://share.example.test/p/' + 'C'.repeat(22);
type SeededMember = { documentId: string; title: string; position: number; treePath: string | null };
type SeededShare = { revisionId: string; shareUrl: string; hasDirectory: boolean; membersComplete: boolean;
  members: SeededMember[]; publicationId?: string };
function seedMembers(complete = true) {
  documentShares = [{ revisionId: '00000000-0000-4000-8000-000000000033', shareUrl: sharedUrl,
    hasDirectory: true, membersComplete: complete, members: oldIds.map((documentId, position) => ({
      documentId, title: '旧文' + position, position,
      treePath: documentId === target.id ? '/' + target.id : '/' + target.id + '/' + documentId,
    })) }];
  plugin.open({ id: target.id, notebookId: target.notebookId, title: '笔记' });
  return host.dialogs.at(-1)!;
}

/** 已有链接支持自动更新，用于验证后台状态只在属于本机时才显示。 */
function seedAutoShare() {
  documentShares = [{ revisionId: '00000000-0000-4000-8000-000000000034', shareUrl: sharedUrl,
    publicationId: '00000000-0000-4000-8000-000000000044',
    hasDirectory: false, automaticShare: true, membersComplete: true,
    members: [{ documentId: target.id, title: '笔记', treePath: null, position: 0 }] }];
  plugin.open({ id: target.id, notebookId: target.notebookId, title: '笔记' });
  return host.dialogs.at(-1)!;
}

/** 当前线上分享的种子数据；基线变更用例直接替换成员和版本。 */
const seededShare = () => documentShares[0] as SeededShare;

/** 本地目录树：四篇已分享文档加两篇候选，顺序与成员位置一致。 */
function pickerDocuments() {
  return [
    { documentId: target.id, title: '旧文0', hpath: '/笔记', treePath: '/' + target.id },
    ...oldIds.slice(1).map((documentId, index) => ({ documentId, title: '旧文' + (index + 1),
      hpath: '/笔记/旧文' + (index + 1), treePath: '/' + target.id + '/' + documentId })),
    ...addedIds.map((documentId, index) => ({ documentId, title: '新文' + index,
      hpath: '/笔记/新文' + index, treePath: '/' + target.id + '/' + documentId })),
  ];
}

async function openSharePicker(panel: ReturnType<typeof seedMembers>) {
  host.previewShare.mockResolvedValue(pickerDocuments());
  const picker = panel.element.querySelector('[data-picker-list]');
  panel.element.querySelector('[data-share-add]').click();
  await vi.waitFor(() => expect(picker.children).toHaveLength(6));
  return picker;
}

async function reviewSharePicker(panel: ReturnType<typeof seedMembers>) {
  const action = panel.element.querySelector('[data-picker-action]');
  action.click();
  await vi.waitFor(() => expect(action.textContent).toContain('确认更新'));
  return action;
}

function pickerChoice(picker: Awaited<ReturnType<typeof openSharePicker>>, index: number) {
  return picker.children[index]!.children[0]!.children[0]!;
}

it('分享更新按原 4 篇加入 2 篇，核对一次后更新原链接', async () => {
  const panel = seedMembers();
  const list = panel.element.querySelector('[data-share-list]');
  await vi.waitFor(() => expect(list.children).toHaveLength(4));
  expect(host.previewShare).not.toHaveBeenCalled();
  expect(list.children.every((row) => row.children[0]!.children[0]!.checked)).toBe(true);
  const picker = await openSharePicker(panel);
  // 根文档是链接本身，不能在这里取消勾选。
  expect(pickerChoice(picker, 0).disabled).toBe(true);
  const counts = panel.element.querySelector('[data-picker-count]');
  expect(counts.textContent).toBe('原 4 篇，新增 0 篇，移除 0 篇，更新后 4 篇');
  for (const index of [4, 5]) {
    const choice = pickerChoice(picker, index);
    choice.checked = true; choice.dispatchEvent(new Event('change'));
  }
  // 勾选只改草稿，计数立即反馈，但还没有上传。
  expect(counts.textContent).toBe('原 4 篇，新增 2 篇，移除 0 篇，更新后 6 篇');
  const action = panel.element.querySelector('[data-picker-action]');
  action.click();
  await vi.waitFor(() => expect(action.textContent).toContain('确认更新'));
  expect(host.exportSelected.mock.calls.at(-1)![2].map((doc: { documentId: string }) => doc.documentId))
    .toEqual([target.id, oldIds[1], oldIds[2], oldIds[3], addedIds[0], addedIds[1]]);
  expect(list.children.map((row) => row.textContent)).toEqual([
    '保留 · 旧文0', '保留 · 旧文1', '保留 · 旧文2', '保留 · 旧文3', '新增 · 新文0', '新增 · 新文1',
  ]);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  // 返回修改清单保留勾选草稿。
  panel.element.querySelector('[data-picker-back]').click();
  expect(picker.children.filter((row) => row.children[0]!.children[0]!.checked)).toHaveLength(6);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  action.click();
  await vi.waitFor(() => expect(action.textContent).toContain('确认更新'));
  const original = host.request.getMockImplementation()!;
  host.request.mockImplementation(async (url, options) => {
    if (/\/api\/publish\/jobs\/[^/]+$/.test(String(url))) {
      return Response.json({ code: 0, data: { jobId: new URL(String(url)).pathname.split('/').at(-1),
        state: 'done', shareUrl: sharedUrl, documentCount: 6 } });
    }
    return original(url, options);
  });
  action.click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-result]').hidden).toBe(false));
  expect(panel.element.querySelector('[data-publish-form]').hidden).toBe(true);
  expect(panel.element.querySelector('[data-result-count]').textContent).toBe('已分享 6 篇文档');
  expect(panel.element.querySelector('#syp-link').value).toBe(sharedUrl);
  expect(openedLinks.some((link) => link.clicked)).toBe(false);
  panel.element.querySelector('[data-result-done]').click();
  expect(panel.destroyed).toBe(true);
});

it('核对导出失败时在整窗里说明原因并保留草稿，不上传', async () => {
  const panel = seedMembers();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-list]').children).toHaveLength(4));
  const picker = await openSharePicker(panel);
  const choice = pickerChoice(picker, 4);
  choice.checked = true; choice.dispatchEvent(new Event('change'));
  host.exportSelected.mockImplementationOnce(async (...args) => { args[7]('新文0', new Error('暂时无法读取')); });
  panel.element.querySelector('[data-picker-action]').click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-picker-status]').textContent).toContain('新文0'));
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  // 草稿没有被清掉：候选仍勾选，计数保留。
  expect(pickerChoice(picker, 4).checked).toBe(true);
  expect(panel.element.querySelector('[data-picker-count]').textContent).toBe('原 4 篇，新增 1 篇，移除 0 篇，更新后 5 篇');
});

it('核对后其他设备做了相同变更时合并意图并更新原链接', async () => {
  const panel = seedMembers();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-list]').children).toHaveLength(4));
  const picker = await openSharePicker(panel);
  const choice = pickerChoice(picker, 4);
  choice.checked = true; choice.dispatchEvent(new Event('change'));
  const action = await reviewSharePicker(panel);
  // 其他设备也把同一篇文档加入分享，属于相同变更，直接合并。
  documentShares = [{ ...seededShare(), revisionId: '00000000-0000-4000-8000-000000000035',
    members: [...seededShare().members, { documentId: addedIds[0], title: '新文0',
      treePath: '/' + target.id + '/' + addedIds[0], position: 4 }] }];
  const original = host.request.getMockImplementation()!;
  host.request.mockImplementation(async (url, options) => {
    if (String(url).includes('/api/device/related-shares/')) {
      // 老站没有相关链接接口：只有真实 404 才允许沿用旧策略。
      return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
    }
    if (/\/api\/publish\/jobs\/[^/]+$/.test(String(url))) {
      return Response.json({ code: 0, data: { jobId: new URL(String(url)).pathname.split('/').at(-1),
        state: 'done', shareUrl: sharedUrl, documentCount: 5 } });
    }
    return original(url, options);
  });
  action.click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-result]').hidden).toBe(false));
  expect(panel.element.querySelector('[data-result-count]').textContent).toBe('已分享 5 篇文档');
  expect(panel.element.querySelector('[data-picker-status]').textContent).toBe('');
});

it('核对后线上新增未核对文档时列出实质冲突，再确认才更新', async () => {
  const panel = seedMembers();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-list]').children).toHaveLength(4));
  const picker = await openSharePicker(panel);
  const choice = pickerChoice(picker, 4);
  choice.checked = true; choice.dispatchEvent(new Event('change'));
  const action = await reviewSharePicker(panel);
  // 其他设备抢先加入了一篇作者没有核对的文档。
  documentShares = [{ ...seededShare(), revisionId: '00000000-0000-4000-8000-000000000035',
    members: [...seededShare().members, { documentId: addedIds[1], title: '新文1',
      treePath: '/' + target.id + '/' + addedIds[1], position: 4 }] }];
  // 新站返回严格的相关链接元数据；跟随策略来自同一份最新清单。
  const related = { ...seededShare(), publicationId: '00000000-0000-4000-8000-000000000044',
    rootDocumentId: target.id, notebookId: target.notebookId, rootTitle: '笔记', remark: '', updatedAt: 1,
    visibility: 'link', latestFailure: null,
    workflow: { enabled: false, scope: 'tree', rootPath: '/' + target.id, enabledAt: null, version: 0,
      excludedIds: [], baselineIds: [target.id] } };
  const original = host.request.getMockImplementation()!;
  host.request.mockImplementation(async (url, options) => {
    if (String(url).includes('/api/device/related-shares/')) {
      return Response.json({ code: 0, data: { shares: [related] } });
    }
    if (/\/api\/publish\/jobs\/[^/]+$/.test(String(url))) {
      return Response.json({ code: 0, data: { jobId: new URL(String(url)).pathname.split('/').at(-1),
        state: 'done', shareUrl: sharedUrl, documentCount: 6 } });
    }
    return original(url, options);
  });
  action.click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-picker-status]').textContent).toContain('其他设备已更新'));
  expect(picker.children.map((row) => row.textContent)).toEqual(['其他设备已加入 · 新文1']);
  expect(panel.element.querySelector('[data-picker-count]').textContent).toBe('原 5 篇，新增 1 篇，移除 0 篇，更新后 6 篇');
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  // 核对冲突清单后再次确认，才把重算后的清单提交到原链接。
  action.click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-result]').hidden).toBe(false));
  expect(panel.element.querySelector('[data-result-count]').textContent).toBe('已分享 6 篇文档');
});

it.each(['核对后', '上传中'])('%s更换自动发布设备时，停止提交并保留资料集新增选择', async stage => {
  const panel = seedMembers();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-list]').children).toHaveLength(4));
  const picker = await openSharePicker(panel);
  for (const index of [4, 5]) {
    const choice = pickerChoice(picker, index);
    choice.checked = true;
    choice.dispatchEvent(new Event('change'));
  }
  const action = await reviewSharePicker(panel);
  const original = host.request.getMockImplementation()!;
  if (stage === '核对后') me = { ...me, epoch: 4 };
  else host.request.mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname === '/api/publish/jobs') {
      me = { ...me, epoch: 4 };
      return Response.json({ code: 'EPOCH_STALE' }, { status: 409 });
    }
    return original(url, init);
  });
  action.click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-picker-status]').textContent).toContain('自动发布设备'));
  expect(callsTo('/api/publish/jobs')).toHaveLength(stage === '核对后' ? 0 : 1);
  expect(pickerChoice(picker, 4).checked && pickerChoice(picker, 5).checked).toBe(true);
  await reviewSharePicker(panel);
  expect(callsTo('/api/publish/jobs')).toHaveLength(stage === '核对后' ? 0 : 1);
});

it('上传未受理时在同一核对页显示错误并可重试同一任务', async () => {
  const panel = seedMembers();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-list]').children).toHaveLength(4));
  const picker = await openSharePicker(panel);
  const choice = pickerChoice(picker, 4);
  choice.checked = true; choice.dispatchEvent(new Event('change'));
  const action = await reviewSharePicker(panel);
  let rejected = true;
  const submittedIds: string[] = [];
  let accepted = false;
  const original = host.request.getMockImplementation()!;
  host.request.mockImplementation(async (url, options) => {
    const path = new URL(String(url)).pathname;
    // 503 明确未受理：保留核对页，由同一任务重试。
    if (path === '/api/publish/jobs' && options?.method === 'POST') {
      const { jobId } = JSON.parse(String((options.body as FormData).get('manifest')));
      submittedIds.push(jobId);
      if (rejected) { rejected = false; return Response.json({ code: 'SERVICE_UNAVAILABLE' }, { status: 503 }); }
      accepted = true;
      return Response.json({ code: 0, data: { jobId } });
    }
    if (/\/api\/publish\/jobs\/[^/]+$/.test(path)) {
      if (!accepted) return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
      return Response.json({ code: 0, data: { jobId: path.split('/').at(-1),
        state: 'done', shareUrl: sharedUrl, documentCount: 5 } });
    }
    return original(url, options);
  });
  action.click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-picker-status]').textContent).not.toBe(''));
  expect(panel.element.querySelector('[data-result]').hidden).toBe(true);
  expect(action.textContent).toBe('重试同一次上传');
  action.click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-result]').hidden).toBe(false));
  expect(submittedIds).toHaveLength(2);
  expect(submittedIds[1]).toBe(submittedIds[0]);
  expect(callsTo('/api/publish/jobs').map(([url]) => new URL(String(url)).searchParams.get('previewEpoch'))).toEqual(['3', '3']);
  expect(panel.element.querySelector('[data-result-count]').textContent).toBe('已分享 5 篇文档');
  expect(panel.element.querySelector('#syp-link').value).toBe(sharedUrl);
});

it('更新成功返回其他链接时不报成功，保留核对页可重试', async () => {
  const panel = seedMembers();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-list]').children).toHaveLength(4));
  const picker = await openSharePicker(panel);
  const choice = pickerChoice(picker, 4);
  choice.checked = true; choice.dispatchEvent(new Event('change'));
  const action = await reviewSharePicker(panel);
  const original = host.request.getMockImplementation()!;
  host.request.mockImplementation(async (url, options) => {
    if (/\/api\/publish\/jobs\/[^/]+$/.test(String(url))) {
      return Response.json({ code: 0, data: { jobId: new URL(String(url)).pathname.split('/').at(-1),
        state: 'done', shareUrl: 'https://share.example.test/p/' + 'D'.repeat(22), documentCount: 5 } });
    }
    return original(url, options);
  });
  action.click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-picker-status]').textContent).not.toBe(''));
  expect(panel.element.querySelector('[data-result]').hidden).toBe(true);
  expect(panel.element.querySelector('#syp-link').value).toBe('');
  expect(action.textContent).toBe('重试同一次上传');
});

it('核对后链接失效时停止更新并保留选择结果', async () => {
  const panel = seedMembers();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-list]').children).toHaveLength(4));
  const picker = await openSharePicker(panel);
  const choice = pickerChoice(picker, 4);
  choice.checked = true; choice.dispatchEvent(new Event('change'));
  const action = await reviewSharePicker(panel);
  documentShares = [];
  action.click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-status]').textContent).toContain('这条分享已不可更新'));
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
});

it('跟随策略排除的分支标明不跟随，线上成员仍可手动移除', async () => {
  documentShares = [{ revisionId: '00000000-0000-4000-8000-000000000033', shareUrl: sharedUrl,
    hasDirectory: true, membersComplete: true, members: oldIds.map((documentId, position) => ({
      documentId, title: '旧文' + position, position,
      treePath: documentId === target.id ? '/' + target.id : '/' + target.id + '/' + documentId,
    })) }];
  host.previewShare.mockResolvedValue([...pickerDocuments(), { documentId: '20261204120000-child06',
    title: '子文档', hpath: '/笔记/新文0/子文档', treePath: `/${target.id}/${addedIds[0]}/20261204120000-child06` }]);
  const workflowShare = { ...seededShare(), publicationId: '00000000-0000-4000-8000-000000000044',
    rootDocumentId: target.id, notebookId: target.notebookId, rootTitle: '笔记', remark: '', updatedAt: 1,
    visibility: 'link', latestFailure: null,
    workflow: { enabled: true, scope: 'tree', rootPath: '/' + target.id, enabledAt: 1, version: 1,
      excludedIds: [oldIds[1], addedIds[0]], baselineIds: [target.id] } };
  (plugin as unknown as { open(target: unknown, url?: string, mode?: string, workflow?: unknown,
    proposedAdditions?: readonly string[]): void })
    .open({ id: target.id, notebookId: target.notebookId, title: '笔记' }, sharedUrl, 'manage', workflowShare,
      [addedIds[0], addedIds[1]]);
  const panel = host.dialogs.at(-1)!;
  const picker = panel.element.querySelector('[data-picker-list]');
  await vi.waitFor(() => expect(picker.children).toHaveLength(7));
  const rowOf = (documentId: string) => picker.children.find((row) => row.dataset.member === documentId)!;
  // 首页展示过的候选预勾选，但被排除的候选不会因预勾选而被重新纳入。
  expect(rowOf(addedIds[1]).children[0]!.children[0]!.checked).toBe(true);
  expect(rowOf(addedIds[0]).children[0]!.children[0]!.checked).toBe(false);
  expect(panel.element.querySelector('[data-picker-count]').textContent).toContain('新增 1 篇');
  // 已在线成员标记不跟随，但仍可取消勾选移除。
  const onlineChoice = rowOf(oldIds[1]).children[0]!.children[0]!;
  expect(rowOf(oldIds[1]).children[0]!.children.some((child) => child.textContent === '已排除')).toBe(true);
  expect(onlineChoice.disabled).toBe(false);
  onlineChoice.checked = false; onlineChoice.dispatchEvent(new Event('change'));
  expect(panel.element.querySelector('[data-picker-count]').textContent).toContain('移除 1 篇');
  // 未在线的排除分支不能在这里重新纳入，整支勾选也被阻止。
  expect(rowOf(addedIds[0]).children[0]!.children[0]!.disabled).toBe(true);
  expect(rowOf('20261204120000-child06').children[0]!.children[0]!.disabled).toBe(true);
  expect(rowOf(addedIds[0]).children[1]!.disabled).toBe(true);
  // 本地一处提示说明重新纳入要先回首页链接设置。
  const policy = panel.element.querySelector('[data-picker-policy]');
  expect(policy.hidden).toBe(false);
  expect(policy.textContent).toContain('链接设置');
});

const newPublicationId = '00000000-0000-4000-8000-000000000044';
const newSharedUrl = 'https://share.example.test/p/' + 'N'.repeat(22);
function newSharePanel(mode: 'supported' | 'unsupported' | 'different-link' | 'failed' = 'supported') {
  const original = host.request.getMockImplementation()!;
  host.request.mockImplementation(async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/api/publish/jobs') && options?.method === 'POST') {
      const { jobId } = JSON.parse((options.body as FormData).get('manifest') as string);
      // 与真站一样，只有首次发布成功后，查询才返回新建链接的合法标识和成员。
      documentShares = [{ publicationId: newPublicationId, revisionId: '00000000-0000-4000-8000-000000000045',
        shareUrl: mode === 'different-link' ? sharedUrl : newSharedUrl, hasDirectory: false, membersComplete: true,
        members: [{ documentId: target.id, title: '笔记', treePath: null, position: 0 }] }];
      return Response.json({ code: 0, data: { jobId, state: 'queued' } });
    }
    if (/\/api\/publish\/jobs\/[^/]+$/.test(path)) {
      return Response.json({ code: 0, data: { jobId: path.split('/').at(-1), ...(mode === 'failed'
        ? { state: 'failed', errorCode: 'INVALID_MANIFEST' }
        : { state: 'done', shareUrl: newSharedUrl, documentCount: 1 }) } });
    }
    if (path.includes('/api/device/shares/') && (options?.method ?? 'GET') === 'GET') {
      return Response.json({ code: 0, data: { shares: documentShares, automaticShare: mode !== 'unsupported' } });
    }
    return original(url, options);
  });
  plugin.open({ id: target.id, notebookId: target.notebookId, title: '笔记' });
  const panel = host.dialogs.at(-1)!;
  panel.element.querySelector('#syp-visibility').value = 'link';
  panel.element.querySelector('#syp-expiry').value = 'never';
  return panel;
}

it('访问方式直接说明哪些信息可能进入链接预览卡片', () => {
  const content = newSharePanel().options.content;
  expect(content).toContain(zh_CN.shareVisibilityLinkOption);
  expect(content).toContain(zh_CN.shareVisibilityPublicOption);
  expect(content).toContain(zh_CN.shareVisibilityPasswordOption);
});

it('新建分享仅核对后开放读者预览，密码单独复制且不落入任务记录', async () => {
  const panel = newSharePanel();
  const get = (selector: string) => panel.element.querySelector(selector);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await vi.waitFor(() => expect(get('[data-action]').disabled).toBe(false));
  expect(get('[data-share-reader]').hidden).toBe(true);
  get('#syp-visibility').value = 'password';
  get('#syp-password').value = 'sample-private-pass';
  get('[data-action]').click();
  await vi.waitFor(() => expect(get('[data-share-reader]').hidden).toBe(false));
  expect(callsTo('/api/publish/review/share')).toHaveLength(0);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  get('[data-action]').click();
  await vi.waitFor(() => expect(get('[data-result]').hidden).toBe(false));
  expect(get('[data-copy-password]').hidden).toBe(false);
  get('[data-copy-password]').click();
  expect(writeText).toHaveBeenCalledWith('sample-private-pass');
  get('[data-copy]').click();
  expect(writeText).toHaveBeenLastCalledWith(newSharedUrl);
  expect(get('#syp-password').value).toBe('');
  expect(JSON.stringify([...storage])).not.toContain('sample-private-pass');
});
it.each(['mobile', 'browser-mobile'])('手机端 %s 可以手动分享和发布博客，不引导本机后台更新', async frontend => {
  host.frontend.mockReturnValue(frontend);
  const menu = treeMenu();
  host.menuHandlers['open-menu-doctree']!({ detail: { type: 'doc', items: [target], menu } });
  const labels = menu.items.map(item => item.label);
  expect(menu.roots.map(item => item.label)).toEqual([zh_CN.shareAndPublish, zh_CN.blogActions]);
  expect(labels).toContain(zh_CN.publishBlogTree);
  expect(labels).not.toContain(zh_CN.enableAutoUpdate);
  const panel = newSharePanel();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').disabled).toBe(false));
  expect(panel.element.querySelector('[data-share-auto-group]').hidden).toBe(true);
  panel.element.querySelector('[data-action]').click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').textContent).toContain('确认'));
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
});
it.each([false, true])('新建分享勾选 %s 只在发布成功后为该链接登记自动更新', async (enabled) => {
  const panel = newSharePanel();
  const stored = [{ origin: 'https://share.example.test', deviceId: device.deviceId,
    publicationId: '00000000-0000-4000-8000-000000000033', documentId: target.id, notebookId: target.notebookId }];
  host.petal.set(autoSharesFile, stored);
  const checkbox = panel.element.querySelector('[data-share-auto]');
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').disabled).toBe(false));
  expect(panel.element.querySelector('[data-share-auto-row]').hidden).toBe(false);
  expect(checkbox.checked).toBe(false);
  expect(panel.element.querySelector('[data-share-auto-status]').textContent).toBe(zh_CN.shareAutoStateUnknown);
  expect(panel.element.querySelector('[data-config-help]').hidden).toBe(true);
  expect(panel.element.querySelector('[data-share-auto-status]').hidden).toBe(true);
  checkbox.checked = enabled;
  (checkbox as unknown as HTMLInputElement).onchange?.(new Event('change'));
  await vi.waitFor(() => expect(panel.element.querySelector('[data-config-help]').hidden).toBe(!enabled));
  expect(panel.element.querySelector('[data-share-auto-status]').hidden).toBe(!enabled);
  expect(host.petal.get(autoSharesFile)).toEqual(stored);
  panel.element.querySelector('[data-action]').click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').textContent).toContain('确认'));
  // 改按钮文字不能把前面的图标一起清掉。
  const actionButton = panel.element.querySelector('[data-action]');
  expect(actionButton.children).toContain(actionButton.querySelector('.syp-button-icon'));
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  panel.element.querySelector('[data-action]').click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-result]').hidden).toBe(false));
  expect(panel.element.querySelector('#syp-link').value).toBe(newSharedUrl);
  expect(host.petal.get(autoSharesFile)).toEqual(enabled ? [...stored, { ...stored[0], publicationId: newPublicationId, flags: { body: true, follow: false } }] : stored);
  expect(panel.element.querySelector('[data-result-auto]').hidden).toBe(!enabled);
  if (enabled) expect(panel.element.querySelector('[data-result-auto]').textContent).toContain('已开启');
});

it.each(['unsupported', 'different-link', 'failed'] as const)('新建分享 %s 时不误授权且说明结果', async (mode) => {
  const panel = newSharePanel(mode);
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').disabled).toBe(false));
  const checkbox = panel.element.querySelector('[data-share-auto]');
  checkbox.checked = true;
  (checkbox as unknown as HTMLInputElement).onchange?.(new Event('change'));
  panel.element.querySelector('[data-action]').click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').textContent).toContain('确认'));
  panel.element.querySelector('[data-action]').click();
  if (mode === 'failed') {
    await vi.waitFor(() => expect(panel.element.querySelector('[data-status]').textContent).not.toBe(''));
    expect(panel.element.querySelector('#syp-link').value).toBe('');
  } else {
    await vi.waitFor(() => expect(panel.element.querySelector('[data-result]').hidden).toBe(false));
    expect(panel.element.querySelector('#syp-link').value).toBe(newSharedUrl);
    expect(panel.element.querySelector('[data-result-auto]').textContent).toContain('未能开启');
  }
  expect(host.petal.get(autoSharesFile)).toBeUndefined();
});

it.each<[string, unknown, keyof typeof zh_CN]>([
  ['其他设备', { origin: 'https://other.example.test', deviceId: '00000000-0000-4000-8000-000000000099', failures: {} }, 'shareAutoStateOtherDevice'],
  ['匹配的历史记录仍须本机核验', { origin: 'https://share.example.test', deviceId: device.deviceId, failures: {} }, 'shareAutoStateUnknown'],
  ['身份不明的旧损坏记录', { broken: true }, 'shareAutoStateUnknown'],
])('新建分享的后台状态按当前设备判定：%s', async (_name, status, key) => {
  const panel = newSharePanel();
  host.petal.set(autoShareStatusFile, status);
  // 状态文件在面板打开后才写入，触发一次切换刷新重新读取。
  panel.element.querySelector('#syp-share-target').dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-auto-status]').textContent)
    .toBe(zh_CN[key]));
});

it('已有分享缺少本机后台状态时显示无法确认，不显示就绪', async () => {
  const panel = seedAutoShare();
  const select = panel.element.querySelector('#syp-share-target');
  await vi.waitFor(() => expect(select.value).not.toBe(''));
  select.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-auto-status]').textContent)
    .toBe(zh_CN.shareAutoStateUnknown));
});

it('已有分享的后台状态属于其他设备时提示重新复制配置', async () => {
  host.petal.set(autoShareStatusFile, { origin: 'https://other.example.test',
    deviceId: '00000000-0000-4000-8000-000000000099', failures: {} });
  const panel = seedAutoShare();
  const select = panel.element.querySelector('#syp-share-target');
  await vi.waitFor(() => expect(select.value).not.toBe(''));
  select.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-auto-status]').textContent)
    .toBe(zh_CN.shareAutoStateOtherDevice));
});

it('另建链接的勾选不会沿用已有分享的开启状态', async () => {
  const panel = seedMembers();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-list]').children).toHaveLength(oldIds.length));
  const checkbox = panel.element.querySelector('[data-share-auto]');
  checkbox.checked = true;
  const select = panel.element.querySelector('#syp-share-target');
  select.value = 'new';
  select.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-auto-row]').hidden).toBe(false));
  expect(checkbox.checked).toBe(false);
  expect(host.petal.get(autoSharesFile)).toBeUndefined();
});

it('新建勾选后取消发布不会写入授权', async () => {
  const panel = newSharePanel();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').disabled).toBe(false));
  const checkbox = panel.element.querySelector('[data-share-auto]');
  checkbox.checked = true;
  (checkbox as unknown as HTMLInputElement).onchange?.(new Event('change'));
  panel.element.querySelector('[data-action]').click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').textContent).toContain('确认'));
  panel.element.querySelector('[data-close]').click();
  expect(host.petal.get(autoSharesFile)).toBeUndefined();
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
});

it('新建分享已上传时关闭再打开面板，仍只为原任务链接开启', async () => {
  const panel = newSharePanel();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const original = host.request.getMockImplementation()!;
  host.request.mockImplementation(async (url, options) => {
    if (/\/api\/publish\/jobs\/[^/]+$/.test(new URL(String(url)).pathname)) await gate;
    return original(url, options);
  });
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').disabled).toBe(false));
  const checkbox = panel.element.querySelector('[data-share-auto]');
  checkbox.checked = true;
  (checkbox as unknown as HTMLInputElement).onchange?.(new Event('change'));
  panel.element.querySelector('[data-action]').click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').textContent).toContain('确认'));
  panel.element.querySelector('[data-action]').click();
  await vi.waitFor(() => expect(callsTo('/api/publish/jobs')).toHaveLength(1));
  panel.element.querySelector('[data-close]').click();
  release();
  await vi.waitFor(() => expect(host.petal.get(autoSharesFile)).toEqual([{ origin: 'https://share.example.test',
    deviceId: device.deviceId, publicationId: newPublicationId, documentId: target.id, notebookId: target.notebookId,
    flags: { body: true, follow: false } }]));
  plugin.open({ id: target.id, notebookId: target.notebookId, title: '笔记' });
  await vi.waitFor(() => expect(host.dialogs.at(-1)!.element.querySelector('#syp-link').value).toBe(newSharedUrl));
});

it('旧分享缺失完整清单时展示已知成员但阻止更新', async () => {
  const panel = seedMembers(false);
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-list]').children).toHaveLength(4));
  expect(panel.element.querySelector('[data-action]').disabled).toBe(true);
  panel.element.querySelector('[data-action]').click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-action]').disabled).toBe(true));
  expect(host.exportSelected).not.toHaveBeenCalled();
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
});

it('旧成员读取失败不会上传，并列明成员允许重新核对', async () => {
  const panel = seedMembers();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-list]').children).toHaveLength(4));
  host.exportSelected.mockImplementationOnce(async (...args) => { args[7]('旧文1', new Error('暂时无法读取')); });
  panel.element.querySelector('[data-action]').click();
  await vi.waitFor(() => expect(panel.element.querySelector('[data-share-count]').textContent).toContain('旧文1'));
  expect(panel.element.querySelector('[data-status]').textContent).toContain('恢复无法读取');
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
});
