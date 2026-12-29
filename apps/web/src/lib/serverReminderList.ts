import type { CreateReminderInput, WebReminder } from "../store.tsx";

export function ruleKey(r: CreateReminderInput) {
  return JSON.stringify([r.cityId, r.lineId, r.direction ?? 0, r.stationOrder, r.kind, r.advance]);
}

export function reminderWriteKey(rule: CreateReminderInput | WebReminder) {
  return "status" in rule && rule.status !== "active" ? "history:" + rule.id : ruleKey(rule);
}

type Load = () => Promise<WebReminder[]>;
type Save = (post: (expectedId?: string) => Promise<WebReminder>) => Promise<WebReminder | undefined>;

interface RuleWrites {
  tail: Promise<void>;
  pushId?: string;
  unconfirmed?: boolean;
}

/** 面板、设置页与定时刷新共享已确认的列表。写操作不能依赖发起点击时的 React 快照。 */
export function createServerReminderList(publish: (list: WebReminder[]) => void) {
  let revision = 0;
  let generation = 0;
  let records: WebReminder[] | undefined;
  let loading: Promise<void> | undefined;
  const writes = new Map<string, RuleWrites>();

  function commit(next: WebReminder[] | undefined) {
    revision++;
    records = next;
    publish(next ?? []);
  }

  function refresh(load: Load) {
    if (!records && loading) return loading;
    const request = ++revision;
    const pending = load().then((list) => {
      if (request === revision) commit(list);
    }).finally(() => {
      if (loading === pending) loading = undefined;
    });
    loading = pending;
    return pending;
  }

  // 同规则的取消必须等创建响应给出 ID。删除历史记录和其他规则互不阻塞。
  async function write<T>(
    rule: CreateReminderInput | WebReminder,
    run: (state: RuleWrites, current: () => boolean) => Promise<T>
  ) {
    const key = reminderWriteKey(rule);
    const previous = writes.get(key);
    const state = previous ?? { tail: Promise.resolve() };
    writes.set(key, state);
    const start = generation;
    const current = () => start === generation;
    const execute = async () => run(state, current);
    // 首次操作直接执行，保留申请通知权限所需的用户手势。
    const result = previous ? previous.tail.then(execute) : execute();
    const tail = result.then(() => {}, () => {});
    state.tail = tail;
    try {
      const value = await result;
      if (current() && state.tail === tail) return value;
    } finally {
      if (state.tail === tail) writes.delete(key);
    }
  }

  function upsert(record: WebReminder) {
    commit([record, ...(records ?? []).filter((r) => r.id !== record.id)]);
  }

  function remove(id: string) {
    commit((records ?? []).filter((r) => r.id !== id));
  }

  return {
    refresh,
    upsert,
    remove,
    create<T>(rule: CreateReminderInput, load: Load, run: (save: Save) => Promise<T>) {
      return write(rule, async (state, current) => {
        if (!current()) return;
        return run(async (post) => {
          if (!current()) return;
          if (!records) await refresh(load);
          if (!current()) return;
          if (!records) throw new Error("提醒列表尚未同步，请重试");
          const existing = records.find((r) => r.status === "active" && ruleKey(r) === ruleKey(rule));
          state.unconfirmed = true;
          const record = await post(existing?.id);
          state.unconfirmed = false;
          state.pushId = record.id;
          if (current()) upsert(record);
          return record;
        });
      });
    },
    cancel(record: WebReminder, removePush: (id: string) => Promise<unknown>, removeLocal: () => Promise<void>) {
      return write(record, async (state, current) => {
        // 点击时看到的本地记录可能已被排在前面的升级替换。只删除这次写入返回的 ID。
        const id = record.mode === "push" ? record.id : state.pushId;
        if (!id && state.unconfirmed) throw new Error("未能确认后台提醒状态，请刷新后重试取消");
        if (id) {
          await removePush(id);
          if (current()) remove(id);
          state.pushId = undefined;
        }
        if (record.mode === "local") await removeLocal();
        return true;
      });
    },
    clear() {
      generation++;
      loading = undefined;
      commit(undefined);
    }
  };
}
