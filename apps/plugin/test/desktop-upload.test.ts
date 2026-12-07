import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import * as http from 'node:http';
import * as https from 'node:https';
import { afterEach, expect, it, vi } from 'vitest';
import { createSiyuanTransport } from '../src/siyuan-transport.js';
import { PublishSite } from '../src/site.js';
import { errorText } from '../src/message-error.js';
import zh_CN from '../src/i18n/zh_CN.json' with { type: 'json' };

// 只提供桌面宿主公开的模块桥；网络、multipart 编码与接收均使用真实实现。
afterEach(() => vi.unstubAllGlobals());
function desktop() {
  vi.stubGlobal('window', { require: (name: string) => name === 'https' ? https : http });
  const proxy = vi.fn<typeof fetch>().mockRejectedValue(new Error('must not use JSON proxy'));
  return { transport: createSiyuanTransport(proxy, 'http://127.0.0.1:6806', 'desktop'), proxy };
}
async function receiver(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test address');
  return { origin: `http://127.0.0.1:${address.port}`, close: async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  } };
}

it('桌面把超过旧代理上限的 multipart 原样送达，不泄露会话或把令牌放进 URL', async () => {
  const { transport, proxy } = desktop();
  const form = new FormData();
  form.set('manifest', '{"target":"post"}');
  form.append('file', new Blob([new Uint8Array(13 * 1024 * 1024).fill(17)]), 'one.bin');
  form.append('file', new Blob([new Uint8Array(13 * 1024 * 1024).fill(39)]), 'two.bin');
  const request = new Request('http://placeholder/api/publish/jobs?previewEpoch=7&withdraw=0', {
    method: 'POST', body: form, headers: { authorization: 'Bearer synthetic', 'idempotency-key': 'same-job',
      cookie: 'private-cookie', referer: 'https://private.test/', origin: 'https://private.test' },
  });
  const original = new Uint8Array(await request.clone().arrayBuffer());
  const expectedHash = createHash('sha256').update(original).digest('hex');
  let received = 0;
  let digest = '';
  let headers: IncomingMessage['headers'] = {};
  let path = '';
  const server = await receiver((req, res) => {
    headers = req.headers; path = req.url ?? '';
    const hash = createHash('sha256');
    req.on('data', (chunk: Buffer) => { received += chunk.length; hash.update(chunk); });
    req.on('end', () => { digest = hash.digest('hex'); res.writeHead(202).end('{"code":0,"data":{"jobId":"same-job"}}'); });
  });
  try {
    const response = await transport(new Request(server.origin + new URL(request.url).pathname + new URL(request.url).search, request));
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ data: { jobId: 'same-job' } });
    expect(received).toBe(original.length);
    expect(received).toBeGreaterThan(24 * 1024 * 1024);
    expect(digest).toBe(expectedHash);
    expect(headers['content-type']).toBe(request.headers.get('content-type'));
    expect(headers.authorization).toBe('Bearer synthetic');
    expect(headers['idempotency-key']).toBe('same-job');
    expect(headers.cookie).toBeUndefined(); expect(headers.referer).toBeUndefined(); expect(headers.origin).toBeUndefined();
    expect(path).toBe('/api/publish/jobs?previewEpoch=7&withdraw=0');
    expect(proxy).not.toHaveBeenCalled();
  } finally { await server.close(); }
}, 15_000);

it.each([
  ['站点 JSON', '{"code":"UPLOAD_TOO_LARGE"}'],
  ['反代页面', '<html>Request Entity Too Large</html>'],
])('提前 HTTP 413（%s）保留超限状态，不等背压也不重传', async (_source, body) => {
  const { transport } = desktop();
  let calls = 0;
  let bytes = 0;
  const server = await receiver((req, res) => {
    calls++;
    req.on('data', (chunk: Buffer) => { bytes += chunk.length; });
    // 先让客户端收到拒绝；立刻强制关仍有入站数据的 TCP 会得到 reset，不是收到 HTTP 413 的场景。
    res.writeHead(413).end(body);
  });
  try {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(26 * 1024 * 1024)]), 'synthetic.bin');
    const site = new PublishSite(server.origin, transport);
    await expect(site.submitShare({ deviceId: 'test', deviceToken: 'synthetic' }, {
      jobId: '00000000-0000-4000-8000-000000000002', form,
    })).rejects.toMatchObject({ code: 'UPLOAD_TOO_LARGE', status: 413 });
    expect(calls).toBe(1);
    expect(bytes).toBeLessThan(26 * 1024 * 1024);
  } finally { await server.close(); }
});

it('307 不向跳转目标发送凭据或请求，也不自动重传', async () => {
  const { transport } = desktop();
  let targetCalls = 0;
  const target = await receiver((_req, res) => { targetCalls++; res.end('{}'); });
  let calls = 0;
  const source = await receiver((_req, res) => { calls++; res.writeHead(307, { location: target.origin }).end(); });
  try {
    const form = new FormData(); form.set('manifest', '{}');
    await expect(new PublishSite(source.origin, transport).submitShare({ deviceId: 'test', deviceToken: 'synthetic' }, {
      jobId: '00000000-0000-4000-8000-000000000002', form,
    })).rejects.toMatchObject({ key: 'errorDesktopUploadRedirect' });
    expect(calls).toBe(1); expect(targetCalls).toBe(0);
  } finally { await source.close(); await target.close(); }
});

it('上传背压期间取消会及时结束并关闭连接', async () => {
  const { transport } = desktop();
  const controller = new AbortController();
  const server = await receiver((req) => { req.pause(); controller.abort(); });
  try {
    const form = new FormData(); form.set('file', new Blob([new Uint8Array(26 * 1024 * 1024)]), 'synthetic.bin');
    await expect(transport(server.origin + '/api/publish/jobs', { method: 'POST', body: form, signal: controller.signal }))
      .rejects.toMatchObject({ key: 'errorSiteTimeout' });
  } finally { await server.close(); }
});

it('接收端 reset 不会卡在 drain，原始异常不显示', async () => {
  const { transport } = desktop();
  const server = await receiver((req) => req.socket.destroy());
  try {
    const form = new FormData(); form.set('file', new Blob([new Uint8Array(26 * 1024 * 1024)]), 'synthetic.bin');
    await expect(transport(server.origin + '/api/publish/jobs', { method: 'POST', body: form }))
      .rejects.toMatchObject({ key: 'errorDesktopUploadConnection' });
  } finally { await server.close(); }
});

it('超过 1 MiB 的站点响应及时终止', async () => {
  const { transport } = desktop();
  const server = await receiver((req, res) => {
    req.resume(); req.once('end', () => res.end('x'.repeat(1024 * 1024 + 1)));
  });
  try {
    const form = new FormData(); form.set('manifest', '{}');
    await expect(transport(server.origin + '/api/publish/jobs', { method: 'POST', body: form }))
      .rejects.toMatchObject({ key: 'errorDesktopUploadResponseTooLarge' });
  } finally { await server.close(); }
});

it.each(['browser-desktop', 'mobile', 'desktop'])('无可用桌面桥的 %s 大包在本地明确拒绝，不编码或调用内核', async (frontend) => {
  vi.stubGlobal('window', {});
  const proxy = vi.fn<typeof fetch>();
  const encoder = vi.spyOn(globalThis, 'btoa');
  try {
    const form = new FormData(); form.set('file', new Blob([new Uint8Array(24 * 1024 * 1024)]), 'synthetic.bin');
    const error = await createSiyuanTransport(proxy, undefined, frontend)('https://site.test/api/publish/jobs', {
      method: 'POST', body: form,
    }).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ key: 'errorSiyuanProxyUploadTooLarge' });
    expect(errorText(error, zh_CN)).toContain('桌面');
    expect(proxy).not.toHaveBeenCalled(); expect(encoder).not.toHaveBeenCalled();
  } finally { encoder.mockRestore(); }
});

it('桌面 JSON 和其他 multipart 端点仍走原内核代理', async () => {
  desktop();
  const proxy = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ code: 0, data: { status: 200, body: '{}' } }));
  const transport = createSiyuanTransport(proxy, undefined, 'desktop');
  await transport('https://site.test/api/publish/preview', { method: 'POST', body: '{}' });
  const form = new FormData(); form.set('file', new Blob(['small']), 'small.txt');
  await transport('https://site.test/api/other', { method: 'POST', body: form });
  expect(proxy).toHaveBeenCalledTimes(2);
});
