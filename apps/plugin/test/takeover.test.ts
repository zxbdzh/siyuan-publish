import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import SiyuanPublish from '../src/index.js';
import zh_CN from '../src/i18n/zh_CN.json' with { type: 'json' };
import type { DocTreeTarget } from '../src/blog-root.js';

// 用最小宿主替身验证发布入口与 Dialog 生命周期，无需启动思源或引入 DOM 依赖。
const host = vi.hoisted(() => {
  class Element extends EventTarget {
    children: Element[] = [];
    textContent = '';
    className = '';
    value = '';
    hidden = false;
    disabled = false;
    setAttribute(name: string, _value: string) { if (name === 'disabled') this.disabled = true; }
    removeAttribute(name: string) { if (name === 'disabled') this.disabled = false; }
    href = '';
    clicked = false;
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
    select() {}
    click() { this.clicked = true; this.onclick?.(); }
  }
  const dialogs: Dialog[] = [];
  const menuHandlers: Record<string, (event: unknown) => void> = {};
  let topBar: { callback: () => void } | undefined;
  class Dialog {
    nodes = new Map(['[data-preview]', '[data-confirm]', '[data-cancel]'].map((key) => [key, new Element()]));
    element = new Element();
    destroyed = false;
    constructor(readonly options: { destroyCallback: () => void; title?: string; content?: string }) {
      dialogs.push(this);
      this.element.found = this.nodes;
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
  class Plugin {
    addTopBar(options: { callback: () => void }) { topBar = options; }
    addCommand() {}
    eventBus = { on: (name: string, handler: (event: unknown) => void) => { menuHandlers[name] = handler; } };
  }
  // 活动编辑器由各用例注入，首页要据此显示当前文档标题。
  let activeEditor: unknown;
  return { Element, Dialog, Plugin, dialogs, menuHandlers, getTopBar: () => topBar,
    getActiveEditor: () => activeEditor, setActiveEditor: (value: unknown) => { activeEditor = value; },
    showMessage: vi.fn(), request: vi.fn<typeof fetch>(),
    readDraft: vi.fn(async (_id: string) => false), setDraft: vi.fn(async (_id: string, _draft: boolean) => undefined) };
});

vi.mock('siyuan', () => ({
  Plugin: host.Plugin, Dialog: host.Dialog, showMessage: host.showMessage,
  getActiveEditor: () => host.getActiveEditor(), getFrontend: () => ['desktop'],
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
    resolveBlogRootSource: async () => ({ notebookId: 'notebook', path: '/', navName: '笔记' }),
  };
});
vi.mock('../src/blog-tree.js', () => ({
  fetchBlogTree: async () => [],
  scanBlogTree: () => [{ id: '20261204120000-doc0001', title: '笔记', path: '/20261204120000-doc0001.sy', draft: false }],
  fetchBlogSiblingOrder: async () => new Map([['20261204120000-doc0001', 0]]),
}));
vi.mock('../src/siyuan-document.js', () => ({
  exportDocument: async () => ({ documentId: '20261204120000-doc0001', notebookId: 'notebook', title: '笔记',
    hpath: '/笔记', treePath: '/20261204120000-doc0001', html: '<p>正文</p>', assets: [], sourceUpdatedAt: 1760000000000 }),
}));

const device = { deviceId: '00000000-0000-4000-8000-000000000001', deviceToken: 'a'.repeat(43) };
const target: DocTreeTarget = { kind: 'doc', id: '20261204120000-doc0001', notebookId: '20261204120000-noteb00' };
const epochKey = `siyuan-publish:takeover-epoch:${device.deviceId}`;
const entry = { documentId: target.id, title: '<新标题>', alias: 'post' };
let me = { ...device, id: device.deviceId, name: '思源设备', platform: 'desktop', autoPublish: true, epoch: 3 };
let preview = { epoch: 3, added: [entry], modified: [{ ...entry, currentTitle: '旧标题' }], withdrawn: [entry] };
let previewFails = false;
let storage: Map<string, string>;
let plugin: { publishTree(target: DocTreeTarget): Promise<void>; blogBusy: boolean; onunload(): void;
  onload(): void; openSetting(): void; openForCurrentDocument(): void };
let openedLinks: host.Element[];
const callsTo = (path: string) => host.request.mock.calls.filter(([url]) => String(url).endsWith(path));

beforeEach(() => {
  vi.clearAllMocks();
  host.dialogs.length = 0;
  me = { ...me, autoPublish: true, epoch: 3 };
  preview = { epoch: 3, added: [entry], modified: [{ ...entry, currentTitle: '旧标题' }], withdrawn: [entry] };
  previewFails = false;
  openedLinks = [];
  storage = new Map([['siyuan-publish:device:v1', JSON.stringify({ origin: 'https://share.example.test', device })]]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); } });
  vi.stubGlobal('document', { createElement: () => {
    const link = new host.Element();
    openedLinks.push(link);
    return link;
  } });
  host.request.mockImplementation(async (url, options) => {
    if (String(url).endsWith('/api/device/me')) return Response.json({ code: 0, data: me });
    if (String(url).endsWith('/api/publish/preview')) {
      return previewFails ? Response.json({ code: 'INVALID_MANIFEST' }, { status: 400 }) : Response.json({ code: 0, data: preview });
    }
    const form = callsTo('/api/publish/jobs')[0]?.[1]?.body as FormData;
    const { jobId } = JSON.parse(((options?.body instanceof FormData ? options.body : form).get('manifest')) as string);
    return Response.json({ code: 0, data: { jobId, state: 'done', posts: [] } });
  });
  const TestPlugin = SiyuanPublish as unknown as new () => typeof plugin;
  plugin = new TestPlugin();
  // 真实宿主在加载插件时注入当前语言，测试替身也补齐相同前置条件。
  Object.assign(plugin, { i18n: { ...zh_CN, readingBlogDraft: '正在读取博客草稿状态…',
    retryBlogDraftRead: '重试读取博客草稿状态' } });
  plugin.onload();
});

afterEach(() => { plugin.onunload(); vi.unstubAllGlobals(); });

it('草稿菜单立即出现并在状态读取后更新', async () => {
  let resolveDraft!: (draft: boolean) => void;
  const readDraft = host.readDraft.getMockImplementation();
  if (readDraft) host.readDraft.mockImplementation((...args) => readDraft(...args));
  host.readDraft.mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveDraft = resolve; }));
  const menuItems: { label: string; disabled: boolean; click: () => void }[] = [];
  const handler = host.menuHandlers['open-menu-doctree']!;
  handler({ detail: { type: 'doc', items: [{ id: target.id, notebookId: target.notebookId }],
    menu: { addItem: (item: { label: string; disabled?: boolean; click: () => void;
      bind?: (element: HTMLElement) => void }) => {
      const label = { textContent: item.label };
      const element = {
        querySelector: () => label,
        setAttribute: () => { entry.disabled = true; },
        removeAttribute: () => { entry.disabled = false; },
      };
      const entry = { get label() { return label.textContent!; }, disabled: Boolean(item.disabled), click: item.click };
      menuItems.push(entry);
      item.bind?.(element as unknown as HTMLElement);
    } } } });

  const draft = menuItems.find((item) => item.label === '正在读取博客草稿状态…');
  expect(draft, JSON.stringify(menuItems.map((item) => item.label))).toBeDefined();
  expect(draft!.disabled).toBe(true);
  resolveDraft(false);
  await vi.waitFor(() => expect(draft!.label).toBe('标记为博客草稿'));
  expect(draft!.disabled).toBe(false);
  draft!.click();
  await vi.waitFor(() => expect(host.setDraft).toHaveBeenCalledWith(target.id, true, expect.any(Function)));
});

it('草稿状态读取失败后可从菜单重试', async () => {
  host.readDraft.mockRejectedValueOnce(new Error('读取失败')).mockResolvedValueOnce(false);
  const menuItems: { label: string; disabled: boolean; click: () => void }[] = [];
  host.menuHandlers['open-menu-doctree']!({ detail: { type: 'doc', items: [{ id: target.id, notebookId: target.notebookId }],
    menu: { addItem: (item: { label: string; disabled?: boolean; click: () => void;
      bind?: (element: HTMLElement) => void }) => {
      const label = { textContent: item.label };
      const element = {
        querySelector: () => label,
        setAttribute: () => { entry.disabled = true; },
        removeAttribute: () => { entry.disabled = false; },
      };
      const entry = { get label() { return label.textContent!; }, disabled: Boolean(item.disabled), click: item.click };
      menuItems.push(entry);
      item.bind?.(element as unknown as HTMLElement);
    } } } });

  const draft = menuItems.find((item) => item.label === '正在读取博客草稿状态…')!;
  await vi.waitFor(() => expect(draft.label).toBe('重试读取博客草稿状态'));
  draft.click();
  await vi.waitFor(() => expect(draft.label).toBe('标记为博客草稿'));
  expect(draft.disabled).toBe(false);
  expect(host.readDraft).toHaveBeenCalledTimes(2);
});

it('顶栏发布打开首页并可进入分享、博客目录和已发布', async () => {
  expect(host.getTopBar()?.callback).toBeTypeOf('function');
  host.getTopBar()!.callback();
  let home = host.dialogs.at(-1)!;
  expect(home.options.title).toBe('发布');
  expect(home.element.querySelector('[data-home-document]').textContent)
    .toBe('当前没有打开的文档；仍可进入博客目录或查看已发布记录。');
  expect(home.homeButtons().map((button) => button.dataset.homeAction)).toEqual(['share', 'blog', 'published']);

  // 设置是次要入口，不混进首页三个主要动作里。
  home.element.querySelector('[data-home-settings]')!.click();
  expect(host.dialogs.at(-1)?.options.title).toBe('思源发布站');
  expect(host.dialogs.at(-1)?.options.content).toContain('发布站地址');
  // 关闭设置面板后再回首页，验证首页其余入口。
  host.dialogs.at(-1)!.destroy();

  host.getTopBar()!.callback();
  home = host.dialogs.at(-1)!;
  home.homeButtons()[0]!.click();
  expect(host.showMessage).toHaveBeenCalledWith('请先打开或从文档树选择一篇笔记再分享。', 4_000);

  host.getTopBar()!.callback();
  home = host.dialogs.at(-1)!;
  home.homeButtons()[1]!.click();
  expect(openedLinks.at(-1)?.href).toBe('https://share.example.test/admin/blog-roots');
  expect(openedLinks.at(-1)?.clicked).toBe(true);

  host.getTopBar()!.callback();
  home = host.dialogs.at(-1)!;
  home.homeButtons()[2]!.click();
  expect(host.dialogs.at(-1)?.options.title).toBe('已发布');
  expect(host.dialogs.at(-1)?.element.querySelector('[data-published-status]').textContent)
    .toBe('本机还没有发布记录。发布后这里会显示最近一次结果。');
});

it('打开文档时首页显示标题，分享入口带入该文档', () => {
  host.setActiveEditor({ protyle: { block: { rootID: target.id }, notebookId: target.notebookId,
    title: { getText: () => '笔记' } } });
  host.getTopBar()!.callback();
  const home = host.dialogs.at(-1)!;
  expect(home.element.querySelector('[data-home-document]').textContent).toBe('当前文档：笔记');
  home.homeButtons()[0]!.click();
  expect(host.dialogs.at(-1)?.options.title).toBe('思源发布站');
  expect(host.dialogs.at(-1)?.element.querySelector('[data-title]').textContent).toBe('笔记');
  host.setActiveEditor(undefined);
});

it('文档树右键分享会打开并带入所选笔记，笔记本仍保留博客操作', async () => {
  const menuItems: { label: string; click: () => void }[] = [];
  const menu = { addItem: (item: { label: string; click: () => void; bind?: (element: HTMLElement) => void }) => {
    const label = { textContent: item.label };
    const entry = { get label() { return label.textContent!; }, click: item.click };
    menuItems.push(entry);
    item.bind?.({ querySelector: () => label, removeAttribute: () => undefined } as unknown as HTMLElement);
  } };
  const handler = host.menuHandlers['open-menu-doctree']!;
  const notebookId = '20261204120000-noteb00';

  handler({ detail: { type: 'doc', items: [{ id: target.id, notebookId }], menu } });
  const share = menuItems.find((item) => item.label === '分享');
  expect(share).toBeDefined();
  share!.click();
  await vi.waitFor(() => expect(host.dialogs.at(-1)?.options.title).toBe('思源发布站'));
  const shareDialog = host.dialogs.at(-1)!;
  expect(shareDialog.element.querySelector('[data-title]').textContent).toBe('笔记');
  expect(shareDialog.element.querySelector('[data-title]').hidden).toBe(false);

  expect(menuItems.some((item) => item.label === '发到博客')).toBe(true);
  expect(menuItems.some((item) => item.label === '发布到博客（含子文档）')).toBe(true);
  expect(menuItems.some((item) => item.label === '设为博客根目录')).toBe(true);
  await vi.waitFor(() => expect(menuItems.some((item) => item.label === '标记为博客草稿')).toBe(true));

  // 分享面板已占住 Dialog，先关闭再验证另一个入口。
  shareDialog.destroy();

  const blog = menuItems.find((item) => item.label === '发布到博客（含子文档）');
  expect(blog).toBeDefined();
  blog!.click();
  await vi.waitFor(() => expect(callsTo('/api/publish/preview')).toHaveLength(1));
  expect(host.dialogs.at(-1)?.nodes.get('[data-preview]')?.children).toHaveLength(3);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  host.dialogs.at(-1)!.click('[data-cancel]');
  await vi.waitFor(() => expect(plugin.blogBusy).toBe(false));

  // 手动发布设备没有接管差异确认；「发到博客」面板就是上传前唯一的确认点。
  me.autoPublish = false;
  const blogEntry = menuItems.find((item) => item.label === '发到博客');
  expect(blogEntry).toBeDefined();
  blogEntry!.click();
  await vi.waitFor(() => expect(host.dialogs.at(-1)?.options.title).toBe('发到博客'));
  const blogDialog = host.dialogs.at(-1)!;
  await vi.waitFor(() => expect(blogDialog.element.querySelector('[data-blog-document]').textContent)
    .toBe('当前文档：笔记'));
  expect(callsTo('/api/publish/preview')).toHaveLength(1);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  blogDialog.element.querySelector('[data-blog-confirm]')!.click();
  await vi.waitFor(() => expect(callsTo('/api/publish/jobs')).toHaveLength(1));
  // 手动设备直接上传，不应再请求接管差异。
  expect(callsTo('/api/publish/preview')).toHaveLength(1);
  await vi.waitFor(() => expect(plugin.blogBusy).toBe(false));

  const notebookItems: { label: string; click: () => void }[] = [];
  handler({ detail: { type: 'notebook', items: [{ id: notebookId, notebookId }],
    menu: { addItem: (item: { label: string; click: () => void }) => notebookItems.push(item) } } });
  expect(notebookItems.some((item) => item.label === '分享')).toBe(false);
  expect(notebookItems.some((item) => item.label === '发布到博客（含子文档）')).toBe(true);
});

it('确认前保持忙碌并阻止重复发布，逐组展示标题，确认后记住轮次并上传同一清单', async () => {
  const publishing = plugin.publishTree(target);
  await vi.waitFor(() => expect(host.dialogs).toHaveLength(1));
  expect(plugin.blogBusy).toBe(true);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  expect(JSON.parse(storage.get('siyuan-publish:device:v1')!)).not.toHaveProperty('jobId');
  await plugin.publishTree(target);
  expect(callsTo('/api/device/me')).toHaveLength(1);
  const dialog = host.dialogs[0]!;
  const sections = dialog.nodes.get('[data-preview]')!.children;
  expect(sections.map((section) => section.children[0]!.textContent)).toEqual(['新增 1 篇', '修改 1 篇', '撤下 1 篇']);
  expect(sections.map((section) => section.children[1]!.children[0]!.textContent))
    .toEqual(['<新标题>', '旧标题 → <新标题>', '<新标题>']);
  dialog.click('[data-confirm]');
  await publishing;
  expect(storage.get(epochKey)).toBe('3');
  expect(plugin.blogBusy).toBe(false);
  expect(dialog.destroyed).toBe(true);
  const upload = callsTo('/api/publish/jobs')[0]![1]!.body as FormData;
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

it.each(['same-epoch', 'manual-device'])('%s 时直接上传，无需预览', async (mode) => {
  if (mode === 'same-epoch') storage.set(epochKey, '3');
  else me.autoPublish = false;
  await plugin.publishTree(target);
  expect(callsTo('/api/publish/preview')).toHaveLength(0);
  expect(host.dialogs).toHaveLength(0);
  expect(callsTo('/api/publish/jobs')).toHaveLength(1);
});

it('无差异时提示一致、保存轮次并继续发布', async () => {
  preview = { epoch: 3, added: [], modified: [], withdrawn: [] };
  storage.set(epochKey, '2');
  await plugin.publishTree(target);
  expect(host.dialogs).toHaveLength(0);
  expect(storage.get(epochKey)).toBe('3');
  expect(host.showMessage).toHaveBeenCalledWith('网站内容与这台设备一致，开始发布。');
  expect(callsTo('/api/publish/jobs')).toHaveLength(1);
});

it.each(['request-failure', 'epoch-changed'])('%s 时显示错误并中止，不写轮次也不上传', async (mode) => {
  if (mode === 'request-failure') previewFails = true;
  else preview.epoch = 4;
  await plugin.publishTree(target);
  expect(callsTo('/api/publish/jobs')).toHaveLength(0);
  expect(storage.has(epochKey)).toBe(false);
  expect(host.dialogs).toHaveLength(0);
  expect(host.showMessage).toHaveBeenLastCalledWith(expect.any(String), 5_000, 'error');
  expect(plugin.blogBusy).toBe(false);
});
