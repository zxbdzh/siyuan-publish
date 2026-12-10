import { expect, it, vi } from 'vitest';
import { PublishSite, type ShareWorkflowUpdate } from '../src/site.js';

const origin = 'https://share.example.test';
const deviceToken = 'a'.repeat(43);
const deviceId = '00000000-0000-4000-8000-000000000001';
const device = { deviceId, deviceToken };
const publicationId = '00000000-0000-4000-8000-000000000011';
const revisionId = '00000000-0000-4000-8000-000000000012';
const rootDocumentId = '20261210120000-root001';
const documentId = '20261210120001-child01';
const otherId = '20261210120002-other01';
const shareUrl = '/p/abcdefghijklmnopqrstuv';
const members = [
  { documentId: rootDocumentId, title: '项目手册', treePath: `/${rootDocumentId}`, position: 0 },
  { documentId, title: '接口说明', treePath: `/${rootDocumentId}/${documentId}`, position: 1 },
];
const workflow = { enabled: true, scope: 'tree' as const, rootPath: `/${rootDocumentId}`, enabledAt: 1_000,
  version: 1, excludedIds: [otherId], baselineIds: [rootDocumentId, documentId].sort() };
const share = { publicationId, revisionId, rootDocumentId, notebookId: '20261210110000-note001',
  rootTitle: '项目手册', remark: '对外版', updatedAt: 1_000, visibility: 'link' as const, shareUrl,
  hasDirectory: true, members, membersComplete: true, workflow, latestFailure: null };

function siteIncluding(data: unknown) {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data }));
  return { site: new PublishSite(origin, transport), transport };
}

it('读取包含选中文档的链接，还原分享域名并保留备注、策略与失败原因', async () => {
  const { site, transport } = siteIncluding({ shares: [share], shareOrigin: origin });
  await expect(site.listRelatedShares(device, documentId)).resolves.toEqual([{
    ...share, shareUrl: `${origin}${shareUrl}`, membersComplete: true,
  }]);
  const [url, options] = transport.mock.calls[0]!;
  expect(url).toBe(`${origin}/api/device/related-shares/${documentId}`);
  expect(options).toMatchObject({ credentials: 'omit', redirect: 'error' });
  expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
});

it('失败证据能准确关联到成员时保留 documentId，仍允许为空', async () => {
  const failure = { jobId: '00000000-0000-4000-8000-000000000014', code: 'EXPORT_FAILED',
    message: '子文档正文失败', occurredAt: 2_000, documentId };
  const { site } = siteIncluding({ shares: [{ ...share, latestFailure: failure }] });
  const [result] = await site.listRelatedShares(device, documentId);
  expect(result?.latestFailure).toEqual(failure);
  const empty = siteIncluding({ shares: [{ ...share, latestFailure: null }] });
  await expect(empty.site.listRelatedShares(device, documentId)).resolves
    .toMatchObject([{ latestFailure: null }]);
});

it('整本分享允许多个顶层目录，仍严格核对成员身份与路径格式', async () => {
  const separateId = '20261210120005-sep0001';
  const multi = { ...share, members: [
    { documentId: rootDocumentId, title: '项目手册', treePath: `/${rootDocumentId}`, position: 0 },
    { documentId: separateId, title: '另一个顶层', treePath: `/${separateId}`, position: 1 },
  ] };
  const { site } = siteIncluding({ shares: [multi] });
  const [result] = await site.listRelatedShares(device, separateId);
  expect(result?.members.map((member) => member.treePath)).toEqual([`/${rootDocumentId}`, `/${separateId}`]);
  // 路径身份仍必须指向自身；换错文档 ID 或非法路径仍要拒绝。
  for (const members of [
    [multi.members[0]!, { ...multi.members[1]!, treePath: `/${rootDocumentId}` }],
    [multi.members[0]!, { ...multi.members[1]!, treePath: '/not-a-document' }],
  ]) {
    const broken = siteIncluding({ shares: [{ ...multi, members }] });
    await expect(broken.site.listRelatedShares(device, separateId))
      .rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  }
});

it('支持独立分享域名，未提供时回退站点来源', async () => {
  const sharer = 'https://share.example.net';
  const { site } = siteIncluding({ shares: [share], shareOrigin: sharer });
  await expect(site.listRelatedShares(device, documentId)).resolves
    .toMatchObject([{ shareUrl: `${sharer}${shareUrl}` }]);
  const fallback = siteIncluding({ shares: [share] });
  await expect(fallback.site.listRelatedShares(device, documentId)).resolves
    .toMatchObject([{ shareUrl: `${origin}${shareUrl}` }]);
});

it('拒绝不完整成员、错位成员、跨站地址或与根文档冲突的策略', async () => {
  const invalid = [
    { ...share, membersComplete: false },
    { ...share, members: [{ ...members[0]!, position: 1 }, members[1]!] },
    { ...share, members: members.map((member) => ({ ...member, treePath: '/not-a-document' })) },
    { ...share, shareUrl: 'https://another.example.test/p/abcdefghijklmnopqrstuv' },
    { ...share, workflow: { ...workflow, enabledAt: null } },
    { ...share, workflow: { ...workflow, rootPath: `/${documentId}` } },
    { ...share, workflow: { ...workflow, baselineIds: [documentId] } },
    { ...share, workflow: { ...workflow, excludedIds: [rootDocumentId] } },
    { ...share, latestFailure: { jobId: 'invalid', code: 'EXPORT_FAILED', message: '', occurredAt: 1 } },
    { ...share, latestFailure: { jobId: '00000000-0000-4000-8000-000000000014', code: 'EXPORT_FAILED',
      message: '', occurredAt: 1, documentId: 'not-a-document' } },
    { ...share, latestFailure: undefined },
  ];
  for (const item of invalid) {
    const { site } = siteIncluding({ shares: [item] });
    await expect(site.listRelatedShares(device, documentId)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  }
});

it('只提交策略字段，并用 baseRevisionId 与 version 约束并发修改', async () => {
  const state = { publicationId, revisionId, rootDocumentId, remark: '新备注', updatedAt: 2_000,
    workflow: { enabled: false, scope: 'tree', rootPath: null, enabledAt: null, version: 1,
      excludedIds: [], baselineIds: [] } };
  const { site, transport } = siteIncluding(state);
  await expect(site.updateShareWorkflow(device, publicationId, {
    baseRevisionId: revisionId, version: 1, remark: '新备注',
  })).resolves.toEqual(state);
  const [url, options] = transport.mock.calls[0]!;
  expect(url).toBe(`${origin}/api/device/share-workflows/${publicationId}`);
  expect(options?.method).toBe('PATCH');
  expect(JSON.parse(options?.body as string)).toEqual({ baseRevisionId: revisionId, version: 1, remark: '新备注' });
  // 只允许显式传入的策略字段；读者可见性等设置不能混进同一请求。
  expect(JSON.parse(options?.body as string)).not.toHaveProperty('visibility');
});

it('本地拒绝非法更新参数与不匹配的响应身份', async () => {
  const { site } = siteIncluding({ publicationId, revisionId, rootDocumentId, remark: '', updatedAt: 1,
    workflow: { enabled: false, scope: 'tree', rootPath: null, enabledAt: null, version: 0,
      excludedIds: [], baselineIds: [] } });
  const base = { baseRevisionId: revisionId, version: 0 };
  await expect(site.updateShareWorkflow(device, 'not-a-uuid', base))
    .rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await expect(site.updateShareWorkflow(device, publicationId, { ...base, rootPath: '/not-a-document' }))
    .rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await expect(site.updateShareWorkflow(device, publicationId,
    { ...base, excludedIds: [rootDocumentId, rootDocumentId] }))
    .rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await expect(site.updateShareWorkflow(device, publicationId,
    { ...base, visibility: 'public' } as unknown as ShareWorkflowUpdate))
    .rejects.toMatchObject({ code: 'INVALID_RESPONSE' });

  // 响应必须绑定请求里的版本；换了一条线上版本就说明服务端或中间响应不可信。
  const otherRevision = '00000000-0000-4000-8000-000000000013';
  const mismatched = siteIncluding({ publicationId, revisionId: otherRevision, rootDocumentId, remark: '',
    updatedAt: 1, workflow: { enabled: false, scope: 'tree', rootPath: null, enabledAt: null, version: 0,
      excludedIds: [], baselineIds: [] } });
  await expect(mismatched.site.updateShareWorkflow(device, publicationId, base))
    .rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});
