import type { ClientRequest, IncomingMessage, request as HttpRequest } from 'node:http';
import { PluginMessageError, pluginError } from './message-error.js';

// 只在桌面宿主已有的 Node 桥上直传发布包，不改变宿主安全配置或浏览器跨域策略。
export function desktopUpload(request: Request, frontend?: string): Promise<Response> | undefined {
  const url = new URL(request.url);
  if ((frontend !== 'desktop' && frontend !== 'desktop-window') || request.method !== 'POST' ||
      url.pathname !== '/api/publish/jobs' || !request.headers.get('content-type')?.startsWith('multipart/form-data;')) return;
  let send: typeof HttpRequest;
  try {
    const load = (window as unknown as { require?: (name: string) => unknown }).require;
    if (!load) return;
    const module = load(url.protocol === 'https:' ? 'https' : 'http') as { request?: typeof HttpRequest } | undefined;
    if (typeof module?.request !== 'function') return;
    send = module.request;
  } catch { return; }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    return Promise.reject(pluginError('errorDesktopUploadInvalid', '桌面上传仅允许 HTTPS 发布站（本机测试除外）。'));
  }
  const headers: Record<string, string> = {};
  for (const name of ['authorization', 'idempotency-key', 'content-type']) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  return new Promise<Response>((resolve, reject) => {
    const reader = request.body?.getReader();
    let outgoing: ClientRequest | undefined;
    let incoming: IncomingMessage | undefined;
    let settled = false;
    let responding = false;
    let wakeWriter: (() => void) | undefined;
    const stopUpload = () => {
      void reader?.cancel().catch(() => undefined);
      wakeWriter?.();
    };
    const finish = (result: Response | PluginMessageError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal.removeEventListener('abort', abort);
      stopUpload();
      if (!incoming?.readableEnded) incoming?.destroy();
      if (!incoming?.readableEnded || !outgoing?.writableFinished) outgoing?.destroy();
      if (result instanceof PluginMessageError) reject(result);
      else resolve(result);
    };
    const failNetwork = (error: unknown) => {
      // 原始网络异常可能带站点、令牌或路径，只根据错误码生成固定文案。
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      const key = /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code) ? 'errorDesktopUploadTls'
        : /ENOTFOUND|EAI_AGAIN/.test(code) ? 'errorDesktopUploadDns' : 'errorDesktopUploadConnection';
      finish(pluginError(key, '桌面上传连接失败，请检查网络、代理或证书配置。'));
    };
    const abort = () => finish(pluginError('errorSiteTimeout', '等待发布站响应超时或请求被取消，请稍后重试。'));
    const timer = setTimeout(abort, 115_000);
    request.signal.addEventListener('abort', abort, { once: true });
    if (request.signal.aborted) { abort(); return; }
    try {
      // Node 不跟随跳转；证书与主机名校验保持开启，不继承思源会话 Cookie。
      outgoing = send(url.href, { method: 'POST', headers, ...(url.protocol === 'https:' ? { rejectUnauthorized: true } : {}) }, (response) => {
        incoming = response;
        if (settled) { response.destroy(); return; }
        responding = true;
        // 提前 413 等响应必须先读完，再销毁上传，避免变成断网并重传整包。
        stopUpload();
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          finish(pluginError('errorDesktopUploadRedirect', '发布站要求跳转，已停止上传，请检查站点根地址。')); return;
        }
        if (status < 200 || status > 599) { failNetwork(undefined); return; }
        const chunks: Uint8Array[] = [];
        let size = 0;
        response.on('data', (chunk: Uint8Array) => {
          size += chunk.byteLength;
          if (size > 1024 * 1024) {
            finish(pluginError('errorDesktopUploadResponseTooLarge', '发布站上传响应超过 1 MiB，已停止读取。')); return;
          }
          chunks.push(chunk);
        });
        const interrupted = (error?: unknown) => {
          // 反代可能发出 413 后就关连接，已经收到的拒绝状态仍然有效。
          if (status >= 400) finish(new Response(null, { status }));
          else failNetwork(error);
        };
        response.once('error', interrupted);
        response.once('close', () => { if (!response.complete) interrupted(); });
        response.once('end', () => {
          if (settled) return;
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
          finish(new Response(status === 204 || status === 205 ? null : bytes, { status }));
        });
      });
      outgoing.once('error', (error) => { if (!responding) failNetwork(error); });
      outgoing.once('close', () => { if (!responding) failNetwork(undefined); });
      const destination = outgoing;
      void (async () => {
        try {
          while (!settled && !responding && reader) {
            const { done, value } = await reader.read();
            if (settled || responding) return;
            if (done) break;
            // Blob 实现可能一次吐出整个附件；每次最多写 64 KiB，避免背压前已排队几十 MiB。
            for (let offset = 0; offset < value.byteLength && !settled && !responding; offset += 64 * 1024) {
              if (!destination.write(value.subarray(offset, offset + 64 * 1024))) {
                // 背压等待必须也能被取消、提前响应和断线唤醒，不能永远卡在 drain。
                await new Promise<void>((ready) => {
                  const wake = () => { destination.off('drain', wake); wakeWriter = undefined; ready(); };
                  wakeWriter = wake;
                  destination.once('drain', wake);
                });
              }
            }
          }
          if (!settled && !responding) destination.end();
        } catch (error) { if (!settled && !responding) failNetwork(error); }
        finally { reader?.releaseLock(); }
      })();
    } catch (error) { failNetwork(error); }
  });
}
