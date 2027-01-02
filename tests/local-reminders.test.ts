import test from "node:test";
import assert from "node:assert/strict";
import { ApiClientError } from "../apps/web/src/api.ts";
import { createServerReminderList, ruleKey } from "../apps/web/src/lib/serverReminderList.ts";
import { createLocalReminderStore } from "../apps/web/src/lib/localReminderStore.ts";
import { createLocalPollQueue, dismissAlert, firstAlert, pollLocalReminders, splitLocalReminders, startAlertTimer } from "../apps/web/src/lib/localReminders.ts";
import type { WebReminder, ReminderAlert } from "../apps/web/src/store.tsx";

function local(lineId: string): WebReminder {
  return {
    id: "local-" + lineId, ruleVersion: crypto.randomUUID(), lineId, lineName: lineId, cityId: "241", direction: 0,
    stationName: "A站", nextStationName: "B站", stationOrder: 8, advance: 0, kind: "board",
    createdAt: Date.now(), expiresAt: Date.now() + 60_000, status: "active", mode: "local"
  };
}

function monitor(records: WebReminder[]) {
  const state = {
    records,
    get queue() { return state.records.flatMap((r) => r.pendingAlert ?? []); },
    notifications: [] as string[],
    options: {
      current: () => state.records,
      change: async (edit: (list: WebReminder[]) => WebReminder[]) => {
        state.records = edit(state.records);
      },
      query: async () => [{ order: 8 }],
      notify: async (alert: ReminderAlert) => { state.notifications.push(alert.id); }
    }
  };
  return state;
}

test("前台提醒：同时到站逐条展示，手动关闭和超时重复回调不跳过下一条", async () => {
  const state = monitor([local("A"), local("B")]);
  await pollLocalReminders(state.options);
  await pollLocalReminders(state.options);
  assert.deepEqual(state.notifications, ["local-A", "local-B"]);
  const [a, b] = state.queue;
  assert.equal(a.title, "A 到站提醒");
  assert.equal(b.title, "B 到站提醒");
  const next = dismissAlert(state.records, a);
  assert.equal(firstAlert(dismissAlert(next, a)), b);
  assert.equal(firstAlert(dismissAlert(next, b)), null);
});

for (const reason of ["取消", "过期", "升级推送", "同 ID 重建", "切换模式"]) {
  test(`前台提醒：查询期间${reason}，旧结果不会发通知、弹横幅或覆盖记录`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
    const a = local("A");
    const state = monitor([a]);
    let switched = false;
    const running = pollLocalReminders({
      ...state.options,
      current: () => switched ? [] : state.records
    });
    switch (reason) {
      case "取消": state.records = []; break;
      case "过期": t.mock.timers.tick(60_000); break;
      case "升级推送": state.records = [{ ...a, mode: "push" }]; break;
      case "同 ID 重建": state.records = [local("A")]; break;
      case "切换模式": switched = true; break;
    }
    const expected = reason === "过期" ? [{ ...a, status: "expired", lastError: "提醒已过期" }] : state.records;
    await running;
    assert.deepEqual(state.records, expected);
    assert.deepEqual(state.notifications, []);
    assert.deepEqual(state.queue, []);
  });
}

test("前台提醒：等待通知权限或 SW 时再次取消，不发通知也不入队", async () => {
  const state = monitor([local("A")]);
  await pollLocalReminders({
    ...state.options,
    notify: async (alert, active) => {
      state.records = [];
      if (active()) state.notifications.push(alert.id);
    }
  });
  assert.deepEqual(state.notifications, []);
  assert.deepEqual(state.queue, []);
});

test("前台提醒：投递前确认待升级提醒，服务端已提交时不发本地通知，未提交时仍兜底", async () => {
  const pending: WebReminder = {
    ...local("A"),
    pendingUpgrade: { clientId: "client", upgradeId: "upgrade" }
  };
  const committed = monitor([pending]);
  await pollLocalReminders({
    ...committed.options,
    confirm: async (record) => {
      assert.equal(record.pendingUpgrade?.upgradeId, "upgrade");
      // 服务端已存在相同升级 ID：核对后本地副本被移除。
      committed.records = committed.records.filter((r) => r.id !== record.id);
      return false;
    }
  });
  assert.deepEqual(committed.notifications, []);
  assert.deepEqual(committed.queue, []);
  assert.deepEqual(committed.records, []);

  const fallback = monitor([pending]);
  await pollLocalReminders({
    ...fallback.options,
    confirm: async () => true
  });
  assert.deepEqual(fallback.notifications, ["local-A"]);
  assert.equal(fallback.records[0].status, "fired");
  assert.ok(firstAlert(fallback.records));
});

test("演示提醒：迁移旧记录可重复执行，切换模式只查询各自列表", async () => {
  const real = local("real-A");
  const demo = local("demo-B");
  const old = [real, demo];
  const lists = splitLocalReminders(old, []);
  const calls: string[] = [];
  const sample = monitor(lists.demo);
  await pollLocalReminders({
    ...sample.options,
    query: async (r) => { calls.push("demo/" + r.lineId); return [{ order: 8 }]; }
  });
  assert.equal(lists.real[0].status, "active");
  const reloaded = splitLocalReminders(old, sample.records);
  assert.deepEqual(reloaded.demo.map((r) => r.status), ["fired"]);
  const live = monitor(reloaded.real);
  await pollLocalReminders({
    ...live.options,
    query: async (r) => { calls.push("real/" + r.lineId); return []; }
  });
  assert.deepEqual(calls, ["demo/demo-B", "real/real-A"]);
  assert.deepEqual(live.queue, []);
});

test("横幅只累计页面可见时间，后台到站及中途隐藏均不会提前出队", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  t.mock.method(performance, "now", () => Date.now());
  const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  const show = (visible: boolean) => {
    doc.visibilityState = visible ? "visible" : "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  Object.assign(globalThis, { document: doc, window: globalThis });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
  });
  let dismissed = 0;
  const stop = startAlertTimer(() => dismissed++);
  t.mock.timers.tick(16_000);
  assert.equal(dismissed, 0);
  show(true);
  t.mock.timers.tick(5000);
  show(false);
  t.mock.timers.tick(20_000);
  show(true);
  t.mock.timers.tick(9999);
  assert.equal(dismissed, 0);
  t.mock.timers.tick(1);
  assert.equal(dismissed, 1);
  stop();
});

function sharedTabs(t: import("node:test").TestContext, records: WebReminder[]) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const data = new Map([["chelaile.localReminders", JSON.stringify(records)]]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) }
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const notifications: string[] = [];
  const open = () => {
    const store = createLocalReminderStore();
    const current = () => store.current("real");
    const change = (edit: (list: WebReminder[]) => WebReminder[]) => store.change("real", edit);
    return {
      current, change,
      poll: (query = async (_record: WebReminder) => [{ order: 8 }]) => pollLocalReminders({
        current, change, query,
        notify: async (alert) => { notifications.push(alert.id); }
      })
    };
  };
  return { open, notifications };
}

test("刷新后恢复未读横幅，已关闭的不会重现或再次发送系统通知", async (t) => {
  const { open, notifications } = sharedTabs(t, [local("A"), local("B")]);
  await open().poll();
  const refreshed = open();
  await refreshed.poll();
  const first = firstAlert(refreshed.current());
  assert.equal(first?.id, "local-A");
  await refreshed.change((list) => dismissAlert(list, first!));
  const again = open();
  const second = firstAlert(again.current());
  assert.equal(second?.id, "local-B");
  await again.change((list) => dismissAlert(list, second!));
  assert.equal(firstAlert(open().current()), null);
  assert.deepEqual(notifications, ["local-A", "local-B"]);
});

test("跨页取消后旧查询不能恢复记录，新增的其他提醒仍保留（无需等待 storage 事件）", async (t) => {
  const { open, notifications } = sharedTabs(t, [local("A"), local("B")]);
  const a = open(), b = open();
  const running = a.poll(async (r) => {
    if (r.id === "local-A") await b.change((list) => [...list.filter((r) => r.id !== "local-A"), local("C")]);
    return [{ order: 8 }];
  });
  await running;
  assert.deepEqual(open().current().map((r) => [r.id, r.status]), [["local-B", "fired"], ["local-C", "active"]]);
  assert.deepEqual(notifications, ["local-B"]);
});

test("两个标签页同时到站只发一次系统通知，已读状态同步", async (t) => {
  const { open, notifications } = sharedTabs(t, [local("A")]);
  const a = open(), b = open();
  await Promise.all([a.poll(), b.poll()]);
  assert.deepEqual(notifications, ["local-A"]);
  const alert = firstAlert(b.current());
  assert.equal(alert?.id, "local-A");
  await b.change((list) => dismissAlert(list, alert!));
  assert.equal(firstAlert(a.current()), null);
});

test("跨页检查失败不丢弃另一页已经查到的到站结果", async (t) => {
  const legacy = local("A");
  delete legacy.ruleVersion;
  const { open, notifications } = sharedTabs(t, [legacy]);
  const a = open(), b = open();
  await a.poll(async () => {
    await b.poll(async () => { throw new Error("offline"); });
    assert.equal(a.current()[0].lastError, "offline");
    return [{ order: 8 }];
  });
  const latest = open().current();
  assert.equal(latest[0].status, "fired");
  assert.equal(latest[0].lastError, undefined);
  assert.equal(firstAlert(latest)?.id, "local-A");
  assert.deepEqual(notifications, ["local-A"]);
});

test("同一 ID 的规则重设后，旧查询不能触发新版本", async (t) => {
  const { open, notifications } = sharedTabs(t, [{ ...local("A"), ruleVersion: "first" }]);
  const a = open(), b = open();
  await a.poll(async () => {
    await b.change(([record]) => [{ ...record, ruleVersion: "second" }]);
    return [{ order: 8 }];
  });
  assert.equal(a.current()[0].status, "active");
  assert.deepEqual(notifications, []);
});

test("前台并发：慢线路不阻塞其他到站通知，批量查询有并发上限", async () => {
  const state = monitor(Array.from({ length: 12 }, (_, i) => local(String(i))));
  const held = Promise.withResolvers<void>();
  let running = 0, peak = 0;
  const poll = pollLocalReminders({
    ...state.options,
    query: async (record) => {
      peak = Math.max(peak, ++running);
      if (record.lineId === "0") await held.promise;
      else await Promise.resolve();
      running--;
      return record.lineId === "1" ? [{ order: 8 }] : [];
    }
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(state.notifications, ["local-1"]);
    assert.equal(state.queue.length, 1);
    assert.ok(peak > 1 && peak <= 4);
  } finally {
    held.resolve();
    await poll;
  }
});

test("前台跨轮：慢查询只占一个名额，同参数合并，其余线路仍能在窗口内触发", async () => {
  const state = monitor([local("A"), local("B"), { ...local("B"), id: "another", advance: 1 }]);
  const queue = createLocalPollQueue();
  const held = Promise.withResolvers<void>();
  const checks: string[] = [];
  let elapsed = 0;
  const poll = () => pollLocalReminders({
    ...state.options,
    query: async (r) => {
      checks.push(r.lineId + elapsed);
      if (r.lineId === "B" && elapsed === 15) await held.promise;
      return r.lineId === "A" && elapsed >= 25 && elapsed < 37 ? [{ order: 8 }] : [];
    }
  }, queue);
  await poll();
  elapsed = 15;
  const slow = poll();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    elapsed = 30;
    await poll();
    assert.deepEqual(checks, ["A0", "B0", "A15", "B15", "A30"]);
    assert.deepEqual(state.notifications, ["local-A"]);
    assert.equal(state.queue.length, 1);
  } finally {
    held.resolve();
    await slow;
  }
  elapsed = 45;
  await poll();
  assert.equal(checks.at(-1), "B45");
  assert.deepEqual(state.notifications, ["local-A"]);
});

test("后台提醒列表：迟到的响应不能覆盖创建、取消、更新的列表或模式切换", async () => {
  const record: WebReminder = { ...local("A"), mode: "push", id: "server-A" };
  let rows: WebReminder[] = [];
  const list = createServerReminderList((next) => { rows = next; }, createLocalReminderStore());
  const delay = () => {
    const response = Promise.withResolvers<WebReminder[]>();
    const pending = list.refresh(() => response.promise);
    return async (snapshot: WebReminder[]) => { response.resolve(snapshot); await pending; };
  };
  const opening = delay();
  list.upsert(record);
  await opening([]);
  assert.deepEqual(rows, [record]);

  const beforeCancel = delay();
  list.remove(record.id);
  await beforeCancel([record]);
  assert.deepEqual(rows, []);

  const stale = delay();
  await list.refresh(async () => [record]);
  await stale([]);
  assert.deepEqual(rows, [record]);

  const beforeDemo = delay();
  list.clear();
  await beforeDemo([record]);
  assert.deepEqual(rows, []);
});

test("后台提醒列表：重设已提交但 201 迟到，取消排队且不阻塞其他规则或历史记录", async () => {
  const record: WebReminder = { ...local("A"), mode: "push", id: "server-A" };
  const other = { ...record, id: "server-B", advance: 1 };
  const history: WebReminder = { ...record, id: "history-B", advance: 1, status: "fired" };
  let rows = [record, other, history];
  const list = createServerReminderList((next) => { rows = next; }, createLocalReminderStore());
  const reset = Promise.withResolvers<WebReminder>();
  const unrelated = Promise.withResolvers<WebReminder>();
  const load = async () => rows;
  await list.refresh(load);
  const deleted: string[] = [];
  const remove = async (id: string) => deleted.push(id);
  const pending = list.create(record, load, (save) => save(() => reset.promise));
  const independent = list.create(other, load, (save) => save(() => unrelated.promise));
  const cancel = list.cancel(record, remove);
  await list.cancel(history, remove);
  assert.deepEqual(deleted, [history.id]);
  reset.resolve({ ...record, expiresAt: record.expiresAt + 5000 });
  assert.equal(await pending, undefined);
  assert.equal(await cancel, true);
  assert.deepEqual(deleted, [history.id, record.id]);
  assert.deepEqual(rows, [other]);
  const updated = { ...other, expiresAt: other.expiresAt + 1000 };
  unrelated.resolve(updated);
  await independent;
  assert.deepEqual(rows, [updated]);
});

test("后台提醒列表：首次读取失败时不盲目创建，重试后使用原 ID", async () => {
  const record: WebReminder = { ...local("A"), mode: "push", id: "server-A" };
  const list = createServerReminderList(() => {}, createLocalReminderStore());
  const offline = async () => { throw new Error("offline"); };
  await assert.rejects(list.create(record, offline, (save) => save(assert.fail)), /offline/);
  await list.create(record, async () => [record], (save) => save(async (id) => {
    assert.equal(id, record.id);
    return record;
  }));
});

test("后台提醒列表：升级后删除失败保留后台记录，响应丢失且撤销失败时不报告取消成功", async (t) => {
  const record = local("A");
  const push = { ...record, mode: "push" as const, id: "server-A" };
  let rows: WebReminder[] = [];
  const { open } = sharedTabs(t, [record]);
  const list = createServerReminderList((next) => { rows = next; }, createLocalReminderStore(), {
    prepareUpgrade: async () => ({ clientId: "client", upgradeId: "upgrade" }),
    cancelUpgrade: async () => { throw new Error("撤销失败"); }
  });
  const load = async () => [];
  await list.refresh(load);
  const fail = async () => { throw new Error("offline"); };
  const lost = list.create(record, load, (save) => save(fail));
  const first = list.cancel(record, assert.fail);
  await assert.rejects(lost, /offline/);
  await assert.rejects(first, /撤销失败/);
  assert.equal(open().current()[0]?.pendingUpgrade?.upgradeId, "upgrade");
  const upgrade = list.create(record, load, (save) => save(async () => push));
  const cancel = list.cancel(record, assert.fail);
  await upgrade;
  await assert.rejects(cancel, /撤销失败/);
  assert.deepEqual(rows, [push]);
  assert.deepEqual(open().current(), []);
});

test("其他页面在升级准备期间离线取消或重设，不能提交旧版本、删除新版本", async (t) => {
  const source = local("A");
  const { open } = sharedTabs(t, [source]);
  const ticket = Promise.withResolvers<{ clientId: string; upgradeId: string }>();
  const started = Promise.withResolvers<void>();
  const list = createServerReminderList(() => {}, createLocalReminderStore(), {
    prepareUpgrade: () => { started.resolve(); return ticket.promise; },
    cancelUpgrade: assert.fail
  });
  const create = list.create(source, async () => [], (save) => save(assert.fail));
  await started.promise;
  const other = createServerReminderList(assert.fail, createLocalReminderStore(), {
    prepareUpgrade: assert.fail, cancelUpgrade: assert.fail
  });
  assert.equal(await other.cancel(source, assert.fail), true);
  assert.deepEqual(open().current(), []);
  const next = local("A");
  await open().change(() => [next]);
  ticket.resolve({ clientId: "device", upgradeId: "old" });
  assert.equal(await create, undefined);
  await assert.rejects(other.cancel(source, assert.fail), /提醒已变更/);
  assert.deepEqual(open().current(), [next]);
});

test("升级 ID 写不进共享存储时不发出创建请求", async (t) => {
  const source = local("A");
  const { open } = sharedTabs(t, [source]);
  const list = createServerReminderList(() => {}, createLocalReminderStore(), {
    prepareUpgrade: async () => ({ clientId: "client", upgradeId: "upgrade" }),
    cancelUpgrade: assert.fail
  });
  t.mock.method(localStorage, "setItem", () => { throw new Error("quota"); });
  await assert.rejects(list.create(source, async () => [], (save) => save(assert.fail)), /无法保存/);
  assert.deepEqual(open().current(), [source]);
});

test("跨页撤销已提交，409 先于撤销响应到达，确认成功后本地也不能再触发", async (t) => {
  const source = local("A");
  const { open, notifications } = sharedTabs(t, [source]);
  const sent = Promise.withResolvers<void>();
  const rejected = Promise.withResolvers<WebReminder>();
  const revoked = Promise.withResolvers<void>();
  const ack = Promise.withResolvers<void>();
  const upgrades = {
    prepareUpgrade: async () => ({ clientId: "client", upgradeId: "upgrade" }),
    cancelUpgrade: async () => { revoked.resolve(); await ack.promise; return { clientId: "client" }; }
  };
  const a = createServerReminderList(() => {}, createLocalReminderStore(), upgrades);
  const b = createServerReminderList(() => {}, createLocalReminderStore(), upgrades);
  const create = a.create(source, async () => [], (save) => save(() => { sent.resolve(); return rejected.promise; }));
  await sent.promise;
  const cancel = b.cancel(source, assert.fail);
  await revoked.promise;
  rejected.reject(new ApiClientError("已取消", 409));
  await assert.rejects(create, /已取消/);
  ack.resolve();
  assert.equal(await cancel, true);
  await open().poll();
  assert.deepEqual(notifications, []);
  assert.deepEqual(open().current(), []);
});

test("升级响应丢失后刷新列表只合并相同升级 ID，不动同规则的其他版本", async (t) => {
  const ticket = { clientId: "device", upgradeId: "upgrade" };
  const source = { ...local("A"), pendingUpgrade: ticket };
  const { open } = sharedTabs(t, [source]);
  const push: WebReminder = { ...local("A"), mode: "push", id: "server-A" };
  const list = createServerReminderList(() => {}, createLocalReminderStore());
  await list.refresh(async () => [push]);
  assert.deepEqual(open().current(), [source]);
  await list.refresh(async () => [{ ...push, upgradeId: ticket.upgradeId }]);
  assert.deepEqual(open().current(), []);
});

test("撤销丢响应或换了客户端身份时保留待确认状态，原身份重试才报告成功", async (t) => {
  const ticket = { clientId: "device", upgradeId: "upgrade" };
  const source = { ...local("A"), pendingUpgrade: ticket };
  const { open } = sharedTabs(t, [source]);
  let attempt = 0;
  const list = createServerReminderList(() => {}, createLocalReminderStore(), {
    prepareUpgrade: assert.fail,
    async cancelUpgrade(id) {
      assert.equal(id, ticket.upgradeId);
      if (++attempt === 1) throw new Error("丢响应");
      return { clientId: attempt === 2 ? "other" : ticket.clientId };
    }
  });
  await assert.rejects(list.cancel(source, assert.fail), /丢响应/);
  assert.deepEqual(open().current(), [source]);
  await assert.rejects(list.cancel(source, assert.fail), /身份已变更/);
  assert.deepEqual(open().current(), [source]);
  assert.equal(await list.cancel(source, assert.fail), true);
  assert.deepEqual(open().current(), []);
});

test("后台提醒列表：完整刷新以服务端规则版本为准，过时响应不覆盖新版本", async () => {
  const record: WebReminder = { ...local("A"), mode: "push", id: "server-A", serverRuleVersion: 2 };
  const list = createServerReminderList(() => {}, createLocalReminderStore());
  await list.refresh(async () => ({
    reminders: [record],
    ruleVersions: { [ruleKey(record)]: 2 }
  }));
  // 过时的空列表刷新（版本已回收）在较新刷新之后返回，应被整体丢弃。
  const gate = Promise.withResolvers<void>();
  const stale = list.refresh(async () => {
    await gate.promise;
    return { reminders: [], ruleVersions: {} };
  });
  const newer: WebReminder = { ...record, serverRuleVersion: 3 };
  await list.refresh(async () => ({
    reminders: [newer],
    ruleVersions: { [ruleKey(newer)]: 3 }
  }));
  gate.resolve();
  await stale;
  let version: number | undefined;
  await list.create(newer, async () => ({ reminders: [], ruleVersions: {} }), (save) =>
    save(async (_expectedId, _upgradeId, expectedRuleVersion) => {
      version = expectedRuleVersion;
      return newer;
    }));
  assert.equal(version, 3, "过时的完整刷新不能清除或覆盖较新的规则版本");

  // 完整刷新返回空版本后，创建使用 0 而不是旧版本。
  await list.refresh(async () => ({ reminders: [], ruleVersions: {} }));
  await list.create(newer, async () => ({ reminders: [], ruleVersions: {} }), (save) =>
    save(async (_expectedId, _upgradeId, expectedRuleVersion) => {
      version = expectedRuleVersion;
      return newer;
    }));
  assert.equal(version, 0, "完整刷新后应清除服务端已回收的旧版本");
});

test("后台提醒列表：确认期间发生新写入时，丢弃过时列表响应的规则版本", async (t) => {
  const ticket = { clientId: "device", upgradeId: "upgrade" };
  const localRow = { ...local("B"), pendingUpgrade: ticket };
  const other: WebReminder = { ...local("A"), mode: "push", id: "server-A", serverRuleVersion: 1 };
  const serverRow: WebReminder = { ...other, id: "server-B", upgradeId: ticket.upgradeId, advance: 1 };
  const extra: WebReminder = { ...local("C"), mode: "push", id: "server-C", serverRuleVersion: 1 };
  sharedTabs(t, [localRow]);
  const original = createLocalReminderStore();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let block = false;
  const slowLocal = {
    ...original,
    async change(...args: Parameters<typeof original.change>) {
      if (block) {
        block = false;
        entered.resolve();
        await release.promise;
      }
      return original.change(...args);
    }
  };
  const list = createServerReminderList(() => {}, slowLocal);
  await list.refresh(async () => ({ reminders: [other], ruleVersions: { [ruleKey(other)]: 1 } }));
  block = true;
  const stale = list.refresh(async () => ({
    reminders: [serverRow, other],
    ruleVersions: { [ruleKey(other)]: 99 }
  }));
  await entered.promise;
  // 等待本地确认期间产生新写入（版本 1 的规则版本不应被过时响应改成 99）。
  list.upsert(extra);
  release.resolve();
  await stale;
  let version: number | undefined;
  await list.create(other, async () => ({ reminders: [], ruleVersions: {} }), (save) =>
    save(async (_expectedId, _upgradeId, expectedRuleVersion) => {
      version = expectedRuleVersion;
      return other;
    }));
  assert.equal(version, 1, "过时响应连版本一起丢弃");
});

test("后台提醒列表：点击后目标被替换或版本变更时终止重设并提示重新确认", async () => {
  const old: WebReminder = { ...local("A"), mode: "push", id: "server-old", serverRuleVersion: 1 };
  const replacement: WebReminder = { ...old, id: "server-new", serverRuleVersion: 2 };
  const list = createServerReminderList(() => {}, createLocalReminderStore());
  await list.refresh(async () => ({ reminders: [old], ruleVersions: { [ruleKey(old)]: 1 } }));

  const gate = Promise.withResolvers<void>();
  const opening = list.refresh(async () => {
    await gate.promise;
    return { reminders: [replacement], ruleVersions: { [ruleKey(old)]: 2 } };
  });
  const creating = list.create(old, async () => ({ reminders: [], ruleVersions: {} }), (save) => save(assert.fail));
  gate.resolve();
  await opening;
  await assert.rejects(creating, /原提醒已取消或变更/);

  const gate2 = Promise.withResolvers<void>();
  const opening2 = list.refresh(async () => {
    await gate2.promise;
    return {
      reminders: [{ ...replacement, serverRuleVersion: 3 }],
      ruleVersions: { [ruleKey(old)]: 3 }
    };
  });
  const creating2 = list.create(replacement, async () => ({ reminders: [], ruleVersions: {} }), (save) => save(assert.fail));
  gate2.resolve();
  await opening2;
  await assert.rejects(creating2, /原提醒已取消或变更/);
});
