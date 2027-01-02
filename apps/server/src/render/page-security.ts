/**
 * 阅读页共用 CSP：主题与渲染资源来自 /static，脚本用 nonce。
 * 正文允许内联样式（KaTeX、Mermaid 和清理后的思源样式都依赖它）；
 * 一旦同时出现 nonce，'unsafe-inline' 会被浏览器忽略，所以 style-src 不再带 nonce。
 */
export function contentSecurityPolicy(nonce: string): string {
  return `default-src 'none'; img-src 'self' https: http:; style-src 'self' 'unsafe-inline';`
    + ` script-src 'self' 'nonce-${nonce}'; connect-src 'self'; font-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}
