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

export function dismissAlert(queue: ReminderAlert[], alert: ReminderAlert | null): ReminderAlert[] {
  // 定时器与手动关闭可能同时到达，同一条横幅只能出队一次。
  return queue[0] === alert ? queue.slice(1) : queue;
}

interface PollOptions {
  current: () => WebReminder[];
  update: (id: string, patch: Partial<WebReminder>) => void;
  query: (record: WebReminder) => Promise<BusInfo[]>;
  enqueue: (alert: ReminderAlert) => void;
  notify?: (alert: ReminderAlert, active: () => boolean) => Promise<void>;
}

export async function pollLocalReminders({ current, update, query, enqueue, notify }: PollOptions) {
  for (const record of current()) {
    // 本地写入会替换对象。按引用核对可同时识别删除、升级推送和同 ID 重建。
    const active = () => {
      if (!current().includes(record) || record.status !== "active" || record.mode !== "local") return false;
      if (record.expiresAt > Date.now()) return true;
      update(record.id, { status: "expired", lastError: "提醒已过期" });
      return false;
    };
    if (!active()) continue;
    try {
      const buses = await query(record);
      if (!active()) continue;
      const evaluation = evaluateReminder(buses, record);
      if (!evaluation.fire) {
        update(record.id, { lastCheckedAt: Date.now(), lastError: undefined });
        continue;
      }
      const alert = {
        id: record.id,
        title: evaluation.title ?? record.lineName,
        body: evaluation.body ?? "",
        url: reminderUrlFor(record)
      };
      if (notify) await notify(alert, active);
      if (!active()) continue;
      const now = Date.now();
      update(record.id, { status: "fired", firedAt: now, lastCheckedAt: now, lastError: undefined });
      enqueue(alert);
    } catch (err) {
      if (active()) update(record.id, {
        lastCheckedAt: Date.now(),
        lastError: err instanceof Error ? err.message : "检查失败"
      });
    }
  }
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
