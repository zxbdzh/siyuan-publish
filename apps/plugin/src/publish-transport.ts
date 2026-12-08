// 内核有 Blob、表单及流，但没有浏览器的 Request/Response/Headers 构造器。
export type PublishResponse = Pick<Response, 'status' | 'ok' | 'body'> & {
  headers: Pick<Headers, 'get'>;
  json(): Promise<unknown>;
};
export type PublishTransport = (url: string, options?: RequestInit) => Promise<PublishResponse>;

export function parseUrl(value: string, base?: string): URL | undefined {
  try { return base === undefined ? new URL(value) : new URL(value, base); } catch { return undefined; }
}
