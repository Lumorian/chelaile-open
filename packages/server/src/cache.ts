/** 极简 TTL 缓存 + 请求合并（同一 key 复用符合时效要求的请求）。 */

interface Entry<T> {
  value: T;
  startedAt: number;
  expires: number;
}

export class TtlCache {
  private store = new Map<string, Entry<unknown>>();
  private inflight = new Map<string, { startedAt: number; task: Promise<unknown> }>();
  private readonly maxEntries: number;

  constructor(maxEntries = 500) {
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.store.size;
  }

  get<T>(key: string, minStartedAt = -Infinity): T | undefined {
    const hit = this.store.get(key);
    if (!hit) return undefined;
    if (hit.expires <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    if (hit.startedAt < minStartedAt) return undefined;
    // 命中即刷新 LRU 顺序
    this.store.delete(key);
    this.store.set(key, hit);
    return hit.value as T;
  }

  set<T>(key: string, value: T, ttlMs: number, startedAt = Date.now()): void {
    if (this.store.has(key)) this.store.delete(key);
    else if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { value, startedAt, expires: startedAt + ttlMs });
  }

  /** 轮询可指定最早请求时间，避免复用上一轮的结果或在途请求。 */
  async wrap<T>(key: string, ttlMs: number, loader: () => Promise<T>, minStartedAt = -Infinity): Promise<T> {
    const cached = this.get<T>(key, minStartedAt);
    if (cached !== undefined) return cached;
    const running = this.inflight.get(key);
    if (running && running.startedAt >= minStartedAt) return running.task as Promise<T>;

    // 从发起时计时，避免上游耗时让 15 秒后的前台查询仍命中旧数据。
    const startedAt = Date.now();
    const task = loader();
    this.inflight.set(key, { startedAt, task });
    try {
      const value = await task;
      // 较早发起的请求晚返回时，不能覆盖新一轮数据或移除新请求。
      if (this.inflight.get(key)?.task === task) this.set(key, value, ttlMs, startedAt);
      return value;
    } finally {
      if (this.inflight.get(key)?.task === task) this.inflight.delete(key);
    }
  }

  clear(): void {
    this.store.clear();
    this.inflight.clear();
  }
}
