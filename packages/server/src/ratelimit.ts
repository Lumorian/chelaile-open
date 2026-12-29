/** 进程内滑动窗口限流（按 IP + 路由分组）。 */

export type RateLimitBucket = "register" | "pushTest" | "refresh" | "read" | "write";

export interface RateLimitRule {
  limit: number;
  windowMs: number;
}

export type RateLimitRules = Record<RateLimitBucket, RateLimitRule>;

export const DEFAULT_RATE_LIMITS: RateLimitRules = {
  // 同一 IP 每小时最多注册 30 个客户端（正常用户只需 1 次；防止脚本刷 clientId）。
  register: { limit: 30, windowMs: 60 * 60_000 },
  pushTest: { limit: 10, windowMs: 60_000 },
  refresh: { limit: 20, windowMs: 60_000 },
  read: { limit: 240, windowMs: 60_000 },
  write: { limit: 30, windowMs: 60_000 }
};

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly rules: RateLimitRules;
  private readonly now: () => number;
  private readonly maxKeys: number;

  constructor(
    rules: RateLimitRules = DEFAULT_RATE_LIMITS,
    now: () => number = Date.now,
    maxKeys = 10_000
  ) {
    this.rules = rules;
    this.now = now;
    this.maxKeys = Number.isFinite(maxKeys) && maxKeys >= 1 ? Math.floor(maxKeys) : 10_000;
  }

  check(bucket: RateLimitBucket, key: string): RateLimitResult {
    const rule = this.rules[bucket];
    const now = this.now();
    const cutoff = now - rule.windowMs;
    const mapKey = `${bucket}:${key}`;
    const previous = this.hits.get(mapKey);
    // 命中即移到 Map 尾部，保证清理顺序是最近最少使用。
    if (previous) this.hits.delete(mapKey);
    if (!previous && this.hits.size >= this.maxKeys) {
      this.cleanup(now);
      // 临界状态：清理过期记录后仍然满载时拒绝新 key，不能淘汰仍在活跃窗口内的
      // 计数器（否则大量伪造 IP 可以挤掉受害者，绕过限流）。
      if (this.hits.size >= this.maxKeys) {
        return { allowed: false, retryAfterSeconds: 60, remaining: 0 };
      }
    }
    const timestamps = (previous ?? []).filter((t) => t > cutoff);
    if (timestamps.length >= rule.limit) {
      this.hits.set(mapKey, timestamps);
      const oldest = timestamps[0] ?? now;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + rule.windowMs - now) / 1000)),
        remaining: 0
      };
    }
    timestamps.push(now);
    this.hits.set(mapKey, timestamps);
    return { allowed: true, retryAfterSeconds: 0, remaining: rule.limit - timestamps.length };
  }

  reset(): void {
    this.hits.clear();
  }

  private cleanup(now: number): void {
    for (const [key, timestamps] of this.hits) {
      const bucket = key.slice(0, key.indexOf(":")) as RateLimitBucket;
      const rule = this.rules[bucket];
      const last = timestamps[timestamps.length - 1];
      if (!rule || last === undefined || last <= now - rule.windowMs) this.hits.delete(key);
    }
  }
}
