import { createHash } from 'node:crypto';
import { REVIEW_IMAGE_CHUNK } from '@siyuan-publish/shared';
import { expect, it, vi } from 'vitest';
import { PublishSite } from '../src/site.js';
import { preparePostBatch, prepareShareBatch } from '../src/publish.js';
import { createSiyuanTransport } from '../src/siyuan-transport.js';
import { errorText } from '../src/message-error.js';
import zh_CN from '../src/i18n/zh_CN.json' with { type: 'json' };

it('预览保留思源转发错误，不能再统一改成无法连接发布站', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 8, msg: 'connection refused', data: null }));
  const site = new PublishSite('https://share.example.test', createSiyuanTransport(send));
  const failure = await site.previewBatch(device, (await emptyBatch()).manifest).catch((error: unknown) => error);
  expect(failure).toMatchObject({ key: 'errorSiyuanProxyConnection', params: { code: 8 } });
  expect(errorText(failure, zh_CN)).toContain('拒绝');
});

it('具体转发错误仍按原策略重试同一上传，不把 HTTP 4xx 当断网重试', async () => {
  vi.useFakeTimers();
  try {
    const jobId = '00000000-0000-4000-8000-000000000002';
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code: 8, msg: 'connection reset', data: null }))
      .mockResolvedValueOnce(Response.json({ code: 0, data: { status: 202,
        body: JSON.stringify({ code: 0, data: { jobId } }) } }));
    const site = new PublishSite('https://share.example.test', createSiyuanTransport(send));
    const form = new FormData();
    form.set('manifest', '{}');
    const uploading = site.submitShare(device, { jobId, form });
    await vi.runAllTimersAsync();
    await uploading;
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[0]![1]!.body as string).headers)
      .toEqual(JSON.parse(send.mock.calls[1]![1]!.body as string).headers);

    const denied = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 }));
    await expect(new PublishSite('https://share.example.test', denied).submitShare(device, { jobId, form }))
      .rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
    expect(denied).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it('站点非 JSON 响应仍显示 HTTP 状态，不暴露响应正文', async () => {
  const site = new PublishSite('https://share.example.test', async () => new Response('private response', { status: 502 }));
  const failure = await site.getDevice(device).catch((error: unknown) => error);
  expect(errorText(failure, zh_CN)).toContain('HTTP 502');
  expect(errorText(failure, zh_CN)).not.toContain('private response');
});

const deviceToken = 'a'.repeat(43);
const deviceId = '00000000-0000-4000-8000-000000000001';
const device = { deviceId, deviceToken };

it('只接受本机的站点摘要，旧站改查原有设备授权，断网或撤权不降级', async () => {
  const status = { deviceId, autoDevice: null, checkedAt: 1, freeBytes: null, minFreeBytes: 0,
    shareOrigin: 'https://read.example.test', readingStyles: true, backups: [] };
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 0, data: status }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { ...status, deviceId: deviceId.replace(/1$/, '2') } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { ...status, shareOrigin: 'https://read.example.test/p/code' } }))
    .mockResolvedValueOnce(new Response('', { status: 404 }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { id: deviceId } }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ code: 'DEVICE_REVOKED' }, { status: 401 }));
  const site = new PublishSite('https://blog.example.test', request);
  await expect(site.getSiteStatus(device)).resolves.toEqual(status);
  expect(request.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit', redirect: 'error',
    headers: { authorization: 'Bearer ' + deviceToken } });
  await expect(site.getSiteStatus(device)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await expect(site.getSiteStatus(device)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await expect(site.getSiteStatus(device)).resolves.toBeNull();
  await expect(site.getSiteStatus(device)).rejects.toMatchObject({ code: 'UNREACHABLE' });
  await expect(site.getSiteStatus(device)).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
  expect(request.mock.calls.filter(([url]) => String(url).endsWith('/api/device/me'))).toHaveLength(1);
});
it('分享读者预览按需取一篇，不发送其它篇目、附件原件、密码和授权设置', async () => {
  const source = { documentId: '20261204120000-doc0001', notebookId: 'book', title: '预览文章', hpath: '/预览文章',
    sourceUpdatedAt: 1, html: '正文', assets: [{ path: 'assets/cover.png', blob: new Blob(['本机图片'], { type: 'image/png' }) }] };
  const batch = await prepareShareBatch([source, { ...source, documentId: source.documentId.slice(0, -1) + '2', title: '其它文章' }],
    { documentId: source.documentId, notebookId: 'book', scope: 'notebook', rootPath: '/' }, device,
    { visibility: 'password', password: '不应回传' });
  const entry = batch.manifest.documents[0]!;
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    code: 0, data: { html: '<p>正文</p>', layoutCss: 'p{}' },
  }));
  const site = new PublishSite('https://share.example.test', transport);
  const { manifest } = batch;
  const result = await site.sharePreview(device, manifest, 0, '正文', new AbortController().signal);
  expect(result.html).toBe('<p>正文</p>');
  const [url, init] = transport.mock.calls[0]!;
  expect(url).toBe('https://share.example.test/api/publish/review/share');
  expect(JSON.parse(String(init?.body))).toEqual({ doc: entry, notebookId: manifest.target.notebookId,
    html: '正文', collection: true });
  expect(String(init?.body)).not.toMatch(/其它文章|不应回传|本机图片/);
});

it('核对旧图按偏移分片，内容与线上摘要不同就拒绝展示', async () => {
  const bytes = Buffer.alloc(REVIEW_IMAGE_CHUNK + 7, 8);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const proof = { signature: 'a'.repeat(64), expiresAt: Date.now() + 10_000 };
  const offsets: number[] = [];
  const site = new PublishSite('https://share.example.test', async (url, init) => {
    expect(url).toBe('https://share.example.test/api/publish/review/image');
    expect(init?.credentials).toBe('omit');
    const input = JSON.parse(init!.body as string);
    expect(input).toMatchObject({ ...proof, hash });
    offsets.push(input.offset);
    return Response.json({ code: 0, data: { mime: 'image/png', size: bytes.length,
      bytes: bytes.subarray(input.offset, input.offset + REVIEW_IMAGE_CHUNK).toString('base64') } });
  });
  const { manifest } = await emptyBatch();
  const get = () => site.reviewImage(device, manifest, proof, hash, new AbortController().signal);
  const image = await get();
  expect(offsets).toEqual([0, REVIEW_IMAGE_CHUNK]);
  expect(image.size).toBe(bytes.length);
  bytes[0] = 1;
  await expect(get()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('专题编排按草稿版本核对结果，不接受其他专题的回执或截断的候选列表', async () => {
  const token = 'm'.repeat(43);
  const draft = { title: '山野', order: 0, members: [deviceId], start: deviceId };
  const article = { id: deviceId, title: '山径', alias: 'hill' };
  const success = (data: object) => Response.json({ code: 0, data });
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(success({ id: deviceId, version: 1, draft, articles: [article] }))
    .mockResolvedValueOnce(success({ id: deviceId, version: 1, draft, articles: [article] }))
    .mockResolvedValueOnce(success({ articles: [article], count: 2 }))
    .mockResolvedValueOnce(success({ id: '00000000-0000-4000-8000-000000000077', version: 2 }))
    .mockResolvedValueOnce(success({ shares: [], hasMore: false }));
  const site = new PublishSite('https://share.example.test', send);
  expect((await site.editTopic(token, null, { version: 0, draft })).draft).toEqual(draft);
  await expect(site.editTopic(token, deviceId, { version: 1, draft })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await expect(site.topicArticles(token, '', '', 0, true)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await expect(site.publishTopic(token, deviceId, 1, 'proof')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await site.recommendations(token, '仅团队可见', 0, true);
  expect(String(send.mock.calls[4]![0])).toMatch(/\/api\/topics\/links$/);
  expect(JSON.parse(String(send.mock.calls[4]![1]?.body))).toEqual({ query: '仅团队可见', offset: 0, invalid: true });
  expect(send.mock.calls.every(([, options]) => new Headers(options?.headers).get('authorization') === 'Bearer ' + token)).toBe(true);
});

it('管理凭据单项申请后才能使用，撤权时不重放回复或借用作者登录态', async () => {
  const token = 'm'.repeat(43);
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 0, data: { id: deviceId, token } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { permissions: [
      { scope: 'comments', id: deviceId, approved: true, expiresAt: 1 },
    ] } }))
    .mockResolvedValueOnce(Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 }));
  const site = new PublishSite('https://share.example.test', send);
  const grant = await site.applyFor(device, 'comments');
  expect((await site.permissions(device))[0]).toMatchObject({ id: grant.id, approved: true });
  await expect(site.reply(grant.token, deviceId, '收到')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization')))
    .toEqual([deviceToken, deviceToken, token].map(value => 'Bearer ' + value));
  expect(send.mock.calls.every(([url, init]) => !String(url).includes(token) &&
    init?.credentials === 'omit' && init.redirect === 'error')).toBe(true);
});

it('拒绝将站点返回的无效篇目作为思源原文入口', async () => {
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0,
    data: { comments: [{ documentId: '../other', id: deviceId }], hasMore: false } }));
  await expect(site.comments('m'.repeat(43), { status: 'pending' }, 0)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});
const deviceState = { id: deviceId, name: '思源桌面', platform: 'desktop', autoPublish: true, epoch: 3 };
const entry = { documentId: '20261204120000-doc0001', title: '新标题', alias: 'post' };
const preview = { epoch: 3, added: [entry], modified: [{ ...entry, currentTitle: '旧标题' }], withdrawn: [entry] };
const emptyBatch = () => preparePostBatch([], {
  documentId: entry.documentId, notebookId: 'notebook', hpath: '/', path: '/',
}, device);

it('连接探测不发送凭据，仅在站点身份与绑定能力匹配时通过', async () => {
  const origin = 'https://share.example.test';
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data: {
    service: 'siyuan-publish', origin, pairingReady: true,
  } }));
  await expect(new PublishSite(origin, transport).testConnection()).resolves.toBeUndefined();
  expect(transport).toHaveBeenCalledWith(`${origin}/api/auth/device/info`, expect.objectContaining({
    credentials: 'omit', redirect: 'error',
  }));
  expect(transport.mock.calls[0]?.[1]?.headers).toBeUndefined();
});

it('连接探测区分不可达、非发布站、错误主地址与未就绪', async () => {
  const origin = 'https://share.example.test';
  const site = (data: object) => new PublishSite(origin, async () => Response.json({ code: 0, data }));
  await expect(new PublishSite(origin, async () => { throw new Error('internal diagnostic'); }).testConnection())
    .rejects.toMatchObject({ code: 'UNREACHABLE' });
  await expect(new PublishSite(origin, async () => new Response('unrelated')).testConnection())
    .rejects.toMatchObject({ key: 'errorSiteProbeMismatch' });
  await expect(site({ service: 'siyuan-publish', origin: 'https://another.example.test', pairingReady: true }).testConnection())
    .rejects.toMatchObject({ key: 'errorSiteOriginMismatch' });
  await expect(site({ service: 'siyuan-publish', origin, pairingReady: false }).testConnection())
    .rejects.toMatchObject({ key: 'errorSitePairingUnavailable' });
});

it('短码确认后才获得设备凭据，撤销后的请求提示重新绑定', async () => {
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 0, data: {
      userCode: 'ABCD-2345', deviceCode: 'b'.repeat(43), expiresAt: Date.now() + 60_000,
      verificationUrl: 'https://share.example.test/admin/devices',
    } }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ code: 'AUTHORIZATION_PENDING' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { deviceId, deviceToken } }))
    .mockResolvedValueOnce(Response.json({ code: 'DEVICE_REVOKED' }, { status: 401 }));
  const site = new PublishSite('https://share.example.test/', transport);
  const pairing = await site.startPairing('合成设备', 'desktop');
  expect(pairing.userCode).toBe('ABCD-2345');
  expect(pairing.verificationUrl).toBe('https://share.example.test/admin/devices');
  expect(await site.claimPairing(pairing.deviceCode)).toBeNull();
  const device = await site.claimPairing(pairing.deviceCode);
  expect(device).toEqual({ deviceId, deviceToken });
  await expect(site.checkDevice(device!)).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
  expect(new Headers(transport.mock.calls[3]?.[1]?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
  expect(transport.mock.calls.every(([, options]) => options?.credentials === 'omit' && options.redirect === 'error')).toBe(true);
});
it('读取站点报告的博客自动发布设备与其他已授权设备是否未核实', async () => {
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data: {
    ...deviceState, autoPublish: false, autoPostDevice: 'other', otherAuthorizedDevices: true,
  } }));
  await expect(site.getDevice(device)).resolves.toMatchObject({ autoPublish: false,
    autoPostDevice: 'other', otherAuthorizedDevices: true });
});


it('拒绝把设备授权引导到另一站点', async () => {
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data: {
    userCode: 'ABCD-2345', deviceCode: 'b'.repeat(43), expiresAt: Date.now() + 60_000,
    verificationUrl: 'https://another.example.test/admin/devices',
  } }));
  await expect(site.startPairing('合成设备', 'desktop')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  expect(() => new PublishSite('http://share.example.test')).toThrow('HTTPS');
});

it.each([true, false])('读取设备的自动发布状态 %s 与接管轮次', async (autoPublish) => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data: { ...deviceState, autoPublish } }));
  const site = new PublishSite('https://share.example.test', transport);
  expect(await site.getDevice(device)).toEqual({ ...deviceState, autoPublish });
  expect(transport.mock.calls[0]?.[0]).toBe('https://share.example.test/api/device/me');
  expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
});

it.each([
  { ...deviceState, id: 'another-device' }, { ...deviceState, name: null }, { ...deviceState, platform: 1 },
  { ...deviceState, autoPublish: 1 }, { ...deviceState, autoPublish: undefined },
  { ...deviceState, autoPostDevice: 'other' }, { ...deviceState, autoPublish: false, autoPostDevice: 'current' },
  { ...deviceState, autoPublish: false, autoPostDevice: 'invalid' }, { ...deviceState, otherAuthorizedDevices: 1 },
  { ...deviceState, epoch: '3' }, { ...deviceState, epoch: -1 }, { ...deviceState, epoch: 1.5 },
  { ...deviceState, epoch: Number.MAX_SAFE_INTEGER + 1 },
])('设备状态格式非法时拒绝响应 %#', async (data) => {
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data }));
  await expect(site.getDevice(device)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('用设备凭据读取指定文档的分享，并把站内路径还原为完整地址', async () => {
  const share = { revisionId: deviceId, shareUrl: '/p/abcdefghijklmnopqrstuv', hasDirectory: false };
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data: { shares: [share] } }));
  const origin = 'https://share.example.test';
  const site = new PublishSite(origin, transport);
  await expect(site.listDocumentShares(device, entry.documentId)).resolves.toEqual([{ ...share, shareUrl: origin + share.shareUrl }]);
  const [url, options] = transport.mock.calls[0]!;
  expect(url).toBe(`${origin}/api/device/shares/${entry.documentId}`);
  expect(options).toMatchObject({ credentials: 'omit', redirect: 'error' });
  expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
});

it('解析完整分享成员清单，并保留成员路径与顺序', async () => {
  const members = [
    { documentId: entry.documentId, title: '主文档', treePath: '/tree/main', position: 0 },
    { documentId: '20261203110000-hijklmn', title: '独立文档', treePath: null, position: 2 },
  ];
  const share = { revisionId: deviceId, shareUrl: '/p/abcdefghijklmnopqrstuv', hasDirectory: true,
    members, membersComplete: true };
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data: { shares: [share] } }));
  await expect(site.listDocumentShares(device, entry.documentId)).resolves.toEqual([{
    ...share, shareUrl: 'https://share.example.test/p/abcdefghijklmnopqrstuv',
  }]);
});

it('成员数据部分无效时保留可核对成员但不得标为完整', async () => {
  const share = { revisionId: deviceId, shareUrl: '/p/abcdefghijklmnopqrstuv', hasDirectory: true, membersComplete: true,
    members: [
      { documentId: entry.documentId, title: '主文档', treePath: '/tree/main', position: 0 },
      { documentId: 'invalid', title: '无效 ID', treePath: null, position: 1 },
      { documentId: entry.documentId, title: '重复项', treePath: null, position: 2 },
      { documentId: '20261203110000-hijklmn', title: '无效位置', treePath: null, position: -1 },
    ] };
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data: { shares: [share] } }));
  await expect(site.listDocumentShares(device, entry.documentId)).resolves.toEqual([{
    revisionId: deviceId, shareUrl: 'https://share.example.test/p/abcdefghijklmnopqrstuv', hasDirectory: true,
    members: [share.members[0]], membersComplete: false,
  }]);
});

it('旧站缺少成员字段时只返回可见分享；成员字段仅缺一项则拒绝响应', async () => {
  const share = { revisionId: deviceId, shareUrl: '/p/abcdefghijklmnopqrstuv', hasDirectory: false };
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data: { shares: [share] } }));
  await expect(site.listDocumentShares(device, entry.documentId)).resolves.toEqual([{
    ...share, shareUrl: 'https://share.example.test/p/abcdefghijklmnopqrstuv',
  }]);
  for (const partial of [{ ...share, members: [] }, { ...share, membersComplete: false }]) {
    const partialSite = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data: { shares: [partial] } }));
    await expect(partialSite.listDocumentShares(device, entry.documentId)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  }
});

it('任务返回已知篇数、未知旧任务篇数及显式 null，不猜测未知值', async () => {
  const jobId = '00000000-0000-4000-8000-000000000005';
  const responses = [
    { jobId, state: 'done', shareUrl: '/p/abcdefghijklmnopqrstuv', documentCount: 3 },
    { jobId, state: 'done', shareUrl: '/p/abcdefghijklmnopqrstuv' },
    { jobId, state: 'done', shareUrl: '/p/abcdefghijklmnopqrstuv', documentCount: null },
  ];
  const transport = vi.fn<typeof fetch>();
  for (const data of responses) transport.mockResolvedValueOnce(Response.json({ code: 0, data }));
  const site = new PublishSite('https://share.example.test', transport);
  await expect(site.getJob(device, jobId)).resolves.toEqual({ state: 'done', shareUrl: 'https://share.example.test/p/abcdefghijklmnopqrstuv', documentCount: 3 });
  await expect(site.getJob(device, jobId)).resolves.toEqual({ state: 'done', shareUrl: 'https://share.example.test/p/abcdefghijklmnopqrstuv' });
  await expect(site.getJob(device, jobId)).resolves.toEqual({ state: 'done', shareUrl: 'https://share.example.test/p/abcdefghijklmnopqrstuv', documentCount: null });
});

it.each([0, 1.5, '3'])('拒绝无效任务篇数 %s', async (documentCount) => {
  const jobId = '00000000-0000-4000-8000-000000000005';
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data: {
    jobId, state: 'done', shareUrl: '/p/abcdefghijklmnopqrstuv', documentCount,
  } }));
  await expect(site.getJob(device, jobId)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it.each([
  null,
  [{ revisionId: deviceId, shareUrl: '//another.example.test/p/abcdefghijklmnopqrstuv', hasDirectory: false }],
  [{ revisionId: 'invalid', shareUrl: '/p/abcdefghijklmnopqrstuv', hasDirectory: false }],
  [{ revisionId: deviceId, shareUrl: '/p/abcdefghijklmnopqrstuv', hasDirectory: 1 }],
])('拒绝无效分享列表 %#', async (shares) => {
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data: { shares } }));
  await expect(site.listDocumentShares(device, entry.documentId)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('用同一份批次清单预览新增、修改、撤下，并发送设备鉴权与 JSON', async () => {
  const batch = await preparePostBatch([{
    documentId: entry.documentId, notebookId: 'notebook', title: entry.title, hpath: '/笔记',
    html: '<p>正文</p>', assets: [], sourceUpdatedAt: 1760000000000,
  }], { documentId: entry.documentId, notebookId: 'notebook', hpath: '/笔记' }, device);
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data: preview }));
  const site = new PublishSite('https://share.example.test', transport);
  expect(await site.previewBatch(device, batch.manifest)).toEqual(preview);
  const [url, options] = transport.mock.calls[0]!;
  expect(url).toBe('https://share.example.test/api/publish/preview');
  expect(options).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error' });
  expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
  expect(new Headers(options?.headers).get('content-type')).toBe('application/json');
  expect(JSON.parse(options?.body as string)).toEqual({ target: batch.manifest.target, documents: batch.manifest.documents });
  expect(JSON.parse(options?.body as string).documents[0].htmlPath).toBe(`docs/${entry.documentId}.html`);
});

it('自动预览只返回有明确版本基线的变化，旧站响应不允许自动发布', async () => {
  const source = { documentId: entry.documentId, notebookId: 'notebook', title: entry.title,
    hpath: '/笔记', html: '<p>正文</p>', assets: [], sourceUpdatedAt: 1760000000000 };
  const pausedId = '20260101000000-paused1';
  const newId = '20260101000000-newdoc1';
  const documents = [source, { ...source, documentId: newId }, { ...source, documentId: pausedId }]
    .map((doc, siblingOrder) => ({ ...doc, treePath: `/${doc.documentId}`, siblingOrder }));
  const { manifest } = await preparePostBatch(documents,
    { documentId: entry.documentId, notebookId: 'notebook', hpath: '/', path: '/' }, device);
  const data = { epoch: 3, added: [{ ...entry, documentId: newId }],
    modified: [entry, { ...entry, documentId: pausedId }] };
  const metadata = 'a'.repeat(64);
  const existing = { expectedRevisionId: deviceId, expectedMetadataDigest: metadata };
  const unpublished = { expectedRevisionId: null, expectedMetadataDigest: null };
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 0, data: { ...data, baselines: [
      { documentId: entry.documentId, ...existing }, { documentId: newId, ...unpublished },
    ] } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { ...data, baselines: [
      { documentId: entry.documentId, ...unpublished },
    ] } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { ...data, baselines: [
      { documentId: entry.documentId, expectedRevisionId: deviceId },
    ] } }));
  const origin = 'http://127.0.0.1:18968';
  const site = new PublishSite(origin, transport);
  expect(await site.previewAutomaticPost(device, manifest)).toEqual({ epoch: 3,
    baselineByDocument: new Map<string, typeof existing | typeof unpublished>([[entry.documentId, existing], [newId, unpublished]]) });
  expect(transport.mock.calls[0]![0]).toBe(`${origin}/api/publish/preview?automatic=1`);
  expect((await site.previewAutomaticPost(device, manifest)).baselineByDocument.size).toBe(0);
  await expect(site.previewAutomaticPost(device, manifest)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await expect(site.previewAutomaticPost(device, manifest)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('空批次与无差异响应也能用于接管预览', async () => {
  const result = { epoch: 0, added: [], modified: [], withdrawn: [] };
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data: result }));
  expect(await site.previewBatch(device, (await emptyBatch()).manifest)).toEqual(result);
});

it.each([
  { ...preview, epoch: '3' }, { ...preview, epoch: -1 }, { ...preview, epoch: 0.5 },
  { ...preview, epoch: Number.MAX_SAFE_INTEGER + 1 },
  ...(['added', 'modified', 'withdrawn'] as const).flatMap((group) => [
    { ...preview, [group]: undefined }, { ...preview, [group]: {} },
    { ...preview, [group]: [null] }, { ...preview, [group]: ['post'] }, { ...preview, [group]: [[]] },
    ...(['documentId', 'title', 'alias'] as const).map((field) => ({ ...preview,
      [group]: [{ ...entry, currentTitle: '旧标题', [field]: 1 }] })),
  ]),
  { ...preview, modified: [entry] }, { ...preview, modified: [{ ...entry, currentTitle: 1 }] },
])('预览响应字段或条目非法时返回 INVALID_RESPONSE %#', async (data) => {
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data }));
  await expect(site.previewBatch(device, (await emptyBatch()).manifest)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('预览请求失败时保留服务端错误或网络错误', async () => {
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 'DEVICE_REVOKED' }, { status: 401 }))
    .mockRejectedValueOnce(new TypeError('network'));
  const site = new PublishSite('https://share.example.test', transport);
  const { manifest } = await emptyBatch();
  await expect(site.previewBatch(device, manifest)).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
  await expect(site.previewBatch(device, manifest)).rejects.toMatchObject({ code: 'UNREACHABLE' });
});

it('解除单篇历史暂停需要匹配刚核对的版本，整个博客的暂停独立保留', async () => {
  const state = { documentId: '20261204120000-doc0001', alias: 'post', status: 'active', title: '项目手册',
    autoUpdatePaused: false, blogPaused: true, readable: true, updatedAt: 10,
    publicationId: '00000000-0000-4000-8000-000000000002', revisionId: '00000000-0000-4000-8000-000000000003' };
  const transport = vi.fn<typeof fetch>(async () => Response.json({ code: 0, data: state }));
  const site = new PublishSite('https://example.test', transport);
  expect(await site.resumeAutoUpdate(device, state.documentId, state.revisionId)).toMatchObject(state);
  expect(JSON.parse(String(transport.mock.calls[0]![1]?.body))).toEqual({ revisionId: state.revisionId });
  await expect(site.resumeAutoUpdate(device, state.documentId, '00000000-0000-4000-8000-000000000004'))
    .rejects.toMatchObject({ code: 'PROTECTION_STALE' });
});
it('读取文章自动更新状态，文档不是文章时返回 null，并可手动恢复', async () => {
  const payload = { documentId: '20261204120000-doc0001', alias: 'post', status: 'active', autoUpdatePaused: true };
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 0, data: payload }))
    .mockResolvedValueOnce(Response.json({ code: 'NOT_FOUND' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { ...payload, autoUpdatePaused: false } }));
  const site = new PublishSite('https://share.example.test', transport);
  const device = { deviceId, deviceToken };
  expect(await site.getPostState(device, '20261204120000-doc0001')).toEqual(payload);
  expect(await site.getPostState(device, '20261204120000-doc0002')).toBeNull();
  expect(await site.resumeAutoUpdate(device, '20261204120000-doc0001')).toMatchObject({ autoUpdatePaused: false });
  expect(transport.mock.calls[2]?.[1]?.method).toBe('POST');
  expect(new Headers(transport.mock.calls[2]?.[1]?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
});

it('上传断网时自动重试，同一任务 ID 与幂等键不会重复入队', async () => {
  const jobId = '00000000-0000-4000-8000-000000000002';
  const transport = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new TypeError('network'))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { jobId, state: 'queued' } }, { status: 202 }));
  const site = new PublishSite('https://share.example.test', transport);
  const form = new FormData();
  form.set('manifest', '{}');
  await site.submitShare(device, { jobId, form });
  expect(transport).toHaveBeenCalledTimes(2);
  expect(new Headers(transport.mock.calls[1]?.[1]?.headers).get('idempotency-key')).toBe(jobId);
  expect(new Headers(transport.mock.calls[1]?.[1]?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
});

it('手动重试保留的上传，未找到时抛出 NOT_FOUND', async () => {
  const jobId = '00000000-0000-4000-8000-000000000003';
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 0, data: { jobId, state: 'queued' } }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ code: 'NOT_FOUND' }, { status: 404 }));
  const site = new PublishSite('https://share.example.test', transport);
  await site.retryJob(device, jobId);
  expect(transport.mock.calls[0]?.[0]).toBe(`https://share.example.test/api/publish/jobs/${jobId}/retry`);
  expect(transport.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error' });
  await expect(site.retryJob(device, jobId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('更新上传带预览轮次和不撤下标记，普通发布不带这些参数', async () => {
  const jobId = '00000000-0000-4000-8000-000000000004';
  const transport = vi.fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ code: 0, data: { jobId, state: 'queued' } }, { status: 202 }));
  const site = new PublishSite('https://share.example.test', transport);
  const form = new FormData();
  form.set('manifest', '{}');
  await site.submitShare(device, { jobId, form }, { previewEpoch: 4, noWithdraw: true });
  expect(transport.mock.calls[0]?.[0]).toBe('https://share.example.test/api/publish/jobs?previewEpoch=4&withdraw=0');
  await site.submitShare(device, { jobId, form });
  expect(transport.mock.calls[1]?.[0]).toBe('https://share.example.test/api/publish/jobs');
});

it('旧站只降级普通记录列表，不拿前 200 条冒充全站搜索，也不把短链接写入 URL', async () => {
  const transport = vi.fn<typeof fetch>(async url => String(url).endsWith('/records/search')
    ? new Response('', { status: 404 }) : Response.json({ code: 0, data: { records: [] } }));
  const site = new PublishSite('https://share.example.test', transport);
  const input = { filter: 'active' as const, offset: 0, category: '', query: '' };
  await expect(site.searchRecords(device, input)).resolves.toEqual({ records: [], hasMore: false, limited: true });
  await expect(site.searchRecords(device, { ...input, query: '/p/secret' })).rejects.toMatchObject({ status: 404 });
  expect(transport.mock.calls.map(([url]) => new URL(String(url)).search)).toEqual(['', '?filter=active', '']);
});
it('读取已发布记录并按状态还原站内链接', async () => {
  const records = [
    { publicationId: deviceId, kind: 'share', documentId: entry.documentId, notebookId: entry.documentId,
      title: '合成分享', path: '/p/abcdefghijklmnopqrstuv', status: 'active', updatedAt: 1,
      visibility: 'password', hasPassword: true, expiresAt: null },
    { publicationId: '00000000-0000-4000-8000-000000000002', kind: 'post', documentId: entry.documentId,
      notebookId: entry.documentId, title: '合成文章', path: '/blog/post', alias: 'post',
      status: 'withdrawn', updatedAt: 2 },
  ];
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data: { records } }));
  const site = new PublishSite('https://share.example.test', transport);
  const [share, post] = records;
  const { path: sharePath, ...shareRest } = share!;
  const { path: postPath, ...postRest } = post!;
  await expect(site.listRecords(device, 'history')).resolves.toEqual([
    { ...shareRest, burnAfterRead: false, burnedAt: null, url: `https://share.example.test${sharePath}` },
    { ...postRest, url: `https://share.example.test${postPath}` },
  ]);
  expect(transport.mock.calls[0]?.[0]).toBe('https://share.example.test/api/device/records?filter=history');
  expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
});

it('接受已焚毁的记录并保留焚毁时间', async () => {
  const records = [{ publicationId: deviceId, kind: 'share', documentId: entry.documentId,
    notebookId: entry.documentId, title: '合成分享', path: '/p/abcdefghijklmnopqrstuv', status: 'burned',
    updatedAt: 1, visibility: 'link', hasPassword: false, expiresAt: null, burnAfterRead: true, burnedAt: 1700 }];
  const site = new PublishSite('https://share.example.test',
    async () => Response.json({ code: 0, data: { records } }));
  await expect(site.listRecords(device, 'history')).resolves.toEqual([{
    publicationId: deviceId, kind: 'share', documentId: entry.documentId, notebookId: entry.documentId,
    title: '合成分享', status: 'burned', updatedAt: 1, visibility: 'link', hasPassword: false,
    expiresAt: null, burnAfterRead: true, burnedAt: 1700,
    url: 'https://share.example.test/p/abcdefghijklmnopqrstuv',
  }]);
});

it.each([
  [{ publicationId: deviceId, kind: 'share', documentId: entry.documentId, notebookId: entry.documentId,
    title: '合成分享', path: 'https://another.example.test/p/abcdefghijklmnopqrstuv', status: 'active',
    updatedAt: 1, visibility: 'link', hasPassword: false, expiresAt: null }],
  [{ publicationId: deviceId, kind: 'share', documentId: entry.documentId, notebookId: entry.documentId,
    title: '合成分享', path: '/p/short', status: 'active', updatedAt: 1,
    visibility: 'link', hasPassword: false, expiresAt: null }],
  [{ publicationId: deviceId, kind: 'share', documentId: entry.documentId, notebookId: entry.documentId,
    title: '合成分享', path: '/p/abcdefghijklmnopqrstuv', status: 'draft', updatedAt: 1,
    visibility: 'link', hasPassword: 1, expiresAt: null }],
  [{ publicationId: deviceId, kind: 'post', documentId: entry.documentId, notebookId: entry.documentId,
    title: '合成文章', path: '/blog/post?x=1', alias: 'post', status: 'active', updatedAt: 1 }],
  [{ publicationId: deviceId, kind: 'post', documentId: entry.documentId, notebookId: entry.documentId,
    title: '合成文章', path: '/blog/post', alias: '', status: 'active', updatedAt: 1 }],
])('拒绝无效的已发布记录 %#', async (records) => {
  const site = new PublishSite('https://share.example.test',
    async () => Response.json({ code: 0, data: { records } }));
  await expect(site.listRecords(device)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('分享设置、撤销恢复和文章下线使用设备凭据并校验响应', async () => {
  const id = deviceId;
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 0, data: { publicationId: id, status: 'active' } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { publicationId: id, status: 'revoked' } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { publicationId: id, status: 'expired' } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { publicationId: id, status: 'withdrawn' } }));
  const site = new PublishSite('https://share.example.test', transport);
  await site.updateShareSettings(device, id, { visibility: 'password', password: '新密码', expiresAt: null });
  const [patchUrl, patchOptions] = transport.mock.calls[0]!;
  expect(patchUrl).toBe(`https://share.example.test/api/device/shares/${id}`);
  expect(patchOptions?.method).toBe('PATCH');
  expect(new Headers(patchOptions?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
  expect(JSON.parse(String(patchOptions?.body))).toEqual({ visibility: 'password', password: '新密码', expiresAt: null });
  await site.revokeShare(device, id);
  await site.restoreShare(device, id);
  await site.withdrawPost(device, id);
  expect(transport.mock.calls.slice(1).map(([url]) => url)).toEqual([
    `https://share.example.test/api/device/shares/${id}/revoke`,
    `https://share.example.test/api/device/shares/${id}/restore`,
    `https://share.example.test/api/device/posts/${id}/withdraw`,
  ]);
  // 思源转发按 JSON 声明内容类型，动作请求必须带空 JSON，否则站点解析空体会 400。
  for (const [, options] of transport.mock.calls.slice(1)) {
    expect(options?.method).toBe('POST');
    expect(new Headers(options?.headers).get('content-type')).toBe('application/json');
    expect(options?.body).toBe('{}');
  }
  transport.mockResolvedValueOnce(Response.json({ code: 'SHARE_REVOKED' }, { status: 409 }));
  await expect(site.updateShareSettings(device, id, { visibility: 'link', expiresAt: null }))
    .rejects.toMatchObject({ code: 'SHARE_REVOKED' });
});

it('按服务端告知的分享域名还原分享链接，博客主域保持不变', async () => {
  const shareOrigin = 'https://share.example.test';
  const share = { revisionId: deviceId, shareUrl: '/p/abcdefghijklmnopqrstuv', hasDirectory: false };
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data: {
    shares: [share], shareOrigin } }));
  const site = new PublishSite('https://publish.example.test', transport);
  await expect(site.listDocumentShares(device, entry.documentId)).resolves.toEqual([
    { ...share, shareUrl: `${shareOrigin}${share.shareUrl}` }]);
});

it.each([
  { shareOrigin: 'https://share.example.test/path' },
  { shareOrigin: 'http://share.example.test' },
  { shareOrigin: 1 },
])('拒绝格式非法的分享域名 %#', async (extra) => {
  const site = new PublishSite('https://publish.example.test', async () => Response.json({ code: 0, data: {
    shares: [], ...extra } }));
  await expect(site.listDocumentShares(device, entry.documentId)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('已发布列表只放行分享域名的分享链接，博客链接仍限博客主域', async () => {
  const shareOrigin = 'https://share.example.test';
  const base = { documentId: entry.documentId, notebookId: 'notebook', title: '合成内容', status: 'active', updatedAt: 1 };
  const rows = [
    { ...base, publicationId: deviceId, kind: 'share', path: '/p/abcdefghijklmnopqrstuv',
      visibility: 'link', hasPassword: false, expiresAt: null },
    { ...base, publicationId: deviceId, kind: 'post', path: '/blog/hello', alias: 'hello' },
  ];
  const list = (records: object[]) => new PublishSite('https://publish.example.test',
    async () => Response.json({ code: 0, data: { records, shareOrigin } })).listRecords(device);

  await expect(list(rows)).resolves.toMatchObject([
    { url: `${shareOrigin}/p/abcdefghijklmnopqrstuv` },
    { url: 'https://publish.example.test/blog/hello' },
  ]);
  // 博客记录不能借用分享域名，否则插件会把不可信来源当成站内链接。
  await expect(list([{ ...rows[1]!, path: `${shareOrigin}/blog/hello` }]))
    .rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});
