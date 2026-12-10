// 桌面发布包走原生流式上传；其他请求沿用内核转发，无需发布站开放跨域授权。
import { PluginMessageError, pluginError } from './message-error.js';
import { desktopUpload } from './desktop-upload.js';
export function createSiyuanTransport(localFetch: typeof fetch = fetch,
  currentOrigin: string | undefined = typeof location === 'undefined' ? undefined : location.origin,
  frontend?: string): typeof fetch {
  return async (input, init) => {
    const timedOut = (error: unknown) => error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    let request: Request;
    try { request = new Request(input, init); }
    catch { throw pluginError('errorSiyuanProxyRequestInvalid', '无法构造发布站请求，请重新打开发布插件后重试。'); }
    // 内核自身接口必须直连：forwardProxy 不转发会话 Cookie，转发到 /api 会被判 401。
    if (currentOrigin && new URL(request.url).origin === currentOrigin) return localFetch(request);
    const direct = desktopUpload(request, frontend);
    if (direct) return direct;
    const contentType = request.headers.get('content-type') ?? 'application/json';
    const multipart = contentType.startsWith('multipart/form-data;');
    const forwarded: Record<string, string> = {};
    for (const name of ['authorization', 'idempotency-key']) {
      const value = request.headers.get(name);
      if (value) forwarded[name] = value;
    }
    const proxy = { url: request.url, method: request.method, redirect: false,
      timeout: multipart ? 115_000 : 25_000, headers: [forwarded], contentType,
      payload: '', payloadEncoding: 'base64' };
    // 3.8.12 的 JSON 契约上限为 32 MiB；先按实际字节预算检查，避免大包编码后才被内核拒绝。
    const overhead = new TextEncoder().encode(JSON.stringify(proxy)).byteLength;
    let payload = '';
    if (request.body) {
      const reader = request.body.getReader();
      try {
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (overhead + 4 * Math.ceil(size / 3) > 32 * 1024 * 1024) {
            throw pluginError('errorSiyuanProxyUploadTooLarge', '当前客户端的思源转发接口无法承载此发布包，请使用思源桌面客户端上传。');
          }
          chunks.push(value);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        const chunkSize = 3 * 8192;
        for (offset = 0; offset < bytes.length; offset += chunkSize) {
          payload += btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
        }
      } catch (error) {
        // 超限后停止读取并释放锁。主动取消 FormData 字节流可能与宿主已排队的编码操作冲突。
        if (error instanceof PluginMessageError) throw error;
        throw pluginError(timedOut(error) ? 'errorSiyuanProxyLocalTimeout' : 'errorSiyuanProxyEncodeFailed',
          '发布请求编码失败，尚未提交到思源转发接口，请重试。');
      } finally { reader.releaseLock(); }
    }
    let response: Response;
    try {
      response = await localFetch('/api/network/forwardProxy', {
        method: 'POST', credentials: 'same-origin', redirect: 'error', signal: request.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...proxy, payload }),
      });
    } catch (error) {
      throw pluginError(timedOut(error) ? 'errorSiyuanProxyLocalTimeout' : 'errorSiyuanProxyUnavailable',
        '请求思源转发接口失败，请检查思源内核是否仍在运行。');
    }
    if (!response.ok) throw pluginError('errorSiyuanProxyFailed', '思源转发接口请求失败（HTTP {status}）。', { status: response.status });
    const envelope = await response.json().catch(() => null) as {
      code?: number; msg?: unknown; data?: { status?: number; body?: string };
    } | null;
    const { code, data } = envelope ?? {};
    if (typeof code === 'number' && code !== 0) {
      // 内核消息可能含 URL、凭据和正文；只归类成固定文案，绝不展示原文。
      const message = typeof envelope?.msg === 'string' ? envelope.msg.slice(0, 4096) : '';
      // 内核只回 "forward request failed: <原文>"，原文常带完整 URL；先去掉 URL 再判断，避免把域名里的 tls/dns/socks 当成原因。
      const reason = message.replace(/https?:\/\/\S+/gi, ' ');
      // code 1-7 是 URL 与请求体校验失败，和网络无关；只有 code 8 才是转发请求本身失败。
      const key = /request body is too large/i.test(message) ? 'errorSiyuanProxyUploadTooLarge'
        : code !== 8 ? 'errorSiyuanProxyRejected'
        : /timeout|timed out|deadline exceeded/i.test(reason) ? 'errorSiyuanProxyTimeout'
        : /no such host|dns|name resolution|ENOTFOUND|EAI_AGAIN/i.test(reason) ? 'errorSiyuanProxyDns'
        // proxyconnect 说明出口卡在系统代理上，比证书或连接中断更具体，先判断。
        : /proxyconnect|proxy authentication|socks5|socks proxy/i.test(reason) ? 'errorSiyuanProxyProxy'
        : /x509|certificate|tls|ssl/i.test(reason) ? 'errorSiyuanProxyTls'
        : /connection refused|connection reset|EOF|connectex|unreachable|no route to host|reset by peer|broken pipe|forcibly closed/i.test(reason) ? 'errorSiyuanProxyConnection'
        : 'errorSiyuanProxyRejected';
      throw pluginError(key, '思源未能转发请求（内核错误码 {code}）。', { code });
    }
    if (code !== 0 || typeof data?.status !== 'number' || data.status < 200 || data.status > 599 ||
        (data.status >= 300 && data.status < 400) || typeof data.body !== 'string') {
      throw pluginError('errorSiyuanProxyResponseMissing', '思源未返回有效的发布站响应（HTTP {status}）。',
        { status: typeof data?.status === 'number' && Number.isInteger(data.status) ? data.status : 0 });
    }
    return new Response(data.status === 204 || data.status === 205 ? null : data.body, { status: data.status });
  };
}
