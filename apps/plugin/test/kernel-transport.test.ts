import { expect, it, vi } from 'vitest';
import { createKernelTransport } from '../src/kernel-transport.js';

const origin = 'https://publish.example.test';
const response = (data: unknown, headers: Record<string, string> = {}) => ({
  status: 200, ok: true, body: null, headers, json: async () => data,
});

it('直连思源文件接口并按不区分大小写的方式读取响应头', async () => {
  const local = vi.fn().mockResolvedValue(response(null, { 'Content-Type': 'image/png' }));
  const transport = createKernelTransport(local, origin);
  const result = await transport('/assets/cover.png?download=true');
  expect(local).toHaveBeenCalledExactlyOnceWith('/assets/cover.png?download=true', undefined);
  expect(result.headers.get('content-type')).toBe('image/png');
});

it('只向绑定站点转发清单与二进制附件，不转发思源会话', async () => {
  const local = vi.fn().mockResolvedValue(response({ code: 0, data: { status: 202, body: '{"code":0}' } }));
  const transport = createKernelTransport(local, origin);
  const form = new FormData();
  form.set('manifest', '{"title":"测试"}');
  const attachment = new Uint8Array([0, 127, 128, 255]);
  form.append('file', new Blob([attachment], { type: 'image/png' }), 'assets/封面.png');
  const result = await transport(`${origin}/api/publish/jobs`, { method: 'POST', body: form,
    headers: { authorization: 'Bearer synthetic', 'idempotency-key': 'fixture', cookie: 'never-forward' } });
  expect(result.status).toBe(202);
  expect(await result.json()).toEqual({ code: 0 });
  const [path, options] = local.mock.calls[0]!;
  expect(path).toBe('/api/network/forwardProxy');
  const proxy = JSON.parse(options.body);
  expect(proxy).toMatchObject({ url: `${origin}/api/publish/jobs`, redirect: false, payloadEncoding: 'base64',
    headers: [{ authorization: 'Bearer synthetic', 'idempotency-key': 'fixture' }] });
  const multipart = Buffer.from(proxy.payload, 'base64');
  expect(multipart.toString()).toContain('name="manifest"\r\n\r\n{"title":"测试"}');
  expect(multipart.toString()).toContain('filename="assets/封面.png"');
  expect(multipart.includes(Buffer.from(attachment))).toBe(true);
  await expect(transport('https://elsewhere.example.test/api/publish/jobs')).rejects.toThrow('绑定的发布站');
  expect(local).toHaveBeenCalledOnce();
});

it('绑定地址包含自定义端口时，拒绝同域名的其他端口', async () => {
  const local = vi.fn().mockResolvedValue(response({ code: 0, data: { status: 200, body: '{}' } }));
  const transport = createKernelTransport(local, 'http://127.0.0.1:18968');
  await expect(transport('http://127.0.0.1:18969/probe')).rejects.toThrow('绑定的发布站');
  expect(local).not.toHaveBeenCalled();
  await expect(transport('http://127.0.0.1:18968/probe')).resolves.toMatchObject({ status: 200 });
});

it('拒绝跳转与超限内容，禁止把原始转发错误写进日志', async () => {
  const local = vi.fn().mockResolvedValue(response({ code: 0, data: { status: 307, body: 'synthetic-secret' } }));
  const transport = createKernelTransport(local, origin);
  await expect(transport(`${origin}/api/device/me`)).rejects.toThrow('思源未返回有效的发布站响应');
  expect(local).toHaveBeenCalledOnce();
  local.mockClear();
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(24 * 1024 * 1024)]), 'assets/synthetic.png');
  await expect(transport(`${origin}/api/publish/jobs`, { method: 'POST', body: form })).rejects.toMatchObject({
    key: 'errorSiyuanProxyUploadTooLarge',
  });
  expect(local).not.toHaveBeenCalled();
});
