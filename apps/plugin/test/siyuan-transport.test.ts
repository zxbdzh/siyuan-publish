import { expect, it, vi } from 'vitest';
import { createSiyuanTransport } from '../src/siyuan-transport.js';
import { errorText } from '../src/message-error.js';
import zh_CN from '../src/i18n/zh_CN.json' with { type: 'json' };

it('内核拒绝转发时显示错误码和安全原因，不暴露原始消息中的凭据和正文', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 8,
    msg: 'forward request failed: context deadline exceeded https://private.test/?token=secret Bearer private-token 正文', data: null }));
  const failure = await createSiyuanTransport(send)('https://share.example.test/api/publish/preview').catch((error: unknown) => error);
  expect(failure).toMatchObject({ key: 'errorSiyuanProxyTimeout', params: { code: 8 } });
  const text = errorText(failure, zh_CN);
  expect(text).toContain('超时');
  expect(text).toContain('8');
  expect(text).not.toMatch(/private|secret|正文|Bearer/);
});

it.each([
  ['no such host', 'errorSiyuanProxyDns'],
  ['x509: certificate signed by unknown authority', 'errorSiyuanProxyTls'],
  // Windows 的系统代理出口失败会同时带 proxyconnect 和 connectex，先归类到代理。
  ['forward request failed: proxyconnect tcp: dial tcp 127.0.0.1:7890: connectex: No connection could be made', 'errorSiyuanProxyProxy'],
  ['forward request failed: connectex: No connection could be made because the target machine actively refused it', 'errorSiyuanProxyConnection'],
  ['unknown private response Bearer secret', 'errorSiyuanProxyRejected'],
])('内核错误 %s 只展示固定原因和错误码', async (msg, key) => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 8, msg, data: null }));
  const failure = await createSiyuanTransport(send)('https://share.example.test/api/publish/preview').catch((error: unknown) => error);
  expect(failure).toMatchObject({ key, params: { code: 8 } });
  expect(errorText(failure, zh_CN)).not.toMatch(/private|secret|Bearer/);
});

it('内核 URL 或请求体校验失败不提示检查网络', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 1, msg: 'invalid [url]', data: null }));
  const failure = await createSiyuanTransport(send)('https://share.example.test/api/device/shares/x').catch((error: unknown) => error);
  expect(failure).toMatchObject({ key: 'errorSiyuanProxyRejected', params: { code: 1 } });
  expect(errorText(failure, zh_CN)).not.toContain('网络');
});

it('错误消息里的 URL 域名不参与原因判断', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 8,
    msg: 'forward request failed: Get "https://tls.example.test/api/device/shares/x": connectex: No connection could be made', data: null }));
  const failure = await createSiyuanTransport(send)('https://share.example.test/api/device/shares/x').catch((error: unknown) => error);
  expect(failure).toMatchObject({ key: 'errorSiyuanProxyConnection' });
});

it.each([
  [new TypeError('secret'), 'errorSiyuanProxyUnavailable'],
  [new DOMException('secret', 'TimeoutError'), 'errorSiyuanProxyLocalTimeout'],
])('无法请求本机内核时保留本机失败分类 %#', async (error, key) => {
  const send = vi.fn<typeof fetch>().mockRejectedValue(error);
  const failure = await createSiyuanTransport(send)('https://share.example.test/api/publish/preview').catch((error: unknown) => error);
  expect(failure).toMatchObject({ key });
  expect(errorText(failure, zh_CN)).not.toContain('secret');
});

it('编码失败时标明尚未调用内核且不展示原始异常', async () => {
  const send = vi.fn<typeof fetch>();
  const encode = vi.spyOn(globalThis, 'btoa').mockImplementation(() => { throw new Error('Bearer secret 正文'); });
  try {
    const failure = await createSiyuanTransport(send)('https://share.example.test/api/publish/preview', {
      method: 'POST', body: '{}',
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ key: 'errorSiyuanProxyEncodeFailed' });
    expect(send).not.toHaveBeenCalled();
    expect(errorText(failure, zh_CN)).not.toMatch(/secret|正文|Bearer/);
  } finally { encode.mockRestore(); }
});

it('思源内核 HTTP 错误显示状态码而不是丢失响应', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response('private response', { status: 413 }));
  const failure = await createSiyuanTransport(send)('https://share.example.test/api/publish/preview').catch((error: unknown) => error);
  expect(errorText(failure, zh_CN)).toContain('HTTP 413');
  expect(errorText(failure, zh_CN)).not.toContain('private response');
});

it('让思源内核转发完整 multipart，且不向下游发送思源会话或跟随跳转', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data: {
    status: 202, body: '{"code":0}', contentType: 'application/json',
  } }));
  const transport = createSiyuanTransport(send);
  const form = new FormData();
  form.append('manifest', '{}');
  form.append('file', new Blob(['正文'], { type: 'text/html' }), 'docs/source.html');
  const response = await transport('https://share.example.test/api/publish/jobs', { method: 'POST', body: form,
    headers: { authorization: 'Bearer synthetic', 'idempotency-key': 'job', cookie: 'must-not-forward' } });
  const [localPath, options] = send.mock.calls[0]!;
  expect(localPath).toBe('/api/network/forwardProxy');
  const proxy = JSON.parse(options?.body as string);
  expect(proxy).toMatchObject({ url: 'https://share.example.test/api/publish/jobs', method: 'POST', redirect: false,
    payloadEncoding: 'base64', headers: [{ authorization: 'Bearer synthetic', 'idempotency-key': 'job' }] });
  expect(proxy.contentType).toMatch(/^multipart\/form-data; boundary=/);
  const body = Buffer.from(proxy.payload, 'base64').toString('utf8');
  expect(body.indexOf('name="manifest"')).toBeLessThan(body.indexOf('name="file"; filename="docs/source.html"'));
  expect(body).toContain('正文');
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ code: 0 });
});

it('用内核明确支持的字节编码转发 JSON 请求体', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data: { status: 201, body: '{}' } }));
  const body = JSON.stringify({ name: '思源设备', platform: 'browser-desktop' });
  await createSiyuanTransport(send)('https://share.example.test/api/auth/device/start', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });
  const proxy = JSON.parse(send.mock.calls[0]![1]!.body as string);
  expect(proxy.payloadEncoding).toBe('base64');
  expect(Buffer.from(proxy.payload, 'base64').toString('utf8')).toBe(body);
});

it('内核自身接口直连，避免转发丢掉会话 Cookie 被判定 401', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data: 'ok' }));
  const transport = createSiyuanTransport(send, 'http://127.0.0.1:6806');
  const response = await transport('http://127.0.0.1:6806/api/filetree/getPathByID', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"x"}',
  });
  expect(send).toHaveBeenCalledOnce();
  // 直连时第一个参数是 Request，而不是内核转发路径。
  expect(send.mock.calls[0]![0]).toBeInstanceOf(Request);
  expect((await response.json()).code).toBe(0);
});

it('拒绝内核返回的跳转，不向跳转位置发出请求', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0, data: { status: 307, body: '' } }));
  const transport = createSiyuanTransport(send);
  await expect(transport('https://share.example.test/api/device/me')).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
});
