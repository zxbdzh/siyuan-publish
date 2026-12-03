import { expect, it, vi } from 'vitest';
import { prepareShare } from '../src/publish.js';
import { PublishSite } from '../src/site.js';

const origin = 'https://share.example.test';
const jobId = '00000000-0000-4000-8000-000000000002';
const documentId = '20261203120000-g2p4zkn';
const device = { deviceId: '00000000-0000-4000-8000-000000000001', deviceToken: 'a'.repeat(43) };
const response = (data: object) => Response.json({ code: 0, data });

it('把清单和实际文件提交为一条新分享，按原任务查询可复制的同源链接', async () => {
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response({ jobId, state: 'queued' }))
    .mockResolvedValueOnce(response({ jobId, state: 'running' }))
    .mockResolvedValueOnce(response({ jobId, state: 'done', shareUrl: '/p/abcdefghijklmnopqrstuv' }));
  const site = new PublishSite(origin, transport);
  const share = await prepareShare({ documentId, notebookId: '20261203110000-g2p4zkn', hpath: '/合成文档',
    title: '合成文档', sourceUpdatedAt: 1760000000000, html: '<p>合成正文</p>',
    assets: [{ path: 'assets/合成附件.txt', blob: new Blob(['abc'], { type: 'text/plain' }) }],
  }, device, jobId);
  await site.submitShare(device, share);
  const [url, options] = transport.mock.calls[0]!;
  expect(url).toBe(`${origin}/api/publish/jobs`);
  expect(new Headers(options?.headers).get('idempotency-key')).toBe(jobId);
  expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${device.deviceToken}`);
  const form = options?.body as FormData;
  expect([...form.keys()]).toEqual(['manifest', 'file', 'file']);
  expect(form.getAll('file').map((file) => (file as File).name)).toEqual(['docs/source.html', 'assets/合成附件.txt']);
  expect(JSON.parse(form.get('manifest') as string)).toMatchObject({
    jobId, deviceId: device.deviceId, deviceEpoch: 0, kind: 'share', baseRevisionId: null,
    target: { documentId, notebookId: '20261203110000-g2p4zkn', scope: 'doc', rootPath: '/合成文档' },
    documents: [{ htmlPath: 'docs/source.html', assets: [{ path: 'assets/合成附件.txt', mime: 'text/plain', size: 3,
      hash: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }] }],
  });
  expect(await site.getJob(device, jobId)).toEqual({ state: 'running' });
  expect(await site.getJob(device, jobId)).toEqual({ state: 'done', shareUrl: `${origin}/p/abcdefghijklmnopqrstuv` });
  expect(transport.mock.calls[2]![0]).toBe(`${origin}/api/publish/jobs/${jobId}`);
});

it('查询时拒绝异站分享地址，任务失败时使用本地文案', async () => {
  const site = new PublishSite(origin, vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response({ jobId, state: 'done', shareUrl: '//other.example.test/p/abcdefghijklmnopqrstuv' }))
    .mockResolvedValueOnce(response({ jobId, state: 'failed', errorCode: 'EXPORT_FAILED', errorMessage: '远程文案' })));
  await expect(site.getJob(device, jobId)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  const result = await site.getJob(device, jobId);
  expect(result).toEqual({ state: 'failed', errorCode: 'EXPORT_FAILED' });
});
