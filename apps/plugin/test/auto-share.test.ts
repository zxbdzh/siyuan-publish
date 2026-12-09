import { expect, it, vi } from 'vitest';
import { createAutoShareRunner, readAutoShares, type AutoShareEntry } from '../src/auto-share.js';
import { PublishSite } from '../src/site.js';
import type { SourceDocument } from '../src/siyuan-document.js';

const origin = 'https://publish.example.test';
const device = { deviceId: '00000000-0000-4000-8000-000000000001', deviceToken: 'a'.repeat(43) };
const documentId = '20261208120000-main001';
const notebookId = '20261208120000-box0001';
const publicationA = '00000000-0000-4000-8000-000000000011';
const publicationB = '00000000-0000-4000-8000-000000000012';
const revisionA = '00000000-0000-4000-8000-000000000021';
const revisionB = '00000000-0000-4000-8000-000000000022';
const entries: AutoShareEntry[] = [publicationA, publicationB].map((publicationId) => ({
  origin, deviceId: device.deviceId, publicationId, documentId, notebookId,
}));
const dynamicScope: NonNullable<SourceDocument['dynamicScope']> = [{ blockId: '20261208120001-table01', kind: 'av',
  sourceId: '20261208120001-table02', viewId: '20261208120001-table03', rowIds: ['row-one'], fieldIds: ['field-one'], sourceIds: [] }];
const source: SourceDocument = { documentId, notebookId, title: '合成笔记', hpath: '/合成笔记',
  html: '<p>正文</p>', assets: [], sourceUpdatedAt: 1, dynamicScope };

vi.mock('../src/siyuan-document.js', () => ({
  exportSelectedShareDocuments: vi.fn(async (id: string, box: string, members: { documentId: string; title: string }[]) => ({
    sources: members.map((member) => ({ ...source, documentId: member.documentId, notebookId: box })),
    target: { documentId: id, notebookId: box, scope: 'doc', rootPath: '/合成笔记' },
  })),
}));

function fixture({ differentJobLink = false } = {}) {
  const manifests: unknown[] = [];
  const jobs: { id: string; url: string }[] = [];
  const shares = [revisionA, revisionB].map((revisionId, index) => ({
    publicationId: entries[index]!.publicationId, revisionId, shareUrl: `/p/${index ? 'bbbbbbbbbbbbbbbbbbbbbb' : 'aaaaaaaaaaaaaaaaaaaaaa'}`,
    hasDirectory: false,
    members: [{ documentId, title: '合成笔记', treePath: null, position: 0 }], membersComplete: true,
  }));
  const transport = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${origin}/api/device/shares/${documentId}`) return Response.json({ code: 0, data: { shares, automaticShare: true } });
    if (url === `${origin}/api/device/me`) return Response.json({ code: 0,
      data: { id: device.deviceId, name: '合成设备', platform: 'desktop', autoPublish: false, epoch: 4 } });
    if (url === `${origin}/api/publish/jobs` && init?.method === 'POST') {
      const form = init?.body as FormData;
      manifests.push(JSON.parse(String(form.get('manifest'))));
      const id = new Headers(init?.headers).get('idempotency-key')!;
      const selected = shares.find((share) => share.revisionId === (manifests.at(-1) as { baseRevisionId: string }).baseRevisionId)!;
      jobs.push({ id, url: `${origin}${differentJobLink ? '/p/cccccccccccccccccccccc' : selected.shareUrl}` });
      return Response.json({ code: 0, data: { jobId: id } });
    }
    const job = jobs.find(({ id }) => url === `${origin}/api/publish/jobs/${id}`);
    if (job) return Response.json({ code: 0, data: { jobId: job.id, state: 'done', shareUrl: job.url } });
    throw new Error(`Unexpected synthetic request: ${url}`);
  });
  return { manifests, shares, transport, site: new PublishSite(origin, transport) };
}

it('只自动更新本机明确开启的链接，并保留每条链接的 revision 基线', async () => {
  const { manifests, transport, site } = fixture();
  const runner = createAutoShareRunner(site, device, transport);
  const enabled = [entries[0]!, entries[1]!];
  const reported = vi.fn();
  await runner(enabled, { reconcile: false, documentIds: [documentId] }, new AbortController().signal,
    async (entry) => entry.publicationId === publicationA, reported);
  expect(reported.mock.calls).toEqual([[publicationA]]);
  expect(manifests).toHaveLength(1);
  expect(manifests[0]).toMatchObject({ protocol: 5, deviceEpoch: 4, baseRevisionId: revisionA, kind: 'share',
    documents: [{ documentId }] });
  expect((manifests[0] as { documents: SourceDocument[] }).documents[0]?.dynamicScope).toEqual(dynamicScope);
});

it('开关在准备期间关闭时不会提交或上报成功', async () => {
  const { transport, site } = fixture();
  let checks = 0;
  const report = vi.fn();
  await createAutoShareRunner(site, device, transport)([entries[0]!],
    { reconcile: false, documentIds: [documentId] }, new AbortController().signal,
    async () => ++checks === 1, report);
  expect(checks).toBe(2);
  expect(transport.mock.calls.some(([url, init]) => url.endsWith('/api/publish/jobs') && init?.method === 'POST')).toBe(false);
  expect(report).not.toHaveBeenCalled();
});

it('开关已关闭时不会发出任何站点请求', async () => {
  const { transport, site } = fixture();
  const report = vi.fn();
  await createAutoShareRunner(site, device, transport)([entries[0]!],
    { reconcile: false, documentIds: [documentId] }, new AbortController().signal, async () => false, report);
  expect(transport).not.toHaveBeenCalled();
  expect(report).not.toHaveBeenCalled();
});

it('完成任务必须返回与原分享完全相同的 URL', async () => {
  const { transport, site } = fixture({ differentJobLink: true });
  const runner = createAutoShareRunner(site, device, transport);
  const report = vi.fn();
  await runner([entries[0]!], { reconcile: false, documentIds: [documentId] }, new AbortController().signal,
    async () => true, report);
  expect(report).toHaveBeenCalledOnce();
  expect(report.mock.calls[0]?.[0]).toBe(publicationA);
  expect(report.mock.calls[0]?.[1]).toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('本机私有开关读取时隔离站点、设备和无效标识', () => {
  expect(readAutoShares([...entries, { ...entries[0]!, origin: 'https://other.example.test' },
    { ...entries[0]!, deviceId: 'other' }, { ...entries[0]!, publicationId: 'invalid' }], origin, device.deviceId)).toEqual(entries);
});
