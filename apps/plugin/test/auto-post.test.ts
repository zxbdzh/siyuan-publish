import { expect, it, vi } from 'vitest';
import { createAutoPostRunner } from '../src/auto-post.js';
import { PublishSite } from '../src/site.js';

const notebookId = '20261203000000-book001';
const id = '20261203000000-root001';
const revision = '00000000-0000-4000-8000-000000000002';
const metadataDigest = 'a'.repeat(64);
const device = { deviceId: '00000000-0000-4000-8000-000000000001', deviceToken: 'a'.repeat(43) };
const root = { documentId: id, notebookId, path: `/${id}`, hpath: '/测试' };
const queryId = '20261203000000-query01';
const query = 'SELECT * FROM blocks LIMIT 0';
const origin = 'http://127.0.0.1:18968';

function fixture(options: { dynamic?: boolean; lateDraft?: boolean; missingAsset?: boolean; baseline?: boolean;
  autoPublish?: boolean; resultPost?: Record<string, unknown> } = {}) {
  let attributes = 0;
  let jobId: string | null = null;
  const manifestBodies: unknown[] = [];
  const ok = (data: unknown) => Response.json({ code: 0, data });
  const transport = vi.fn(async (url: string, init?: RequestInit) => {
    switch (url) {
      case '/api/query/sql': return ok([{ id, path: `/${id}.sy`, hpath: '/测试', content: '测试' }]);
      case '/api/attr/batchGetBlockAttrs': return ok({ [id]: ++attributes > 1 && options.lateDraft ? { 'custom-blog-draft': 'true' } : {} });
      case '/api/file/getFile': return Response.json({ ID: id, Type: 'NodeDocument',
        Children: options.dynamic ? [{ ID: queryId, Type: 'NodeBlockQueryEmbed',
          Children: [{ Type: 'NodeBlockQueryEmbedScript', Data: query }] }] : [{ Type: 'NodeParagraph' }] });
      case '/api/block/getBlockDOM': return ok({ id, dom: `<div data-type="NodeBlockQueryEmbed" data-node-id="${queryId}" data-content="${query}"></div>` });
      case '/api/search/searchEmbedBlock': return ok({ blocks: [] });
      case '/api/filetree/getPathByID': return ok({ notebook: notebookId, path: `/${id}.sy` });
      case '/api/filetree/getHPathByID': return ok('/测试');
      case '/api/export/exportPreviewHTML': return ok({ id, type: 'NodeDocument',
        content: options.missingAsset ? '<p><img src="assets/missing.png"></p>' : '<p>新正文</p>' });
      case '/api/filetree/listDocsByPath': return ok({ files: [{ id, path: `/${id}.sy` }] });
      case `${origin}/api/device/me`: return ok({ id: device.deviceId, name: '本机', platform: 'desktop',
        autoPublish: options.autoPublish !== false, epoch: 3 });
      case `${origin}/api/publish/preview?automatic=1`: return ok({ epoch: 3, added: [], modified: [{ documentId: id, title: '测试', alias: id }],
        baselines: options.baseline === false ? [] : [{ documentId: id, expectedRevisionId: revision, expectedMetadataDigest: metadataDigest }] });
      case `${origin}/api/publish/jobs?withdraw=0`:
        manifestBodies.push(JSON.parse(String((init?.body as FormData).get('manifest'))));
        jobId = new Headers(init?.headers).get('idempotency-key');
        return ok({ jobId });
      default:
        if (jobId && url === `${origin}/api/publish/jobs/${jobId}`) {
          return ok({ jobId, state: 'done', posts: [options.resultPost ?? { documentId: id, alias: id, url: `/blog/${id}` }] });
        }
        if (url.startsWith('/assets/missing.png?')) return new Response(null, { status: 404 });
        throw new Error(`未配置的合成接口 ${url}`);
    }
  });
  const run = createAutoPostRunner(new PublishSite(origin, transport), device, transport);
  return { transport, manifestBodies, run: () => run([root, { ...root, documentId: notebookId, path: '/', hpath: '/' }],
    { reconcile: false, documentIds: [id] }, new AbortController().signal, async () => true) };
}

it('按保存的文档预览并上传协议四，重叠目录只提交一次', async () => {
  const { run, manifestBodies, transport } = fixture();
  await run();
  expect(manifestBodies).toEqual([expect.objectContaining({ protocol: 4, deviceEpoch: 3, baseRevisionId: null,
    documents: [expect.objectContaining({ documentId: id, expectedRevisionId: revision, expectedMetadataDigest: metadataDigest })] })]);
  expect(transport.mock.calls.at(-1)?.[0]).toMatch(/\/api\/publish\/jobs\/[\da-f-]{36}$/);
});

it('后台只确认任务对应的文档，不依赖文章链接等展示字段', async () => {
  const { run, manifestBodies } = fixture({ resultPost: { documentId: id } });
  await run();
  expect(manifestBodies).toHaveLength(1);
});

it('后台拒绝不属于本篇的完成回执', async () => {
  const { run } = fixture({ resultPost: { documentId: '20261203000000-other01', alias: id, url: `/blog/${id}` } });
  await expect(run()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it.each([{ lateDraft: true }, { baseline: false }])('未获安全发布条件时保留线上版本 %#', async (options) => {
  const { run, manifestBodies } = fixture(options);
  await run();
  expect(manifestBodies).toEqual([]);
});

it('动态查询快照随同一份范围记录提交', async () => {
  const { run, manifestBodies } = fixture({ dynamic: true });
  await run();
  expect(manifestBodies).toEqual([expect.objectContaining({ documents: [expect.objectContaining({
    dynamicScope: [{ blockId: queryId, kind: 'query', sourceId: queryId, viewId: '', rowIds: [], fieldIds: [], sourceIds: [] }],
  })] })]);
});

it('站点取消自动发布身份后不再上传', async () => {
  const { run, manifestBodies } = fixture({ autoPublish: false });
  // 抛错而不是静默返回：作者需要在下一次保存时看到设备已被替换。
  await expect(run()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(manifestBodies).toEqual([]);
});

it('附件暂不可读时不上传，保留失败供调度器重试', async () => {
  const { run, manifestBodies } = fixture({ missingAsset: true });
  await expect(run()).rejects.toMatchObject({ key: 'errorSiyuanAssetMissing' });
  expect(manifestBodies).toEqual([]);
});
