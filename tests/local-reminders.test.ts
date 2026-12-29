import test from "node:test";
import assert from "node:assert/strict";
import { dismissAlert, pollLocalReminders, splitLocalReminders } from "../apps/web/src/lib/localReminders.ts";
import type { WebReminder, ReminderAlert } from "../apps/web/src/store.tsx";

function local(lineId: string): WebReminder {
  return {
    id: "local-" + lineId, lineId, lineName: lineId, cityId: "241", direction: 0,
    stationName: "A站", nextStationName: "B站", stationOrder: 8, advance: 0, kind: "board",
    createdAt: Date.now(), expiresAt: Date.now() + 60_000, status: "active", mode: "local"
  };
}

function monitor(records: WebReminder[]) {
  const state = {
    records,
    queue: [] as ReminderAlert[],
    notifications: [] as string[],
    options: {
      current: () => state.records,
      update: (id: string, patch: Partial<WebReminder>) => {
        state.records = state.records.map((r) => r.id === id ? { ...r, ...patch } : r);
      },
      query: async () => [{ order: 8 }],
      enqueue: (alert: ReminderAlert) => { state.queue.push(alert); },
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
  const next = dismissAlert(state.queue, a);
  assert.deepEqual(dismissAlert(next, a), [b]);
  assert.deepEqual(dismissAlert(next, b), []);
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
