import { PollQueue } from "../../../../packages/protocol/src/pollQueue.ts";
import { evaluateReminder, type BusInfo } from "../../../../packages/protocol/src/index.ts";
import { reminderUrlFor } from "../push.ts";
import type { ReminderAlert, WebReminder } from "../store.tsx";

export type LocalMode = "real" | "demo";

export function splitLocalReminders(existing: WebReminder[], demo: WebReminder[]) {
  // 旧版本共用一个存储键。若迁移只写完演示列表，重载时优先保留新状态。
  const real = existing.filter((r) => !r.lineId.startsWith("demo-"));
  const known = new Set(demo.map((r) => r.id));
  const legacy = existing.filter((r) => r.lineId.startsWith("demo-") && !known.has(r.id));
  return { real, demo: [...legacy, ...demo].slice(-50) };
}

export function firstAlert(list: WebReminder[]): ReminderAlert | null {
  const pending = list.filter((r) => r.status === "fired" && r.pendingAlert);
  pending.sort((a, b) => (a.firedAt ?? 0) - (b.firedAt ?? 0));
  return pending[0]?.pendingAlert ?? null;
}

export function dismissAlert(list: WebReminder[], alert: ReminderAlert): WebReminder[] {
  // 定时器与手动关闭可能同时到达，同一条横幅只能出队一次。
  if (firstAlert(list) !== alert) return list;
  return list.map((r) => r.pendingAlert === alert ? { ...r, pendingAlert: undefined } : r);
}

export function startAlertTimer(dismiss: () => void) {
  let remaining = 15_000;
  let started = 0;
  let timer: number | undefined;
  const sync = () => {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      remaining -= performance.now() - started;
      timer = undefined;
    }
    if (document.visibilityState !== "visible") return;
    started = performance.now();
    timer = window.setTimeout(() => {
      if (document.visibilityState === "visible") dismiss();
    }, Math.max(0, remaining));
  };
  document.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", sync);
  };
}

interface PollOptions {
  current: () => WebReminder[];
  change: (edit: (list: WebReminder[]) => WebReminder[]) => Promise<void>;
  query: (record: WebReminder, maxAgeMs: number) => Promise<BusInfo[]>;
  /** 投递前最后确认记录仍有效；待确认的升级若已在服务端提交返回 false。 */
  confirm?: (record: WebReminder) => Promise<boolean>;
  notify?: (alert: ReminderAlert, active: () => boolean) => Promise<void>;
}

export function createLocalPollQueue() {
  return new PollQueue(4);
}

export async function pollLocalReminders(
  { current, change, query, confirm, notify }: PollOptions,
  queue = createLocalPollQueue()
) {
  async function check(record: WebReminder, lookup: () => Promise<BusInfo[]>) {
    // 旧版记录没有版本号，首次重设时会取得新版本。检查时间和错误不参与比较。
    const matches = (r: WebReminder) =>
      r.id === record.id && r.ruleVersion === record.ruleVersion && r.createdAt === record.createdAt &&
      r.mode === "local" && r.status === "active";
    if (!matches(record) || !current().some(matches)) return;
    // 等待写锁时也可能发生取消、过期、切换模式或同 ID 重建。
    const update = (patch: Partial<WebReminder>) => change((list) => {
      const latest = list.find(matches);
      if (!latest || !current().some(matches)) return list;
      const changes = latest.expiresAt > Date.now()
        ? patch
        : { status: "expired" as const, lastError: "提醒已过期" };
      return list.map((r) => r === latest ? { ...r, ...changes } : r);
    });
    if (record.expiresAt <= Date.now()) {
      await update({});
      return;
    }
    try {
      const buses = await lookup();
      const evaluation = evaluateReminder(buses, record);
      const now = Date.now();
      if (!evaluation.fire) {
        await update({ lastCheckedAt: now, lastError: undefined });
        return;
      }
      if (confirm && !(await confirm(record))) return;
      const alert = {
        id: record.id,
        title: evaluation.title ?? record.lineName,
        body: evaluation.body ?? "",
        url: reminderUrlFor(record)
      };
      // 同一次写入保存触发状态与待展示横幅，只有成功写入的页面发送系统通知。
      await update({ status: "fired", firedAt: now, lastCheckedAt: now, lastError: undefined, pendingAlert: alert });
      const active = () => current().some((r) => r.pendingAlert === alert && r.expiresAt > Date.now());
      if (notify && active()) await notify(alert, active);
    } catch (err) {
      await update({
        lastCheckedAt: Date.now(),
        lastError: err instanceof Error ? err.message : "检查失败"
      });
    }
  }
  await queue.run(current().filter((r) => r.status === "active" && r.mode === "local"),
    (r) => JSON.stringify([r.cityId, r.lineId, r.lineName, r.direction, r.stationName, r.nextStationName, r.stationOrder]),
    async (group) => {
      // 查询可能晚于定时器启动，下一轮必须排除上次检查完成时已用过的快照（含同毫秒）。
      const since = Math.max(...group.map((r) =>
        Math.max(r.ruleSetAt ?? r.createdAt, (r.lastCheckedAt ?? -1) + 1)
      ));
      const maxAgeMs = Math.max(0, Date.now() - since);
      let result: Promise<BusInfo[]> | undefined;
      await Promise.all(group.map((r) => check(r, () => result ??= query(r, maxAgeMs))));
    }
  );
}

export async function notifyLocal({ id, title, body, url }: ReminderAlert, active: () => boolean) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
    if (!active()) return;
    const options: NotificationOptions = {
      body,
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      tag: "chelaile-local-" + id,
      requireInteraction: true,
      data: { url }
    };
    if (reg) await reg.showNotification(title, options);
    else new Notification(title, options);
  } catch {
    if (!active()) return;
    try {
      new Notification(title, { body });
    } catch {
      // 通知不可用时只显示应用内横幅
    }
  }
}
