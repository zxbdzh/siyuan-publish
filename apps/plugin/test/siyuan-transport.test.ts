import { expect, it, vi } from 'vitest';
import { createSiyuanTransport } from '../src/siyuan-transport.js';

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
