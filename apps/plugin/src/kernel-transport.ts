import { pluginError } from './message-error.js';
import { parseUrl, type PublishResponse, type PublishTransport } from './publish-transport.js';

type KernelFetch = (path: string, options?: RequestInit) => Promise<Omit<PublishResponse, 'headers'> & {
  headers: Record<string, string>;
}>;

declare const Buffer: { from(bytes: ArrayBuffer): { toString(encoding: 'base64'): string } };
const maxProxyBody = 32 * 1024 * 1024;

/** 内核版 fetch 只处理本机接口；发布站请求须通过禁止跳转的官方转发接口。 */
export function createKernelTransport(localFetch: KernelFetch, origin: string): PublishTransport {
  return async (url, options) => {
    if (/^\/(?![/\\])/.test(url)) {
      const response = await localFetch(url, options);
      const headers = Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value]));
      return { status: response.status, ok: response.ok, body: response.body,
        headers: { get: (name) => headers[name.toLowerCase()] ?? null }, json: () => response.json() };
    }

    const remote = parseUrl(url);
    // 思源 3.8.12 的 URL.origin 会漏掉自定义端口，改用完整 host 校验绑定地址。
    if (!remote || `${remote.protocol}//${remote.host}` !== origin || remote.username || remote.password) {
      throw pluginError('errorSiyuanProxyRequestInvalid', '后台请求必须发往绑定的发布站。');
    }
    const headers = Object.fromEntries(Object.entries(options?.headers ?? {}).filter(([name]) =>
      name === 'authorization' || name === 'idempotency-key'));
    const input = options?.body;
    const proxy = { url: remote.href, method: options?.method ?? 'GET', redirect: false,
      timeout: input instanceof FormData ? 115_000 : 25_000, headers: [headers], contentType: 'application/json',
      payloadEncoding: 'base64', payload: '' };
    let body: Blob | undefined;
    if (input instanceof FormData) {
      // 内核没有 Request，无法通过 Request.body 取得 multipart 字节；清单和附件仍沿用统一的表单。
      const boundary = `siyuan-publish-${Array.from(crypto.getRandomValues(new Uint8Array(24)),
        (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
      proxy.contentType = `multipart/form-data; boundary=${boundary}`;
      const parts: BlobPart[] = [];
      input.forEach((value, name) => {
        if (/[^a-z]/.test(name) || (typeof value !== 'string' && /["\r\n]/.test(value.name))) {
          throw pluginError('errorSiyuanProxyRequestInvalid', '发布表单含有无效的文件名。');
        }
        const prefix = `--${boundary}\r\nContent-Disposition: form-data; name="${name}"`;
        if (typeof value === 'string') parts.push(`${prefix}\r\n\r\n`, value, '\r\n');
        else parts.push(`${prefix}; filename="${value.name}"\r\nContent-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`, value, '\r\n');
      });
      parts.push(`--${boundary}--\r\n`);
      body = new Blob(parts);
    } else if (typeof input === 'string') body = new Blob([input]);
    else if (input != null) throw pluginError('errorSiyuanProxyRequestInvalid', '后台无法转发此请求体。');

    if (body) {
      const overhead = new TextEncoder().encode(JSON.stringify(proxy)).byteLength;
      if (overhead + 4 * Math.ceil(body.size / 3) > maxProxyBody) {
        throw pluginError('errorSiyuanProxyUploadTooLarge', '当前发布包超过思源后台转发上限，请使用桌面客户端手动上传。');
      }
      proxy.payload = Buffer.from(await body.arrayBuffer()).toString('base64');
    }
    const response = await localFetch('/api/network/forwardProxy', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(proxy),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw pluginError('errorSiyuanProxyFailed', '思源转发接口请求失败（HTTP {status}）。', { status: response.status });
    }
    const envelope = await response.json() as { code?: unknown; data?: { status?: unknown; body?: unknown } } | null;
    const { status, body: result } = envelope?.data ?? {};
    if (envelope?.code !== 0 || typeof status !== 'number' || !Number.isInteger(status) ||
        status < 200 || status >= 600 || (status >= 300 && status < 400) || typeof result !== 'string') {
      // 内核错误可能带请求内容，禁止把原始消息写入后台日志。
      throw pluginError('errorSiyuanProxyResponseMissing', '思源未返回有效的发布站响应。');
    }
    return { status, ok: status < 300, headers: { get: () => null }, body: null,
      json: async () => JSON.parse(result) as unknown };
  };
}
