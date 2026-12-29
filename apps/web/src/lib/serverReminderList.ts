import type { WebReminder } from "../store.tsx";

/** 面板、定时器和返回前台都能发起刷新。写入成功后，旧快照也必须失效。 */
export function createServerReminderList(
  publish: (edit: (previous: WebReminder[]) => WebReminder[]) => void
) {
  let revision = 0;
  return {
    async refresh(load: () => Promise<WebReminder[]>) {
      const request = ++revision;
      const list = await load();
      if (request === revision) publish(() => list);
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
      revision++;
      publish(() => []);
    }
  };
}
