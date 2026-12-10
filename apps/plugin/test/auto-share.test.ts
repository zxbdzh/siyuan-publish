import { beforeEach, expect, it, vi } from 'vitest';
import { autoShareFlags, createAutoShareRunner, readAutoShares, setAutoShareFlags,
  type AutoShareEntry, type AutoShareFlags, type AutoShareReport } from '../src/auto-share.js';
import { PublishSite, SiteError } from '../src/site.js';
import { exportDocument, exportSelectedShareDocuments, type SourceDocument } from '../src/siyuan-document.js';

const origin = 'https://publish.example.test';
const device = { deviceId: '00000000-0000-4000-8000-000000000001', deviceToken: 'a'.repeat(43) };
const rootId = '20261208120000-main001';
const childId = '20261208120001-child01';
const newId = '20261210120000-newdoc1';
const excludedId = '20261208120002-excl001';
const notebookId = '20261208110000-note001';
const publicationId = '00000000-0000-4000-8000-000000000011';
const otherPublicationId = '00000000-0000-4000-8000-000000000012';
const revisionId = '00000000-0000-4000-8000-000000000021';
const shareUrl = '/p/aaaaaaaaaaaaaaaaaaaaaa';
const enabledAt = new Date(2026, 0, 1).getTime();
const newCreatedAt = new Date(2026, 11, 10, 12, 0, 0).getTime();
const workflow = { enabled: true, scope: 'tree' as const, rootPath: `/${rootId}`, enabledAt,
  version: 3, excludedIds: [excludedId], baselineIds: [rootId, childId] };
const members = [
  { documentId: rootId, title: '目录', treePath: `/${rootId}`, position: 0 },
  { documentId: childId, title: '子文档', treePath: `/${rootId}/${childId}`, position: 1 },
];
const entry = (overrides: Partial<AutoShareEntry> = {}): AutoShareEntry => ({ origin, deviceId: device.deviceId,
  publicationId, documentId: rootId, notebookId, flags: { body: true, follow: false }, ...overrides });

vi.mock('../src/siyuan-document.js', () => {
  const source = (documentId: string, notebookId: string): SourceDocument => ({ documentId, notebookId,
    title: '合成笔记', hpath: '/合成笔记', html: '<p>正文</p>', assets: [], sourceUpdatedAt: 1, dynamicScope: [] });
  return {
    // 路径核对仍走真实内核接口语义；测试的 transport 负责按文档返回路径。
    documentPath: vi.fn(async (documentId: string, notebookId: string,
      transport: (url: string, init?: RequestInit) => Promise<Response>) => {
      const response = await transport('/api/filetree/getPathByID', {
        method: 'POST', body: JSON.stringify({ id: documentId }) });
      const result = await response.json() as { code?: unknown; data?: { notebook?: unknown; path?: unknown } } | null;
      if (result?.code !== 0 || result.data?.notebook !== notebookId || typeof result.data.path !== 'string') {
        throw new Error('path mismatch');
      }
      return result.data.path;
    }),
    exportDocument: vi.fn(async (documentId: string, notebook: string) => source(documentId, notebook)),
    exportSelectedShareDocuments: vi.fn(async (documentId: string, notebook: string,
      selected: { documentId: string; title: string }[]) => ({
      sources: selected.map((member, siblingOrder) => ({
        ...source(member.documentId, notebook),
        treePath: member.documentId === documentId ? `/${documentId}` : `/${documentId}/${member.documentId}`,
        siblingOrder,
      })),
      target: { documentId, notebookId: notebook, scope: 'tree', rootPath: '/合成笔记', treePath: `/${documentId}` },
    })),
  };
});

beforeEach(() => vi.clearAllMocks());

type FixtureOptions = { legacy?: boolean; jobShareUrl?: string; jobFailure?: string;
  pathFor?: (id: string) => string; shareWorkflow?: typeof workflow };

function fixture(options: FixtureOptions = {}) {
  const { legacy = false, jobShareUrl = shareUrl, jobFailure,
    pathFor = (id: string) => id === rootId ? `/${rootId}.sy` : `/${rootId}/${id}.sy`,
    shareWorkflow = workflow } = options;
  const manifests: Record<string, unknown>[] = [];
  const transport = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${origin}/api/device/related-shares/${rootId}`) {
      if (legacy) return Response.json({ statusCode: 404, error: 'Not Found', message: 'not found' }, { status: 404 });
      return Response.json({ code: 0, data: { shares: [{ publicationId, revisionId, rootDocumentId: rootId,
        notebookId, rootTitle: '目录', remark: '', updatedAt: 1, visibility: 'link', shareUrl, hasDirectory: true,
        members, membersComplete: true, workflow: shareWorkflow, latestFailure: null }], shareOrigin: origin } });
    }
    if (url === `${origin}/api/device/shares/${rootId}`) {
      return Response.json({ code: 0, data: { automaticShare: true, shares: [{ publicationId, revisionId, shareUrl,
        hasDirectory: true, members, membersComplete: true }] } });
    }
    if (url === `${origin}/api/device/me`) return Response.json({ code: 0,
      data: { id: device.deviceId, name: '合成设备', platform: 'desktop', autoPublish: true, epoch: 4 } });
    if (url === `${origin}/api/publish/jobs` && init?.method === 'POST') {
      const form = init.body as FormData;
      const manifest = JSON.parse(String(form.get('manifest'))) as Record<string, unknown>;
      manifests.push(manifest);
      return Response.json({ code: 0, data: { jobId: manifest.jobId } });
    }
    if (/\/api\/publish\/jobs\/[^/]+$/.test(url)) {
      const jobId = url.split('/').at(-1)!;
      return Response.json({ code: 0, data: jobFailure
        ? { jobId, state: 'failed', errorCode: jobFailure }
        : { jobId, state: 'done', shareUrl: jobShareUrl, documentCount: members.length } });
    }
    if (url === '/api/filetree/getPathByID') {
      const id = JSON.parse(String(init?.body)).id as string;
      return Response.json({ code: 0, data: { notebook: notebookId, path: pathFor(id) } });
    }
    throw new Error(`Unexpected synthetic request: ${url}`);
  });
  return { transport, manifests, site: new PublishSite(origin, transport) };
}

async function run(site: PublishSite, transport: ReturnType<typeof fixture>['transport'],
  work: { reconcile: boolean; documentIds: string[]; creations: { documentId: string; notebookId: string; treePath: string }[] },
  flags: AutoShareFlags | (() => AutoShareFlags | undefined), reports: AutoShareReport[],
  previousPending?: (publicationId: string) => readonly string[]) {
  await createAutoShareRunner(site, device, transport)([entry()], work, new AbortController().signal,
    async () => typeof flags === 'function' ? flags() : flags, (result) => { reports.push(result); },
    previousPending);
}

it('旧条目默认 body=true/follow=false，更新只影响目标链接并保留其他设备和链接', () => {
  const legacy = entry();
  delete legacy.flags;
  const other = { ...legacy, publicationId: otherPublicationId };
  const otherDevice = { ...legacy, deviceId: '00000000-0000-4000-8000-000000000099' };
  expect(autoShareFlags(legacy)).toEqual({ body: true, follow: false });
  const updated = setAutoShareFlags([legacy, other, otherDevice], entry(), { follow: true });
  expect(updated).toHaveLength(3);
  expect((updated[0] as AutoShareEntry).flags).toEqual({ body: true, follow: true });
  expect(updated[1]).toEqual(other);
  expect(updated[2]).toEqual(otherDevice);
  expect(readAutoShares(updated, origin, device.deviceId)).toHaveLength(2);

  // 两个开关都关闭等价于删除该链接；其他链接与其他设备仍原样保留。
  const removed = setAutoShareFlags(updated, entry(), { body: false, follow: false });
  expect(removed).toHaveLength(2);
  expect(readAutoShares(removed, origin, device.deviceId).some((item) => item.publicationId === publicationId)).toBe(false);
  expect(removed[1]).toEqual(otherDevice);

  // 原没有条目时从两项都关开始：只开 follow 不会顺带打开正文自动更新。
  expect(setAutoShareFlags([], entry(), { follow: true })).toEqual([{ ...entry(), flags: { body: false, follow: true } }]);
});

it('新站保存只按精确链接替换这一篇，不导出其他成员', async () => {
  const { transport, manifests, site } = fixture();
  const reports: AutoShareReport[] = [];
  await run(site, transport, { reconcile: false, documentIds: [childId], creations: [] }, { body: true, follow: false }, reports);
  expect(manifests).toHaveLength(1);
  expect(manifests[0]).toMatchObject({ protocol: 6, baseRevisionId: revisionId, deviceEpoch: 4, kind: 'share',
    shareChange: { publicationId, action: 'replace' }, documents: [{ documentId: childId }] });
  expect((manifests[0]!.documents as unknown[])).toHaveLength(1);
  expect(vi.mocked(exportDocument)).toHaveBeenCalledExactlyOnceWith(childId, notebookId, transport, false, '无标题');
  expect(reports).toEqual([{ kind: 'ok', publicationId, documentId: childId }]);
});

it('可信创建在跟随范围内才追加，并带上策略版本和创建路径', async () => {
  const { transport, manifests, site } = fixture();
  const reports: AutoShareReport[] = [];
  await run(site, transport, { reconcile: false, documentIds: [newId],
    creations: [{ documentId: newId, notebookId, treePath: `/${rootId}/${newId}` }] },
  { body: false, follow: true }, reports);
  expect(manifests).toHaveLength(1);
  expect(manifests[0]).toMatchObject({ protocol: 6, baseRevisionId: revisionId, deviceEpoch: 4,
    shareChange: { publicationId, action: 'append', policyVersion: workflow.version,
      creation: { at: newCreatedAt, treePath: `/${rootId}/${newId}` } }, documents: [{ documentId: newId }] });
  expect(reports).toEqual([{ kind: 'ok', publicationId, documentId: newId }]);
});

it('基线内或开启前创建的文档只列为待确认，不自动追加', async () => {
  const baseline = fixture({ shareWorkflow: { ...workflow, baselineIds: [rootId, childId, newId] } });
  const baselineReports: AutoShareReport[] = [];
  await createAutoShareRunner(baseline.site, device, baseline.transport)([entry()], {
    reconcile: false, documentIds: [newId],
    creations: [{ documentId: newId, notebookId, treePath: `/${rootId}/${newId}` }],
  }, new AbortController().signal, async () => ({ body: false, follow: true }), (result) => { baselineReports.push(result); });
  expect(baseline.manifests).toHaveLength(0);
  expect(baselineReports).toContainEqual({ kind: 'pending', publicationId, documentId: newId, code: 'BASELINE_DOCUMENT' });

  const oldId = '20250101000000-olddoc1';
  const old = fixture({ pathFor: (id) => `/${rootId}/${id}.sy` });
  const oldReports: AutoShareReport[] = [];
  await createAutoShareRunner(old.site, device, old.transport)([entry()], {
    reconcile: false, documentIds: [oldId],
    creations: [{ documentId: oldId, notebookId, treePath: `/${rootId}/${oldId}` }],
  }, new AbortController().signal, async () => ({ body: false, follow: true }), (result) => { oldReports.push(result); });
  expect(old.manifests).toHaveLength(0);
  expect(oldReports).toContainEqual({ kind: 'pending', publicationId, documentId: oldId, code: 'BEFORE_ENABLED' });
});

it('排除分支静默忽略；范围内的普通保存只提示手动纳入', async () => {
  const excluded = fixture({ pathFor: () => `/${rootId}/${excludedId}/${newId}.sy` });
  const excludedReports: AutoShareReport[] = [];
  await createAutoShareRunner(excluded.site, device, excluded.transport)([entry()], {
    reconcile: false, documentIds: [newId],
    creations: [{ documentId: newId, notebookId, treePath: `/${rootId}/${excludedId}/${newId}` }],
  }, new AbortController().signal, async () => ({ body: false, follow: true }), (result) => { excludedReports.push(result); });
  expect(excluded.manifests).toHaveLength(0);
  expect(excludedReports).toHaveLength(0);

  const saved = fixture();
  const savedReports: AutoShareReport[] = [];
  await createAutoShareRunner(saved.site, device, saved.transport)([entry()], {
    reconcile: false, documentIds: [newId], creations: [],
  }, new AbortController().signal, async () => ({ body: false, follow: true }), (result) => { savedReports.push(result); });
  expect(saved.manifests).toHaveLength(0);
  expect(savedReports).toContainEqual({ kind: 'pending', publicationId, documentId: newId, code: 'MANUAL_INCLUDE_REQUIRED' });

  // 已经是成员但关闭正文自动更新的文档，不应被当成待手动纳入。
  const member = fixture();
  const memberReports: AutoShareReport[] = [];
  await createAutoShareRunner(member.site, device, member.transport)([entry()], {
    reconcile: false, documentIds: [childId], creations: [],
  }, new AbortController().signal, async () => ({ body: false, follow: true }), (result) => { memberReports.push(result); });
  expect(member.manifests).toHaveLength(0);
  expect(memberReports).toHaveLength(0);
});

it('排除或成员关系变化后清理旧待确认，旧文不会自动加入', async () => {
  const { transport, manifests, site } = fixture({ pathFor: () => `/${rootId}/${excludedId}/${newId}.sy` });
  const reports: AutoShareReport[] = [];
  await run(site, transport, { reconcile: false, documentIds: [rootId], creations: [] },
    { body: true, follow: true }, reports, () => [newId, childId]);
  // 排除分支的旧提示被清掉；已手动加入的成员也清掉。
  expect(reports).toContainEqual({ kind: 'pending-cleared', publicationId, documentId: newId });
  expect(reports).toContainEqual({ kind: 'pending-cleared', publicationId, documentId: childId });
  expect(manifests).toHaveLength(1); // 根文档本身的正文更新
});

it('执行中关闭开关后不提交；结果地址与原链接不一致时报失败', async () => {
  const { transport, site } = fixture();
  let checks = 0;
  const reports: AutoShareReport[] = [];
  await createAutoShareRunner(site, device, transport)([entry()], { reconcile: false, documentIds: [childId], creations: [] },
    new AbortController().signal, async () => ++checks === 1 ? { body: true, follow: false } : undefined,
    (result) => { reports.push(result); });
  expect(transport.mock.calls.some(([url, init]) => url.endsWith('/api/publish/jobs') && init?.method === 'POST')).toBe(false);
  expect(reports).toHaveLength(0);

  const mismatch = fixture({ jobShareUrl: `${origin}/p/bbbbbbbbbbbbbbbbbbbbbb` });
  const failed: AutoShareReport[] = [];
  await createAutoShareRunner(mismatch.site, device, mismatch.transport)([entry()],
    { reconcile: false, documentIds: [childId], creations: [] }, new AbortController().signal,
    async () => ({ body: true, follow: false }), (result) => { failed.push(result); });
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({ kind: 'failed', publicationId, documentId: childId,
    error: expect.objectContaining({ code: 'INVALID_RESPONSE' }) });
});

it('旧站回退协议 5 整条链接更新已选成员', async () => {
  const { transport, manifests, site } = fixture({ legacy: true });
  const reports: AutoShareReport[] = [];
  await run(site, transport, { reconcile: false, documentIds: [childId], creations: [] }, { body: true, follow: false }, reports);
  expect(manifests).toHaveLength(1);
  expect(manifests[0]).toMatchObject({ protocol: 5, deviceEpoch: 4, baseRevisionId: revisionId,
    documents: [{ documentId: rootId }, { documentId: childId }] });
  expect(vi.mocked(exportSelectedShareDocuments)).toHaveBeenCalledOnce();
  expect(reports).toEqual([{ kind: 'ok', publicationId }]);
});

it('单篇导出失败只记录对应文档', async () => {
  const { transport, site } = fixture();
  vi.mocked(exportDocument).mockRejectedValueOnce(new SiteError('EXPORT_FAILED'));
  const reports: AutoShareReport[] = [];
  await run(site, transport, { reconcile: false, documentIds: [childId], creations: [] }, { body: true, follow: false }, reports);
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({ kind: 'failed', publicationId, documentId: childId,
    error: expect.objectContaining({ code: 'EXPORT_FAILED' }) });
});

it('读取本机开关时隔离站点、设备、无效标识和两个都关闭的条目', () => {
  const valid = entry({ flags: { body: true, follow: false } });
  expect(readAutoShares([valid, { ...valid, origin: 'https://other.example.test' }, { ...valid, deviceId: 'other' },
    { ...valid, publicationId: 'invalid' }, { ...valid, flags: { body: false, follow: false } }], origin, device.deviceId))
    .toEqual([valid]);
});
