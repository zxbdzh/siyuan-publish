/** 阅读页共用 CSP：主题样式来自 /static，内联样式与脚本使用 nonce，字体同源。 */
export function contentSecurityPolicy(nonce: string): string {
  return `default-src 'none'; img-src 'self' https: http:; style-src 'self' 'nonce-${nonce}';`
    + ` script-src 'nonce-${nonce}'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}
