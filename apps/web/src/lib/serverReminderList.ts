import { api, ApiClientError, getClientAuth } from "../api.ts";
import type { CreateReminderInput, WebReminder } from "../store.tsx";
import type { createLocalReminderStore } from "./localReminderStore.ts";

export function ruleKey(r: CreateReminderInput) {
  return JSON.stringify([r.cityId, r.lineId, r.direction ?? 0, r.stationOrder, r.kind, r.advance]);
}

export function reminderWriteKey(rule: CreateReminderInput | WebReminder) {
  return "status" in rule && rule.status !== "active" ? "history:" + rule.id : ruleKey(rule);
}

type Load = () => Promise<WebReminder[]>;
type Save = (post: (expectedId?: string, upgradeId?: string) => Promise<WebReminder>) => Promise<WebReminder | undefined>;

interface RuleWrites {
  tail: Promise<void>;
  upgrade?: WebReminder;
}

function sameVersion(a: WebReminder, b: WebReminder) {
  return a.id === b.id && a.ruleVersion === b.ruleVersion && a.createdAt === b.createdAt;
}

/** 面板、设置页与定时刷新共享已确认的列表。写操作不能依赖发起点击时的 React 快照。 */
export function createServerReminderList(
  publish: (list: WebReminder[]) => void,
  local: ReturnType<typeof createLocalReminderStore>,
  upgrades: Pick<typeof api, "prepareUpgrade" | "cancelUpgrade"> = api
) {
  let revision = 0;
  let generation = 0;
  let records: WebReminder[] | undefined;
  let loading: Promise<void> | undefined;
  const writes = new Map<string, RuleWrites>();

  // 等待权限、订阅或首次列表时，发起升级的本地版本可能已经被其他页面取消或重设。
  async function prepare(source: WebReminder) {
    const ticket = source.pendingUpgrade ?? await upgrades.prepareUpgrade();
    let selected: WebReminder["pendingUpgrade"];
    await local.change("real", (list) => {
      const row = list.find((r) => sameVersion(r, source));
      if (!row || row.status !== "active" || row.expiresAt <= Date.now()) return list;
      selected = row.pendingUpgrade ?? ticket;
      if (row.pendingUpgrade) return list;
      return list.map((r) => r === row ? { ...r, pendingUpgrade: selected } : r);
    }, true);
    return selected;
  }

  // 只移除本次操作对应的本地副本。列表也可以确认曾经丢失的 201。
  async function finish(ids: Set<string>) {
    let found = false;
    const matches = (r: WebReminder) => r.pendingUpgrade && ids.has(r.pendingUpgrade.upgradeId);
    if (local.current("real").some(matches)) {
      await local.change("real", (list) => {
        const next = list.filter((r) => !matches(r));
        found = next.length !== list.length;
        return found ? next : list;
      }, true);
    }
    return found;
  }

  async function cancelLocal(record: WebReminder) {
    let ticket = record.pendingUpgrade;
    await local.change("real", (list) => {
      const row = list.find((r) => sameVersion(r, record));
      if (!row && !ticket) throw new Error("提醒已变更，请刷新后确认");
      ticket = row?.pendingUpgrade ?? ticket;
      // 普通本地提醒仍可离线取消。已提交或在途的升级必须先确认撤销。
      return ticket ? list : list.filter((r) => r !== row);
    });
    if (!ticket) return;
    const { upgradeId } = ticket;
    const { clientId, removedId } = await upgrades.cancelUpgrade(upgradeId);
    if (clientId !== ticket.clientId) throw new Error("客户端身份已变更，无法确认原后台提醒已取消");
    await local.change("real", (list) => {
      // 撤销成功的响应可能晚于另一页的 409。此时升级标记已清除，仍要取消原本地版本。
      const row = list.find((r) => sameVersion(r, record));
      if (!row) return list;
      if (row.pendingUpgrade && row.pendingUpgrade.upgradeId !== upgradeId) {
        throw new Error("提醒已重新设置，请刷新后确认");
      }
      return list.filter((r) => r !== row);
    }, true);
    return { upgradeId, removedId };
  }

  function commit(next: WebReminder[] | undefined) {
    revision++;
    records = next;
    publish(next ?? []);
  }

  function refresh(load: Load) {
    if (!records && loading) return loading;
    const request = ++revision;
    const pending = load().then(async (list) => {
      if (request !== revision) return;
      const ids = new Set(list.flatMap((r) => r.upgradeId ? [r.upgradeId] : []));
      if (ids.size) await finish(ids);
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
      const source = local.current("real").find((r) => r.status === "active" && ruleKey(r) === ruleKey(rule));
      return write(rule, async (state, current) => {
        if (!current()) return;
        return run(async (post) => {
          if (!current()) return;
          if (!records) await refresh(load);
          if (!current()) return;
          if (!records) throw new Error("提醒列表尚未同步，请重试");
          const existing = records.find((r) => r.status === "active" && ruleKey(r) === ruleKey(rule));
          const ticket = source && await prepare(source);
          if (!current() || (source && !ticket)) return;
          if (source && ticket) state.upgrade = { ...source, pendingUpgrade: ticket };
          let record: WebReminder;
          try {
            record = await post(existing?.id, ticket?.upgradeId);
          } catch (err) {
            // 网络错误可能发生在提交之后，保留 ID 供重试和取消。409 才证明本次操作不再有效。
            if (ticket && err instanceof ApiClientError && err.status === 409) {
              const auth = getClientAuth();
              if (auth && auth.clientId !== ticket.clientId) throw new Error("客户端身份已变更，无法确认原后台提醒状态");
              await local.change("real", (list) => list.map((r) =>
                r.pendingUpgrade?.upgradeId === ticket.upgradeId ? { ...r, pendingUpgrade: undefined } : r
              ), true);
            }
            throw err;
          }
          if (ticket && !await finish(new Set([ticket.upgradeId]))) {
            // 其他页面可能在服务端提交后、201 返回前取消了这次升级。
            if (current()) await refresh(load);
            return;
          }
          if (current()) upsert(record);
          return record;
        });
      });
    },
    cancel(record: WebReminder, removePush: (id: string) => Promise<unknown>) {
      return write(record, async (state, current) => {
        if (record.mode === "push") {
          await removePush(record.id);
          if (current()) remove(record.id);
        } else {
          // 排队期间本地行可能已被 201 或列表确认移除。按本次升级 ID 撤销，不能误删后来的重设。
          const source = state.upgrade && sameVersion(state.upgrade, record) ? state.upgrade : record;
          const canceled = await cancelLocal(source);
          if (current() && canceled) {
            // 即使重试时服务端已经没有记录，也要丢弃删除前发出的列表请求。
            commit(records?.filter((r) => r.id !== canceled.removedId && r.upgradeId !== canceled.upgradeId));
          }
        }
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
