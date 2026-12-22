import { afterEach, expect, it, vi } from 'vitest';
import { parsePublishSignal, watchPublishSignals } from '../src/kernel-events.js';
import { autoSharesFile, autoShareStatusFile } from '../src/auto-share.js';
import { PublishSite } from '../src/site.js';

const id = '20261208120000-test001';
const notebookId = '20261208110000-note001';
const rootId = '20261208110001-root001';
const save = JSON.stringify({ cmd: 'savedoc', code: 0, data: { rootID: id } });
const create = (overrides: Record<string, unknown> = {}) => JSON.stringify({ cmd: 'create', code: 0,
  data: { box: { id: notebookId }, path: `/${rootId}/${id}.sy`, ...overrides } });
const move = (overrides: Record<string, unknown> = {}) => JSON.stringify({ cmd: 'moveDocs', code: 0,
  data: { moves: [{ fromNotebook: notebookId, fromPath: `/${rootId}/${id}.sy`, toNotebook: notebookId,
    toPath: `/${rootId}`, newPath: `/${rootId}/${notebookId}/${id}.sy`, ...overrides }] } });

function socket() {
  return {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onping: null as ((event: { data: string }) => void) | null,
    open: vi.fn(async () => {}), close: vi.fn(async () => {}), pong: vi.fn(async (_data: string) => {}),
  };
}

afterEach(() => vi.useRealTimers());

it('三条自动分享在空同步时不查成员，保存、待确认、失败和定期核对仍会查', async () => {
  vi.useFakeTimers({ now: 0 });
  const stream = socket();
  const identity = { origin: 'https://publish.example.test', deviceId: '00000000-0000-4000-8000-000000000001' };
  const entries = [1, 2, 3].map((n) => ({ ...identity, documentId: rootId, notebookId,
    publicationId: `00000000-0000-4000-8000-00000000001${n}`, flags: { body: true, follow: true } }));
  const publicationId = entries[0]!.publicationId;
  const lifecycle = { onrunning() {}, onunload() {} };
  const files = new Map<string, unknown>([[autoSharesFile, entries], [autoShareStatusFile, identity]]);
  const query = vi.spyOn(PublishSite.prototype, 'listRelatedShares').mockResolvedValue(entries.map((entry) => ({
    publicationId: entry.publicationId, rootDocumentId: rootId, notebookId, rootTitle: '目录', remark: '',
    updatedAt: 1, visibility: 'link', revisionId: entry.publicationId, shareUrl: '/p/example',
    hasDirectory: true, membersComplete: true, latestFailure: entry === entries[2]
      ? { jobId: entry.publicationId, code: 'INVALID_RESPONSE', message: '发布失败', occurredAt: 1 } : null,
    members: [{ documentId: rootId, title: '目录', treePath: `/${rootId}`, position: 0 }],
    workflow: { enabled: false, scope: 'tree', rootPath: null, enabledAt: null, version: 1, excludedIds: [], baselineIds: [] },
  })));
  let binding = JSON.stringify({ ...identity, deviceToken: 'x'.repeat(43) });
  vi.stubGlobal('siyuan', {
    plugin: { lifecycle }, client: { socket: async (path: string) => path.startsWith('/ws?') ? stream : socket() },
    secrets: { resolve: () => binding },
    storage: { get: async (path: string) => ({ json: async () => files.get(path) }),
      put: async (path: string, value: string) => { files.set(path, JSON.parse(value)); } },
  });
  const finishSync = async () => {
    stream.onmessage?.({ data: JSON.stringify({ cmd: 'syncing', code: 1 }) });
    await vi.advanceTimersByTimeAsync(5_000);
  };
  try {
    await import('../src/kernel.js');
    lifecycle.onrunning();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(query).toHaveBeenCalledTimes(3);
    query.mockClear();
    await finishSync();
    expect(query).not.toHaveBeenCalled();
    stream.onmessage?.({ data: save });
    await finishSync();
    expect(query).toHaveBeenCalledTimes(3);
    const failedDoc = { publicationId, documentId: id, code: 'BASE_CONFLICT' };
    files.set(autoShareStatusFile, { ...identity, documents: [failedDoc],
      failures: { [publicationId]: 'UNREACHABLE', [entries[1]!.publicationId]: 'INVALID_RESPONSE',
        [entries[2]!.publicationId]: 'INVALID_RESPONSE' } });
    query.mockClear();
    await finishSync();
    expect(query).toHaveBeenCalled();
    expect(files.get(autoShareStatusFile)).toMatchObject({ documents: [failedDoc] });
    expect((files.get(autoShareStatusFile) as { failures: unknown }).failures).toEqual({
      [publicationId]: 'BASE_CONFLICT', [entries[2]!.publicationId]: 'INVALID_RESPONSE' });
    // 失败还在就要继续核对，但不能只更新时间戳，让思源反复同步这一个文件。
    const unchanged = files.get(autoShareStatusFile);
    // 内核读取 JSON 不保证对象字段顺序；与磁盘内容等价时也不能回写。
    const reordered = JSON.parse(JSON.stringify(unchanged), (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse()) : value);
    files.set(autoShareStatusFile, reordered);
    query.mockClear();
    await finishSync();
    expect(query).toHaveBeenCalled();
    expect(files.get(autoShareStatusFile)).toBe(reordered);

    files.set(autoShareStatusFile, { ...identity, pending: [{ publicationId, documentId: id, code: 'MANUAL_INCLUDE_REQUIRED' }] });
    query.mockClear();
    await finishSync();
    expect(query).toHaveBeenCalled();
    expect(files.get(autoShareStatusFile)).toMatchObject({ pending: [] });
    files.set(autoShareStatusFile, { ...identity, failures: { [publicationId]: 'INVALID_RESPONSE' } });
    await finishSync();
    expect(files.get(autoShareStatusFile)).toMatchObject({ failures: {} });
    query.mockClear();
    await finishSync();
    expect(query).not.toHaveBeenCalled();
    files.delete(autoShareStatusFile);
    query.mockClear();
    await finishSync();
    expect(query).toHaveBeenCalledTimes(3);
    files.set(autoShareStatusFile, identity);
    query.mockClear();
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000 - Date.now());
    await finishSync();
    expect(query).toHaveBeenCalledTimes(3);

    for (const [value, expected] of [['', { noSecret: true }], ['invalid', { broken: true }]] as const) {
      binding = value;
      await finishSync();
      const status = files.get(autoShareStatusFile);
      expect(status).toMatchObject(expected);
      await finishSync();
      expect(files.get(autoShareStatusFile)).toBe(status);
    }
  } finally {
    lifecycle.onunload();
    vi.unstubAllGlobals();
    query.mockRestore();
  }
});

it('只识别有效保存事件和明确的同步状态', () => {
  expect(parsePublishSignal(save)).toEqual({ kind: 'saved', documentId: id });
  for (const [code, kind] of ['sync-start', 'sync-end', 'sync-fail'].entries()) {
    expect(parsePublishSignal(JSON.stringify({ cmd: 'syncing', code }))).toEqual({ kind });
  }
  for (const invalid of [null, 'null', 'truncated', '{}', '{"cmd":"savedoc","code":0,"data":{"rootID":"bad"}}',
    '{"cmd":"syncing","code":"1"}', '{"cmd":"transactions","code":0}']) expect(parsePublishSignal(invalid)).toBeUndefined();
});

it('只把成功的 create 当作新建证据，并取出内部路径和笔记本', () => {
  expect(parsePublishSignal(create())).toEqual({ kind: 'created',
    document: { documentId: id, notebookId, treePath: `/${rootId}/${id}` } });
  // 普通保存不能冒充新建；失败、缺失笔记本、带标题的人类路径都不可信。
  expect(parsePublishSignal(JSON.stringify({ cmd: 'create', code: 1, data: { box: { id: notebookId }, path: `/${id}.sy` } })))
    .toBeUndefined();
  expect(parsePublishSignal(create({ box: null }))).toBeUndefined();
  expect(parsePublishSignal(create({ path: `/笔记/${id}.sy` }))).toBeUndefined();
  expect(parsePublishSignal(create({ path: `/${id}.html` }))).toBeUndefined();
});

it('moveDocs 只接受源和目标一致的完整路径，用于撤回创建证据', () => {
  expect(parsePublishSignal(move())).toEqual({ kind: 'moved',
    documents: [{ documentId: id, notebookId, treePath: `/${rootId}/${notebookId}/${id}` }] });
  // 源路径指向另一篇、路径/笔记本不完整或超出批量上限时，整条移动按不可信处理。
  for (const invalid of [
    move({ fromPath: '/20261208110001-root002/20261208120000-test002.sy' }),
    move({ newPath: `/${id}` }),
    move({ toNotebook: 'bad' }),
    JSON.stringify({ cmd: 'moveDocs', code: 0, data: { moves: [{ fromPath: `/${id}.sy` }] } }),
  ]) expect(parsePublishSignal(invalid)).toEqual({ kind: 'moved', documents: [], uncertain: true });
  // 空的移动列表没有可撤回的目标，也不影响创建证据。
  expect(parsePublishSignal(JSON.stringify({ cmd: 'moveDocs', code: 0, data: { moves: [] } })))
    .toEqual({ kind: 'moved', documents: [] });
});

it('断线后只重连一次、补查漏收事件，并在卸载后停止', async () => {
  vi.useFakeTimers();
  const first = socket(), second = socket();
  const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const receive = vi.fn();
  const stop = watchPublishSignals(connect, receive);
  await vi.advanceTimersByTimeAsync(0);
  first.onmessage?.({ data: save });
  const stalePing = first.onping;
  stalePing?.({ data: 'heartbeat' });
  expect(first.pong).toHaveBeenCalledExactlyOnceWith('heartbeat');
  const staleError = first.onerror;
  staleError?.();
  staleError?.();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(receive.mock.calls.flat()).toEqual([{ kind: 'reconcile' }, { kind: 'saved', documentId: id }, { kind: 'reconcile' }]);
  second.onerror?.();
  stop();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(first.close).toHaveBeenCalledOnce();
  expect(second.close).toHaveBeenCalledOnce();
});

it('卸载时正在建立的连接不会在事后订阅', async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<ReturnType<typeof socket>>();
  const late = socket();
  const receive = vi.fn();
  watchPublishSignals(() => pending.promise, receive)();
  pending.resolve(late);
  await vi.advanceTimersByTimeAsync(0);
  expect(late.close).toHaveBeenCalledOnce();
  expect(late.open).not.toHaveBeenCalled();
  expect(receive).not.toHaveBeenCalled();
});
