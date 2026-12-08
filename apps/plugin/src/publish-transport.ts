// 内核有 Blob、表单及流，但没有浏览器的 Request/Response/Headers 构造器。
export type PublishResponse = Pick<Response, 'status' | 'ok' | 'body'> & {
  headers: Pick<Headers, 'get'>;
  json(): Promise<unknown>;
};
export type PublishTransport = (url: string, options?: RequestInit) => Promise<PublishResponse>;

// 思源内核的 URL.origin 会漏掉自定义端口，统一从完整 host 取站点地址。
export const publishOrigin = (url: URL) => `${url.protocol}//${url.host}`;

export function parseUrl(value: string, base?: string): URL | undefined {
  try { return base === undefined ? new URL(value) : new URL(value, base); } catch { return undefined; }
}
