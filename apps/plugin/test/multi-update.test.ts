import { expect, it, vi } from 'vitest';
import { prepareReviews, recoverUpdate, submitReviews, updateHistory, type Destination } from '../src/multi-update.js';
import { PublishSite, SiteError } from '../src/site.js';

const device = { deviceId: crypto.randomUUID(), deviceToken: 'device-secret' };
const target = { id: '20261203120000-abcdefg', notebookId: '20261203110000-hijklmn', title: '测试' };
const destinations = (['share','post'] as const).map((kind): Destination => ({ kind, name: '不存储的标题', access: '',
  url: 'https://test.invalid', count: 2, position: 0, publicationId: crypto.randomUUID(), revisionId: crypto.randomUUID() }));
const storage = new Map<string, string>();
const store = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, input: string) => storage.set(key, input) };

async function setup() {
  storage.clear();
  const site = new PublishSite('https://site.test');
  const transport = vi.fn<typeof fetch>(async path => {
    const ok = (data: unknown) => Response.json({ code: 0, data });
    switch (path) {
      case '/api/filetree/getPathByID': return ok({ notebook: target.notebookId, path: '/' + target.id + '.sy' });
      case '/api/filetree/getHPathByID': return ok('/测试');
      case '/api/file/getFile': return Response.json({ ID: target.id, Type: 'NodeDocument', Children: [] });
      case '/api/export/exportPreviewHTML': return ok({ id: target.id, type: 'NodeDocument', content: '<p>不落盘的正文</p>' });
      case '/api/attr/batchGetBlockAttrs': return ok({});
      default: throw new Error(String(path));
    }
  });
  vi.spyOn(site, 'getDevice').mockResolvedValue({ id: device.deviceId, name: '', platform: '', autoPublish: false, epoch: 3, protectionVersion: 9 });
  vi.spyOn(site, 'review').mockImplementation(async (_, manifest, html) => ({
    html, expanded: manifest.kind === 'post', expiresAt: Date.now() + 60_000, signature: 'a'.repeat(64),
    title: '', tags: [], summary: '', previousTitle: '', previousHtml: '', previousSummary: '', bodyChanged: true,
  }));
  const plan = await prepareReviews(target, destinations, site, device, transport, '无标题');
  expect(plan.failures).toEqual(new Map());
  const history = updateHistory(store, site.origin, device);
  return { site, history, plan, transport };
}

it('先记两条再发出，团队响应丢失后读回成功，博客冲突互不覆盖，换绑不串任务', async () => {
  const { site, history, plan } = await setup();
  const submit = vi.spyOn(site, 'submitShare').mockImplementation(async (_, batch, options) => {
    expect(history.list()).toHaveLength(2);
    expect(options).toMatchObject({ noWithdraw: true, previewEpoch: 3 });
    const manifest = JSON.parse(String(batch.form.get('manifest')));
    throw new SiteError(manifest.kind === 'share' ? 'UNREACHABLE' : 'BASE_CONFLICT');
  });
  vi.spyOn(site, 'getJob').mockResolvedValue({ state: 'done', shareUrl: 'https://site.test/p/example' });
  const send = () => submitReviews(plan, site, device, history, () => {}, () => true);
  plan.items[0]!.confirmedScope = true;
  await expect(send()).rejects.toMatchObject({ code: 'DYNAMIC_SCOPE_EXPANDED' });
  expect(submit).not.toHaveBeenCalled();
  plan.items[1]!.confirmedScope = true;
  await send();
  expect(submit).toHaveBeenCalledTimes(2);
  // 核对实际发出的清单，内存中值为 undefined 的可选字段不会写入请求。
  for (const [, batch] of submit.mock.calls) {
    const manifest = JSON.parse(String(batch.form.get('manifest')));
    expect(manifest).toMatchObject({ protocol: 7, protectionVersion: 9, deviceEpoch: 3, target: { scope: 'doc' } });
    expect(manifest.documents[0]).not.toHaveProperty('treePath');
    expect(manifest.documents[0]).not.toHaveProperty('siblingOrder');
  }
  expect(history.list().map(item => item.state).sort()).toEqual(['done', 'failed']);
  expect(new Set(history.list().map(item => item.group)).size).toBe(1);
  expect([...storage.values()].join()).not.toMatch(/device-secret|不落盘|不存储|aaaaaaa/);
  expect(updateHistory(store, site.origin, { ...device, deviceId: crypto.randomUUID() }).list()).toEqual([]);
  expect(updateHistory(store, 'https://other.test', device).list()).toEqual([]);
});

it('提交第一处后关窗，未发送的去向保持待提交', async () => {
  const { site, history, plan } = await setup();
  let alive = true;
  plan.items[1]!.confirmedScope = true;
  vi.spyOn(site, 'submitShare').mockImplementation(async () => { alive = false; });
  await submitReviews(plan, site, device, history, () => {}, () => alive);
  expect(history.list().map(item => item.state).sort()).toEqual(['pending', 'sending']);
});

it('快捷检查只认普通分享，旧站返回完整预览就等待确认，站点拒绝时不改走旧路径', async () => {
  const { site, transport, history, plan } = await setup();
  const destination = { ...destinations[0]!, visibility: 'password' as const };
  const direct = () => prepareReviews(target, [destination], site, device, transport, '无标题',
    { direct: true, signal: new AbortController().signal });
  const check = vi.spyOn(site, 'checkShare').mockResolvedValueOnce({ expanded: false, unchanged: true,
    signature: 'a'.repeat(64), expiresAt: Date.now() + 60_000 }).mockResolvedValueOnce(plan.items[0]!.preview)
    .mockRejectedValueOnce(new SiteError('BASE_CONFLICT', 409));
  vi.mocked(site.review).mockClear();
  const same = await direct();
  expect(same.quick?.preview.unchanged).toBe(true);
  expect(same.items).toHaveLength(0);
  expect(history.list()).toHaveLength(0);
  const fallback = await direct();
  expect(fallback.quick).toBeUndefined();
  expect(fallback.items).toHaveLength(1);
  const rejected = await direct();
  expect(rejected.failures.get(destination.publicationId)).toMatchObject({ code: 'BASE_CONFLICT' });
  expect(site.review).not.toHaveBeenCalled();
  expect(check).toHaveBeenCalledTimes(3);
});

it('按篇和去向查回上次任务，断网保留原任务号，只有明确不存在才放开下次核对', async () => {
  const { site, history, plan } = await setup();
  const { batch, destination } = plan.items[0]!;
  history.save([{ group: batch.jobId, jobId: batch.jobId, documentId: target.id, publicationId: destination.publicationId,
    kind: 'share', createdAt: Date.now(), state: 'sending' }]);
  const read = vi.spyOn(site, 'getJob').mockRejectedValueOnce(new SiteError('UNREACHABLE'))
    .mockRejectedValueOnce(new SiteError('NOT_FOUND', 404));
  const recover = (id = destination.publicationId) => recoverUpdate(site, device, history, target.id, id);
  expect(await recover(destinations[1]!.publicationId)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  await expect(recover()).rejects.toMatchObject({ code: 'UNREACHABLE' });
  expect(history.list()[0]?.state).toBe('sending');
  expect((await recover())?.state).toBe('pending');
  expect(await recover()).toBeUndefined();
  expect(read.mock.calls).toEqual([[device, batch.jobId], [device, batch.jobId]]);
});
