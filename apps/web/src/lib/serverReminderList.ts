import type { CreateReminderInput, WebReminder } from "../store.tsx";

export function ruleKey(r: CreateReminderInput) {
  return JSON.stringify([r.cityId, r.lineId, r.direction ?? 0, r.stationOrder, r.kind, r.advance]);
}

/** 面板、定时器和返回前台都能发起刷新。写入成功后，旧快照也必须失效。 */
export function createServerReminderList(
  publish: (edit: (previous: WebReminder[]) => WebReminder[]) => void
) {
  let revision = 0;
  const writes = new Map<string, symbol>();
  return {
    async refresh(load: () => Promise<WebReminder[]>) {
      const request = ++revision;
      const list = await load();
      if (request === revision) publish(() => list);
    },
    // 重设沿用原 ID，但创建时还不知道 ID。按服务端去重规则区分并发写入。
    async write<T>(
      rule: CreateReminderInput | WebReminder,
      request: (current: () => boolean) => Promise<T>,
      apply: (result: T) => void,
      reconcile: () => Promise<void>
    ) {
      const key = "status" in rule && rule.status !== "active" ? "history:" + rule.id : ruleKey(rule);
      const token = Symbol();
      writes.set(key, token);
      const current = () => writes.get(key) === token;
      try {
        const result = await request(current);
        if (current()) {
          apply(result);
          return result;
        }
      } catch (err) {
        // 已被取消的请求即使迟到报错，也不能再走本地提醒降级。
        if (current()) throw err;
      } finally {
        if (current()) writes.delete(key);
      }
      // 到达服务端的顺序也可能反转，以重新读取的状态为准。
      await reconcile();
    },
    upsert(record: WebReminder) {
      revision++;
      publish((prev) => [record, ...prev.filter((r) => r.id !== record.id)]);
    },
    remove(id: string) {
      revision++;
      publish((prev) => prev.filter((r) => r.id !== id));
    },
    clear() {
      writes.clear();
      revision++;
      publish(() => []);
    }
  };
}
