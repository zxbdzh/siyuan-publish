/**
 * 普通分享的对外地址。独立分享域名优先；未配置时沿用站点地址，
 * 站点地址也未配置（本地测试）时保留相对路径。
 */
export function shareLink(base: string | undefined, shortId: string): string {
  return base ? new URL(`/p/${shortId}`, base).href : `/p/${shortId}`;
}

/** 插件校验分享链接时需要的可信来源；未配置时返回 undefined，由插件回退到站点来源。 */
export function shareOriginOf(base: string | undefined): string | undefined {
  return base ? new URL(base).origin : undefined;
}
