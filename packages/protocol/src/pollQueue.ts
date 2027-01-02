/** 每个轮询器跨轮共享并发额度。已排队或在途的查询不再入队，也不向新规则复用旧结果。 */
export class PollQueue {
  private readonly limit: number;
  private readonly pending = new Set<string>();
  private readonly waiting: Array<() => void> = [];
  private running = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  async run<T>(records: T[], keyOf: (record: T) => string, check: (group: T[]) => Promise<void>) {
    const groups = new Map<string, T[]>();
    for (const record of records) {
      const key = keyOf(record);
      if (this.pending.has(key)) continue;
      const group = groups.get(key);
      if (group) group.push(record);
      else groups.set(key, [record]);
    }
    await Promise.all(Array.from(groups, async ([key, group]) => {
      this.pending.add(key);
      if (this.running >= this.limit) {
        await new Promise<void>((resolve) => this.waiting.push(resolve));
      } else {
        this.running++;
      }
      try {
        await check(group);
      } finally {
        this.pending.delete(key);
        const next = this.waiting.shift();
        if (next) next();
        else this.running--;
      }
    }));
  }
}
