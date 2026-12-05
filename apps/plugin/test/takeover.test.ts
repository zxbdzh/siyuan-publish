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
    append(...children: Element[]) { this.children.push(...children); }
  }
  const dialogs: Dialog[] = [];
  class Dialog {
    nodes = new Map(['[data-preview]', '[data-confirm]', '[data-cancel]'].map((key) => [key, new Element()]));
    element = { querySelector: (key: string) => this.nodes.get(key) };
    destroyed = false;
    constructor(readonly options: { destroyCallback: () => void }) { dialogs.push(this); }
    destroy() { this.destroyed = true; this.options.destroyCallback(); }
    click(selector: string) { this.nodes.get(selector)!.dispatchEvent(new Event('click')); }
  }
  return { Element, Dialog, dialogs, showMessage: vi.fn(), request: vi.fn<typeof fetch>() };
});

vi.mock('siyuan', () => ({ Plugin: class {}, Dialog: host.Dialog, showMessage: host.showMessage }));
vi.mock('../src/siyuan-transport.js', () => ({ createSiyuanTransport: () => host.request }));
vi.mock('../src/blog-root.js', () => ({
  resolvePublishRoot: async () => ({ documentId: '20261204120000-doc0001', notebookId: 'notebook',
    hpath: '/笔记', path: '/20261204120000-doc0001' }),
}));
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
const target: DocTreeTarget = { kind: 'doc', id: '20261204120000-doc0001', notebookId: 'notebook' };
const epochKey = `siyuan-publish:takeover-epoch:${device.deviceId}`;
const entry = { documentId: target.id, title: '<新标题>', alias: 'post' };
let me = { ...device, id: device.deviceId, name: '思源设备', platform: 'desktop', autoPublish: true, epoch: 3 };
let preview = { epoch: 3, added: [entry], modified: [{ ...entry, currentTitle: '旧标题' }], withdrawn: [entry] };
let previewFails = false;
let storage: Map<string, string>;
let plugin: { publishTree(target: DocTreeTarget): Promise<void>; blogBusy: boolean; onunload(): void };
const callsTo = (path: string) => host.request.mock.calls.filter(([url]) => String(url).endsWith(path));

beforeEach(() => {
  vi.clearAllMocks();
  host.dialogs.length = 0;
  me = { ...me, autoPublish: true, epoch: 3 };
  preview = { epoch: 3, added: [entry], modified: [{ ...entry, currentTitle: '旧标题' }], withdrawn: [entry] };
  previewFails = false;
  storage = new Map([['siyuan-publish:device:v1', JSON.stringify({ origin: 'https://share.example.test', device })]]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); } });
  vi.stubGlobal('document', { createElement: () => new host.Element() });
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
  Object.assign(plugin, { i18n: zh_CN });
});

afterEach(() => { plugin.onunload(); vi.unstubAllGlobals(); });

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
