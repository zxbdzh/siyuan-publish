/**
 * 单实例内存滑动窗口限流。
 * 只用于匿名写入口的防刷；重启后计数清空是可接受的降级，不引入外部存储。
 */
export type RateLimit = { allow(key: string, now?: number): boolean };

/** 超过这个键数时顺手清理过期窗口，避免匿名入口无限占用内存。 */
const MAX_KEYS = 10_000;

export function createRateLimit(limit: number, windowMs: number): RateLimit {
  const hits = new Map<string, number[]>();
  return {
    allow(key, now = Date.now()) {
      const recent = (hits.get(key) ?? []).filter((time) => now - time < windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return false;
      }
      recent.push(now);
      hits.set(key, recent);
      if (hits.size > MAX_KEYS) {
        for (const [entry, times] of hits) {
          if (!times.some((time) => now - time < windowMs)) hits.delete(entry);
        }
      }
      return true;
    },
  };
}
