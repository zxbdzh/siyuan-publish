import { expect, it, vi } from 'vitest';
import { prepareShare, prepareShareBatch } from '../src/publish.js';
import { exportShareDocuments, previewShareDocuments } from '../src/siyuan-document.js';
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

it('整本分享用满 2,000 个上传文件名额，超出时不截断范围', async () => {
  const notebookId = '20261203110000-g2p4zkn';
  const rows = Array.from({ length: 2_000 }, (_, i) => {
    const id = `2026120312${String(i).padStart(4, '0')}-g2p4zkn`;
    return { id, path: `/${id}.sy`, hpath: `/文档 ${i + 1}`, content: `文档 ${i + 1}` };
  });
  const transport: typeof fetch = async (input, init) => {
    const { id, stmt, path } = JSON.parse(init?.body as string);
    if (String(input) === '/api/file/getFile') return Response.json({ ID: String(path).split('/').at(-1)!.slice(0, -3), Type: 'NodeDocument', Children: [] });
    const row = rows.find((entry) => entry.id === id);
    switch (String(input)) {
      case '/api/query/sql': {
        const offset = Number(stmt.match(/OFFSET (\d+)$/)[1]);
        return response(rows.slice(offset, offset + 50));
      }
      case '/api/filetree/getPathByID': return response({ notebook: notebookId, path: row!.path });
      case '/api/filetree/getHPathByID': return Response.json({ code: 0, data: row!.hpath });
      case '/api/filetree/listDocsByPath': return response({ files: rows });
      case '/api/export/exportPreviewHTML': return response({ id, type: 'NodeDocument', content: '<p>合成正文</p>', attrs: { title: row!.content } });
      default: throw new Error(`意外的思源请求：${String(input)}`);
    }
  };
  const current = rows[0]!.id;
  const preview = await previewShareDocuments(current, notebookId, 'notebook', transport, '无标题');
  expect(preview.map((entry) => entry.documentId)).toEqual(rows.map(({ id }) => id));
  const { sources, target } = await exportShareDocuments(current, notebookId, 'notebook', transport, '无标题', () => {});
  const { form, manifest } = await prepareShareBatch(sources, target, device, undefined, jobId);
  expect(manifest.documents.map(({ documentId }) => documentId)).toEqual(preview.map(({ documentId }) => documentId));
  expect(form.getAll('file')).toHaveLength(2_000);
  expect((form.getAll('file').at(-1) as File).name).toBe(`docs/${rows[1_999]!.id}.html`);

  const baseRevisionId = '00000000-0000-4000-8000-000000000003';
  const update = await prepareShareBatch(sources, target, device, undefined, jobId, baseRevisionId);
  expect(update.manifest.baseRevisionId).toBe(baseRevisionId);
  expect(JSON.parse(update.form.get('manifest') as string)).not.toHaveProperty('access');

  const extraId = '20261203122000-g2p4zkn';
  rows.push({ id: extraId, path: `/${extraId}.sy`, hpath: '/超出上限', content: '超出上限' });
  await expect(previewShareDocuments(current, notebookId, 'notebook', transport, '无标题'))
    .rejects.toMatchObject({ key: 'shareTooManyFiles', params: { limit: 2_000 } });
});

it('查询时拒绝异站分享地址，任务失败时使用本地文案', async () => {
  const site = new PublishSite(origin, vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response({ jobId, state: 'done', shareUrl: '//other.example.test/p/abcdefghijklmnopqrstuv' }))
    .mockResolvedValueOnce(response({ jobId, state: 'failed', errorCode: 'EXPORT_FAILED', errorMessage: '远程文案' })));
  await expect(site.getJob(device, jobId)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  const result = await site.getJob(device, jobId);
  expect(result).toEqual({ state: 'failed', errorCode: 'EXPORT_FAILED' });
});

it('任务结果按服务端告知的分享域名返回完整分享链接', async () => {
  const shareOrigin = 'https://share.example.test';
  const site = new PublishSite(origin, vi.fn<typeof fetch>().mockResolvedValue(
    response({ jobId, state: 'done', shareUrl: `${shareOrigin}/p/abcdefghijklmnopqrstuv`, shareOrigin })));
  expect(await site.getJob(device, jobId)).toEqual({
    state: 'done', shareUrl: `${shareOrigin}/p/abcdefghijklmnopqrstuv` });
});
