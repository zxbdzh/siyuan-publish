/** 后台自动更新状态：只能按当前站点和设备解释，避免把同步来的其他设备状态当成自己的。 */
export type BackgroundStatus =
  | { kind: 'ready'; failures: Record<string, string> }
  | { kind: 'unconfigured' }
  | { kind: 'other-device' }
  | { kind: 'unknown' };

type Identity = { origin: string; deviceId: string } | undefined;

/**
 * 解析分享后台状态文件。
 * 只有身份与当前会话完全一致且内核未报告缺密钥时才是 ready；
 * noSecret 无法携带身份，当作“未配置”而不是“就绪”；其余缺失/旧格式一律未知。
 */
export function readShareStatus(raw: unknown, identity: Identity): BackgroundStatus {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'unknown' };
  const data = raw as { noSecret?: unknown; origin?: unknown; deviceId?: unknown; failures?: unknown };
  if (data.noSecret === true) return { kind: 'unconfigured' };
  // 旧格式或损坏的状态文件没有完整身份，不能证明属于当前设备。
  if (typeof data.origin !== 'string' || typeof data.deviceId !== 'string' || !identity) {
    return { kind: 'unknown' };
  }
  if (data.origin !== identity.origin || data.deviceId !== identity.deviceId) return { kind: 'other-device' };
  const failures: Record<string, string> = {};
  if (data.failures && typeof data.failures === 'object' && !Array.isArray(data.failures)) {
    for (const [publicationId, code] of Object.entries(data.failures)) {
      if (typeof code === 'string') failures[publicationId] = code;
    }
  }
  return { kind: 'ready', failures };
}
