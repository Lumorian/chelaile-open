import type { WebReminder } from "../store.tsx";
import { splitLocalReminders, type LocalMode } from "./localReminders.ts";

const keys = { real: "chelaile.localReminders", demo: "chelaile.demoReminders" };
type Lists = Record<LocalMode, WebReminder[]>;

function parseList(raw: string | null): WebReminder[] {
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((r) => typeof r?.lineId === "string") : [];
  } catch {
    return [];
  }
}

function reconcile(prev: WebReminder[], next: WebReminder[]) {
  // 保留未变化记录的引用，其他标签页增删无关记录时不打断正在进行的查询。
  const byId = new Map(prev.map((r) => [r.id, r]));
  return next.map((r) => {
    const old = byId.get(r.id);
    return old && JSON.stringify(old) === JSON.stringify(r) ? old : r;
  });
}

async function withWriteLock(write: () => void) {
  // 只串行化读改写，不持锁等待线路请求或系统通知。
  try {
    if (navigator.locks) return await navigator.locks.request("chelaile.localReminders", async () => write());
  } catch (err) {
    // 隐私模式可能同时禁用 Web Locks 与持久化存储。
    if (!(err instanceof DOMException && err.name === "SecurityError")) throw err;
  }
  write();
}

export function createLocalReminderStore() {
  let lists: Lists = { real: [], demo: [] };
  let rawReal: string | null = null;
  let rawDemo: string | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: Lists) => {
    lists = next;
    for (const listener of listeners) listener();
  };

  function sync() {
    let real, demo;
    try {
      real = localStorage.getItem(keys.real);
      demo = localStorage.getItem(keys.demo);
    } catch {
      return;
    }
    if (real === rawReal && demo === rawDemo) return;
    const next = splitLocalReminders(parseList(real), parseList(demo));
    rawReal = real;
    rawDemo = demo;
    publish({ real: reconcile(lists.real, next.real), demo: reconcile(lists.demo, next.demo) });
  }
  sync();

  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key === keys.real || event.key === keys.demo) sync();
  }

  return {
    snapshot: () => lists,
    subscribe(listener: () => void) {
      listeners.add(listener);
      window.addEventListener("storage", onStorage);
      sync();
      if (parseList(rawReal).some((r) => r.lineId.startsWith("demo-"))) {
        void withWriteLock(() => {
          sync();
          try {
            // 先保存演示列表，再移除旧键中的演示记录。
            localStorage.setItem(keys.demo, JSON.stringify(lists.demo));
            localStorage.setItem(keys.real, JSON.stringify(lists.real));
            sync();
          } catch {
            // 存储不可用时仍在内存中隔离。
          }
        });
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) window.removeEventListener("storage", onStorage);
      };
    },
    current(mode: LocalMode) {
      sync();
      return lists[mode];
    },
    change(mode: LocalMode, edit: (list: WebReminder[]) => WebReminder[], requireStorage = false) {
      return withWriteLock(() => {
        sync();
        const prev = lists[mode];
        const next = edit(prev);
        if (next === prev || lists[mode] !== prev) return;
        try {
          const raw = JSON.stringify(next);
          localStorage.setItem(keys[mode], raw);
          if (mode === "demo") rawDemo = raw;
          else rawReal = raw;
        } catch {
          // 未保存升级 ID 时其他标签页无法撤销请求，不能继续发 POST。
          if (requireStorage) throw new Error("无法保存提醒状态，请检查浏览器存储权限和空间");
          // 隐私模式或存储已满时保留本页的内存状态。
        }
        publish({ ...lists, [mode]: next });
      });
    }
  };
}
