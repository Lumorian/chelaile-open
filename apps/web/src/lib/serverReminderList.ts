import { api, ApiClientError, getClientAuth } from "../api.ts";
import type { CreateReminderInput, WebReminder } from "../store.tsx";
import type { createLocalReminderStore } from "./localReminderStore.ts";

export function ruleKey(r: CreateReminderInput) {
  return JSON.stringify([r.cityId, r.lineId, r.direction ?? 0, r.stationOrder, r.kind, r.advance]);
}

export function reminderWriteKey(rule: CreateReminderInput | WebReminder) {
  return "status" in rule && rule.status !== "active" ? "history:" + rule.id : ruleKey(rule);
}

type LoadResult = WebReminder[] | { reminders: WebReminder[]; ruleVersions?: Record<string, number> };
type Load = () => Promise<LoadResult>;
type Save = (
  post: (expectedId?: string, upgradeId?: string, expectedRuleVersion?: number) => Promise<WebReminder>
) => Promise<WebReminder | undefined>;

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
  upgrades: Pick<typeof api, "prepareUpgrade" | "cancelUpgrade" | "claimUpgrade"> = api
) {
  let revision = 0;
  let generation = 0;
  let records: WebReminder[] | undefined;
  let loading: Promise<void> | undefined;
  // 规则（含已删除墓碑）的服务端版本。写操作携带它，拒绝读取后发生的取消/重设被迟到请求覆盖。
  let ruleVersions: Record<string, number> = {};
  const writes = new Map<string, RuleWrites>();

  function rememberVersion(rule: CreateReminderInput | WebReminder, version: number | undefined) {
    if (typeof version !== "number" || !Number.isFinite(version)) return;
    const key = ruleKey(rule);
    ruleVersions[key] = Math.max(ruleVersions[key] ?? 0, version);
  }

  function bumpRuleVersion(rule: CreateReminderInput | WebReminder) {
    const key = ruleKey(rule);
    const known = "serverRuleVersion" in rule && typeof rule.serverRuleVersion === "number"
      ? rule.serverRuleVersion
      : ruleVersions[key] ?? 0;
    ruleVersions[key] = Math.max(ruleVersions[key] ?? 0, known + 1);
  }

  function rememberList(list: WebReminder[]) {
    for (const record of list) rememberVersion(record, record.serverRuleVersion);
  }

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
    const { clientId, removedId, ruleVersion } = await upgrades.cancelUpgrade(upgradeId);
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
    return { upgradeId, removedId, ruleVersion };
  }

  function commit(next: WebReminder[] | undefined) {
    revision++;
    records = next;
    publish(next ?? []);
  }

  function refresh(load: Load) {
    if (!records && loading) return loading;
    const request = ++revision;
    const pending = load().then(async (result) => {
      if (request !== revision) return;
      const list = Array.isArray(result) ? result : result.reminders;
      const ids = new Set(list.flatMap((r) => r.upgradeId ? [r.upgradeId] : []));
      if (ids.size) await finish(ids);
      // 等待本地确认期间可能已有更新写入或刷新；过时响应连版本一起丢弃。
      if (request !== revision) return;
      if (Array.isArray(result)) {
        rememberList(list);
      } else {
        // 完整列表刷新返回服务端权威规则版本：清除已被服务端回收的旧版本。
        const next: Record<string, number> = {};
        for (const [key, value] of Object.entries(result.ruleVersions ?? {})) {
          if (typeof value === "number" && Number.isFinite(value)) next[key] = value;
        }
        ruleVersions = next;
      }
      commit(list);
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
    rememberVersion(record, record.serverRuleVersion);
    commit([record, ...(records ?? []).filter((r) => r.id !== record.id)]);
  }

  function remove(id: string, ruleVersion?: number) {
    const target = records?.find((r) => r.id === id);
    if (target) {
      if (typeof ruleVersion === "number") rememberVersion(target, ruleVersion);
      else bumpRuleVersion(target);
    }
    commit((records ?? []).filter((r) => r.id !== id));
  }

  // 同一规则的写队列可能正在准备升级（尚未写入待升级 ID）或提交中。
  async function waitForRule(rule: CreateReminderInput | WebReminder) {
    const key = reminderWriteKey(rule);
    for (;;) {
      const state = writes.get(key);
      if (!state) return;
      const tail = state.tail;
      await tail;
      if (writes.get(key)?.tail === tail) return;
    }
  }

  function sameLocal(record: WebReminder, r: WebReminder) {
    return r.id === record.id && r.ruleVersion === record.ruleVersion && r.createdAt === record.createdAt &&
      r.mode === "local" && r.status === "active";
  }

  /** 前台投递前按升级 ID 在服务端裁决由哪一端投递，避免升级结果不确定时两端各通知一次。 */
  async function confirmLocal(record: WebReminder, load: Load): Promise<boolean> {
    if (!record.pendingUpgrade) await waitForRule(record);
    let row = local.current("real").find((r) => sameLocal(record, r));
    if (!row) return false;
    const ticket = row.pendingUpgrade;
    if (!ticket) return true;
    try {
      const { server } = await upgrades.claimUpgrade(ticket.upgradeId);
      if (server) {
        // 服务端已创建记录：刷新列表移除本地副本，由服务端投递。
        try {
          await refresh(load);
        } catch {
          // 创建流程的核对也会清理本地副本。
        }
        return false;
      }
    } catch {
      // 无法确认升级结果时保留本地兜底。
      return true;
    }
    // 服务端确认未创建并已作废授权：清除待升级标记，由本地投递。
    await local.change("real", (list) => list.map((r) =>
      sameLocal(record, r) && r.pendingUpgrade?.upgradeId === ticket.upgradeId
        ? { ...r, pendingUpgrade: undefined }
        : r
    ));
    row = local.current("real").find((r) => sameLocal(record, r));
    return Boolean(row);
  }

  return {
    refresh,
    upsert,
    remove,
    waitForRule,
    confirmLocal,
    create<T>(rule: CreateReminderInput, load: Load, run: (save: Save) => Promise<T>) {
      const source = local.current("real").find((r) => r.status === "active" && ruleKey(r) === ruleKey(rule));
      // 点击时用户看到的目标。列表刷新后若该目标被删除或替换，终止本次重设而不是当作新建。
      const clicked = records?.find((r) => r.status === "active" && ruleKey(r) === ruleKey(rule));
      const clickedVersion = clicked ? ruleVersions[ruleKey(rule)] ?? 0 : undefined;
      return write(rule, async (state, current) => {
        if (!current()) return;
        return run(async (post) => {
          if (!current()) return;
          if (!records) await refresh(load);
          else while (loading) await loading;
          if (!current()) return;
          if (!records) throw new Error("提醒列表尚未同步，请重试");
          const existing = records.find((r) => r.status === "active" && ruleKey(r) === ruleKey(rule));
          if (clicked) {
            if (!existing || existing.id !== clicked.id || (ruleVersions[ruleKey(rule)] ?? 0) !== clickedVersion) {
              throw new Error("原提醒已取消或变更，请刷新后重新确认");
            }
          }
          const ticket = source && await prepare(source);
          if (!current() || (source && !ticket)) return;
          if (source && ticket) state.upgrade = { ...source, pendingUpgrade: ticket };
          let record: WebReminder;
          try {
            record = await post(
              existing?.id,
              ticket?.upgradeId,
              clicked ? (clickedVersion ?? 0) : (ruleVersions[ruleKey(rule)] ?? 0)
            );
          } catch (err) {
            // 网络错误可能发生在提交之后，保留 ID 供重试和取消。409 才证明本次操作不再有效。
            if (ticket && err instanceof ApiClientError && err.status === 409) {
              const auth = getClientAuth();
              if (auth && auth.clientId !== ticket.clientId) throw new Error("客户端身份已变更，无法确认原后台提醒状态");
              await local.change("real", (list) => list.map((r) =>
                r.pendingUpgrade?.upgradeId === ticket.upgradeId ? { ...r, pendingUpgrade: undefined } : r
              ), true);
            }
            // 升级结果不明确时立即按升级 ID 核对服务端状态，成功提交但丢响应会移除本地副本。
            if (ticket && current()) {
              try {
                await refresh(load);
              } catch {
                // 核对失败时保留待确认状态，前台投递前还会再次核对。
              }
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
          const result = await removePush(record.id);
          if (current()) {
            const version = result && typeof result === "object" && "ruleVersion" in result &&
              typeof (result as { ruleVersion?: unknown }).ruleVersion === "number"
              ? (result as { ruleVersion: number }).ruleVersion
              : undefined;
            remove(record.id, version);
          }
        } else {
          // 排队期间本地行可能已被 201 或列表确认移除。按本次升级 ID 撤销，不能误删后来的重设。
          const source = state.upgrade && sameVersion(state.upgrade, record) ? state.upgrade : record;
          const canceled = await cancelLocal(source);
          if (current() && canceled) {
            if (canceled.removedId) {
              if (typeof canceled.ruleVersion === "number") rememberVersion(source, canceled.ruleVersion);
              else bumpRuleVersion(source);
            }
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
      ruleVersions = {};
      commit(undefined);
    }
  };
}
