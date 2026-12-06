// 使用思源内核的公开转发接口，让手机和桌面共用一条链路，无需发布站开放跨域授权。
import { pluginError } from './message-error.js';
export function createSiyuanTransport(localFetch: typeof fetch = fetch,
  currentOrigin: string | undefined = typeof location === 'undefined' ? undefined : location.origin): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    // 内核自身接口必须直连：forwardProxy 不转发会话 Cookie，转发到 /api 会被判 401。
    if (currentOrigin && new URL(request.url).origin === currentOrigin) return localFetch(request);
    const contentType = request.headers.get('content-type') ?? 'application/json';
    const multipart = init?.body instanceof FormData;
    let payload = '';
    if (request.body) {
      // 内核的 text 模式不会转发请求体；统一按字节编码，并分段避免大附件撑满参数栈。
      const bytes = new Uint8Array(await request.arrayBuffer());
      const chunkSize = 3 * 8192;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        payload += btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
      }
    }
    const forwarded: Record<string, string> = {};
    for (const name of ['authorization', 'idempotency-key']) {
      const value = request.headers.get(name);
      if (value) forwarded[name] = value;
    }
    const response = await localFetch('/api/network/forwardProxy', {
      method: 'POST', credentials: 'same-origin', redirect: 'error', signal: request.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: request.url, method: request.method, redirect: false,
        timeout: multipart ? 115_000 : 25_000, headers: [forwarded], contentType,
        payload, payloadEncoding: 'base64' }),
    });
    if (!response.ok) throw pluginError('errorSiyuanProxyFailed', '思源转发失败');
    const { code, data } = await response.json() as { code?: number; data?: { status?: number; body?: string } };
    if (code !== 0 || typeof data?.status !== 'number' || data.status < 200 || data.status > 599 ||
        (data.status >= 300 && data.status < 400) || typeof data.body !== 'string') {
      throw pluginError('errorSiyuanProxyResponseMissing', '思源未返回发布站响应');
    }
    return new Response(data.status === 204 || data.status === 205 ? null : data.body, { status: data.status });
  };
}
