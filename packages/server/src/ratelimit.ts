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
  private nextCleanupAt = Number.NEGATIVE_INFINITY;
  private nextSlotAt = Number.POSITIVE_INFINITY;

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
      // 满载时限制全表清理频率：最多每秒一次，避免大量伪造 IP 的请求触发
      // O(请求数 × maxKeys) 的 CPU 放大；若最早记录会在 1 秒内过期，则提前清理。
      if (now >= this.nextCleanupAt) {
        this.nextSlotAt = this.cleanup(now);
        this.nextCleanupAt = Math.min(now + 1_000, this.nextSlotAt);
      }
      // 临界状态：清理过期记录后仍然满载时拒绝新 key，不能淘汰仍在活跃窗口内的
      // 计数器（否则大量伪造 IP 可以挤掉受害者，绕过限流）。
      if (this.hits.size >= this.maxKeys) {
        // 按实际最早释放时间计算 Retry-After（例如 register 桶应接近 1 小时，
        // 而不是固定返回 60 秒导致客户端过早重试再次收到 429）。
        const waitMs = Number.isFinite(this.nextSlotAt)
          ? Math.max(1, this.nextSlotAt - now)
          : rule.windowMs;
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
          remaining: 0
        };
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
    if (!previous && this.hits.size >= this.maxKeys) {
      // 新 key 首次填满表（或清理腾出名额后再次填满）时，下一次新 key 需要
      // 先刷新最早释放时间；稳态满载时不会每次请求都扫描全表。
      this.nextCleanupAt = now;
    }
    return { allowed: true, retryAfterSeconds: 0, remaining: rule.limit - timestamps.length };
  }

  reset(): void {
    this.hits.clear();
    this.nextCleanupAt = Number.NEGATIVE_INFINITY;
    this.nextSlotAt = Number.POSITIVE_INFINITY;
  }

  /** 清理过期桶并返回仍在活跃窗口内的桶中最早可释放的名额时间。 */
  private cleanup(now: number): number {
    let earliest = Number.POSITIVE_INFINITY;
    for (const [key, timestamps] of this.hits) {
      const bucket = key.slice(0, key.indexOf(":")) as RateLimitBucket;
      const rule = this.rules[bucket];
      const last = timestamps[timestamps.length - 1];
      if (!rule || last === undefined || last <= now - rule.windowMs) {
        this.hits.delete(key);
      } else {
        const expiry = last + rule.windowMs;
        if (expiry < earliest) earliest = expiry;
      }
    }
    return earliest;
  }
}
