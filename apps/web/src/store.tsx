import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { demoCities, evaluateReminder, type City, type ReminderKind } from "../../../packages/protocol/src/index.ts";
import { api, setDemoEnabled, type ServerReminderPayload } from "./api.ts";
import {
  ensurePushSubscription,
  getPushEnvironment,
  PushFallbackError,
  reminderUrlFor,
  type ReminderStatus
} from "./push.ts";

export interface GeoPoint {
  lat: number;
  lng: number;
}

export type GeoSource = "default" | "locate" | "manual" | "saved";

export interface GeoMeta {
  updatedAt: number | null;
  source: GeoSource;
}

export interface FavEntry {
  lineId: string;
  lineName: string;
  startSn: string;
  endSn: string;
  cityId: string;
  addedAt: number;
}

export interface WebReminder {
  id: string;
  lineId: string;
  lineName: string;
  cityId: string;
  direction: number;
  stationName: string;
  nextStationName: string;
  stationOrder: number;
  advance: number;
  kind: ReminderKind;
  createdAt: number;
  expiresAt: number;
  mode: "push" | "local";
  status: ReminderStatus;
  lastCheckedAt?: number;
  lastAttemptAt?: number;
  lastError?: string;
  firedAt?: number;
}

export interface CreateReminderInput {
  lineId: string;
  lineName: string;
  cityId: string;
  direction?: number;
  stationName: string;
  nextStationName: string;
  stationOrder: number;
  advance: number;
  kind: ReminderKind;
  ttlMinutes?: number;
}

export interface ReminderAlert {
  id: string;
  title: string;
  body: string;
  url: string;
}

export type Page =
  | { kind: "near" }
  | { kind: "search" }
  | { kind: "fav" }
  | { kind: "settings" }
  | { kind: "line"; lineId: string; lineName: string; startSn: string; endSn: string; cityId: string }
  | { kind: "station"; physicalStId: string; name: string; cityId: string };

const DEFAULT_GEO: GeoPoint = { lat: 24.813761, lng: 113.591965 };
const LS = {
  city: "chelaile.city",
  geo: "chelaile.geo",
  geoMeta: "chelaile.geoMeta",
  favs: "chelaile.favs",
  demo: "chelaile.demo",
  lastPage: "chelaile.lastPage",
  lastSearch: "chelaile.lastSearch",
  localReminders: "chelaile.localReminders",
  keepAwake: "chelaile.keepAwake"
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 隐私模式或存储已满时忽略
  }
}

function safeDecodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function initialGeoMeta(): GeoMeta {
  const saved = readJson<GeoMeta | null>(LS.geoMeta, null);
  if (saved && (saved.source === "default" || saved.source === "locate" || saved.source === "manual" || saved.source === "saved")) {
    return saved;
  }
  let hasGeo = false;
  try {
    hasGeo = localStorage.getItem(LS.geo) !== null;
  } catch {
    hasGeo = false;
  }
  return { updatedAt: null, source: hasGeo ? "saved" : "default" };
}

export function parseHash(hash: string): Page {
  const clean = hash.replace(/^#\/?/, "");
  const [path, query] = clean.split("?");
  const params = new URLSearchParams(query ?? "");
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "line" && parts[1]) {
    return {
      kind: "line",
      lineId: safeDecodePart(parts[1]),
      lineName: params.get("name") ?? "",
      startSn: params.get("start") ?? "",
      endSn: params.get("end") ?? "",
      cityId: params.get("cityId") ?? ""
    };
  }
  if (parts[0] === "station" && parts[1]) {
    return {
      kind: "station",
      physicalStId: safeDecodePart(parts[1]),
      name: params.get("name") ?? "",
      cityId: params.get("cityId") ?? ""
    };
  }
  if (parts[0] === "search") return { kind: "search" };
  if (parts[0] === "fav") return { kind: "fav" };
  if (parts[0] === "settings") return { kind: "settings" };
  return { kind: "near" };
}

export function toHash(page: Page): string {
  switch (page.kind) {
    case "line": {
      const q = new URLSearchParams({ name: page.lineName, start: page.startSn, end: page.endSn, cityId: page.cityId });
      return "#/line/" + encodeURIComponent(page.lineId) + "?" + q.toString();
    }
    case "station": {
      const q = new URLSearchParams({ name: page.name, cityId: page.cityId });
      return "#/station/" + encodeURIComponent(page.physicalStId) + "?" + q.toString();
    }
    case "search":
      return "#/search";
    case "fav":
      return "#/fav";
    case "settings":
      return "#/settings";
    default:
      return "#/near";
  }
}

function isPage(value: unknown): value is Page {
  if (!value || typeof value !== "object") return false;
  const page = value as Record<string, unknown>;
  if (page.kind === "near" || page.kind === "search" || page.kind === "fav" || page.kind === "settings") return true;
  if (page.kind === "line") {
    return (
      typeof page.lineId === "string" &&
      page.lineId.length > 0 &&
      typeof page.lineName === "string" &&
      typeof page.startSn === "string" &&
      typeof page.endSn === "string" &&
      typeof page.cityId === "string"
    );
  }
  if (page.kind === "station") {
    return (
      typeof page.physicalStId === "string" &&
      page.physicalStId.length > 0 &&
      typeof page.name === "string" &&
      typeof page.cityId === "string"
    );
  }
  return false;
}

function samePage(a: Page, b: Page): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "line" && b.kind === "line") {
    return (
      a.lineId === b.lineId &&
      a.cityId === b.cityId &&
      a.lineName === b.lineName &&
      a.startSn === b.startSn &&
      a.endSn === b.endSn
    );
  }
  if (a.kind === "station" && b.kind === "station") {
    return a.physicalStId === b.physicalStId && a.cityId === b.cityId && a.name === b.name;
  }
  return true;
}

/** 启动时：URL 有明确路由则用 URL；从主屏幕/根路径打开则恢复上次的线路/站点/页面。 */
function initialPage(): Page {
  const hash = typeof location !== "undefined" ? location.hash : "";
  const fromHash = parseHash(hash);
  // 只要 URL 带着具体路由（包括 /#/near 与主屏幕快捷方式）就以 URL 为准；
  // 只有从根路径 / 打开（无 hash）时才恢复上次页面。
  const hasExplicitRoute = Boolean(hash && hash !== "#" && hash !== "#/");
  if (hasExplicitRoute) return fromHash;
  const saved = readJson<unknown>(LS.lastPage, null);
  if (isPage(saved) && (saved.kind === "line" || saved.kind === "station" || saved.kind === "search" || saved.kind === "fav")) {
    return saved;
  }
  return fromHash;
}

function saveLocalReminders(list: WebReminder[]): void {
  writeJson(LS.localReminders, list);
}

function mapServerReminder(r: ServerReminderPayload): WebReminder {
  return {
    id: r.id,
    lineId: r.lineId,
    lineName: r.lineName,
    cityId: r.cityId,
    direction: r.direction,
    stationName: r.stationName,
    nextStationName: r.nextStationName ?? "",
    stationOrder: r.stationOrder,
    advance: r.advance,
    kind: r.kind,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    mode: "push",
    status: r.status,
    lastCheckedAt: r.lastCheckedAt,
    lastAttemptAt: r.lastAttemptAt,
    lastError: r.lastError,
    firedAt: r.firedAt
  };
}

function sameRule(
  a: { cityId: string; lineId: string; direction: number; stationOrder: number; kind: ReminderKind; advance: number },
  b: { cityId: string; lineId: string; direction: number; stationOrder: number; kind: ReminderKind; advance: number }
): boolean {
  return (
    a.cityId === b.cityId &&
    a.lineId === b.lineId &&
    a.direction === b.direction &&
    a.stationOrder === b.stationOrder &&
    a.kind === b.kind &&
    a.advance === b.advance
  );
}

interface StoreValue {
  page: Page;
  navigate: (page: Page) => void;
  back: () => void;
  cities: City[];
  citiesLoading: boolean;
  citiesError: string | null;
  retryCities: () => void;
  city: City | null;
  setCity: (city: City) => void;
  geo: GeoPoint;
  geoMeta: GeoMeta;
  setGeo: (geo: GeoPoint, source?: "manual" | "locate") => void;
  locate: () => Promise<string | null>;
  locating: boolean;
  favorites: FavEntry[];
  isFavorite: (lineId: string) => boolean;
  toggleFavorite: (entry: Omit<FavEntry, "addedAt">) => void;
  lastSearch: string;
  setLastSearch: (keyword: string) => void;
  demoMode: boolean;
  setDemoMode: (on: boolean) => void;
  refreshTick: number;
  refresh: () => void;
  toast: string | null;
  showToast: (message: string) => void;
  reminders: WebReminder[];
  createReminder: (input: CreateReminderInput) => Promise<{ mode: "push" | "local"; message: string }>;
  cancelReminder: (id: string) => Promise<boolean>;
  refreshReminders: () => Promise<void>;
  reminderAlert: ReminderAlert | null;
  dismissReminderAlert: () => void;
  keepAwake: boolean;
  setKeepAwake: (on: boolean) => void;
}

const StoreContext = createContext<StoreValue | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [page, setPage] = useState<Page>(() => initialPage());
  const pageRef = useRef(page);
  pageRef.current = page;
  const [history, setHistory] = useState<Page[]>([]);
  const [cities, setCities] = useState<City[]>([]);
  const [citiesLoading, setCitiesLoading] = useState(true);
  const [citiesError, setCitiesError] = useState<string | null>(null);
  const [citiesTick, setCitiesTick] = useState(0);
  const [city, setCityState] = useState<City | null>(() => readJson<City | null>(LS.city, null));
  const [geo, setGeoState] = useState<GeoPoint>(() => readJson<GeoPoint>(LS.geo, DEFAULT_GEO));
  const [geoMeta, setGeoMetaState] = useState<GeoMeta>(() => initialGeoMeta());
  const [favorites, setFavorites] = useState<FavEntry[]>(() => readJson<FavEntry[]>(LS.favs, []));
  const [demoMode, setDemoModeState] = useState<boolean>(() => readJson<boolean>(LS.demo, false));
  const [lastSearch, setLastSearchState] = useState<string>(() => readJson<string>(LS.lastSearch, ""));
  const [locating, setLocating] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [localReminders, setLocalReminders] = useState<WebReminder[]>(() => readJson<WebReminder[]>(LS.localReminders, []));
  const [serverReminders, setServerReminders] = useState<WebReminder[]>([]);
  const localRemindersRef = useRef(localReminders);
  useEffect(() => {
    localRemindersRef.current = localReminders;
  }, [localReminders]);
  const [reminderAlert, setReminderAlert] = useState<ReminderAlert | null>(null);
  const localCheckingRef = useRef(false);
  const [keepAwake, setKeepAwakeState] = useState<boolean>(() => readJson<boolean>(LS.keepAwake, false));
  const demoModeRef = useRef(demoMode);
  demoModeRef.current = demoMode;

  // hash 路由：浏览器前进/后退也能工作；恢复上次页面时把 hash 同步回去
  useEffect(() => {
    const initialHash = toHash(pageRef.current);
    if (location.hash !== initialHash) location.replace(initialHash);
    const onHash = () => {
      const next = parseHash(location.hash);
      if (samePage(pageRef.current, next)) return;
      setPage(next);
      // 浏览器后退与内部返回栈同步：如果目标正好是栈顶，则弹出一层。
      setHistory((h) => {
        const last = h[h.length - 1];
        return last && samePage(last, next) ? h.slice(0, -1) : h;
      });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // 记住上次页面（设置页除外），下次从主屏幕打开直接回到线路/站点
  useEffect(() => {
    if (page.kind !== "settings") writeJson(LS.lastPage, page);
  }, [page]);

  const navigate = useCallback((next: Page) => {
    setHistory((h) => [...h.slice(-20), page]);
    location.hash = toHash(next);
    setPage(next);
    window.scrollTo({ top: 0 });
  }, [page]);

  const back = useCallback(() => {
    setHistory((h) => {
      if (h.length === 0) {
        location.hash = toHash({ kind: "near" });
        setPage({ kind: "near" });
        return h;
      }
      const prev = h[h.length - 1];
      location.hash = toHash(prev);
      setPage(prev);
      return h.slice(0, -1);
    });
  }, []);

  const setCity = useCallback((next: City) => {
    setCityState(next);
    writeJson(LS.city, next);
  }, []);

  const setGeo = useCallback((next: GeoPoint, source: "manual" | "locate" = "manual") => {
    setGeoState(next);
    writeJson(LS.geo, next);
    const meta: GeoMeta = { updatedAt: Date.now(), source };
    setGeoMetaState(meta);
    writeJson(LS.geoMeta, meta);
  }, []);

  const setLastSearch = useCallback((keyword: string) => {
    setLastSearchState(keyword);
    writeJson(LS.lastSearch, keyword);
  }, []);

  const setDemoMode = useCallback((on: boolean) => {
    setDemoModeState(on);
    setDemoEnabled(on);
    writeJson(LS.demo, on);
  }, []);

  // 首屏同步演示模式开关（localStorage 里可能已开启）
  useEffect(() => {
    setDemoEnabled(demoMode);
  }, [demoMode]);

  const toggleFavorite = useCallback((entry: Omit<FavEntry, "addedAt">) => {
    setFavorites((prev) => {
      const exists = prev.some((f) => f.lineId === entry.lineId);
      const next = exists ? prev.filter((f) => f.lineId !== entry.lineId) : [...prev, { ...entry, addedAt: Date.now() }];
      writeJson(LS.favs, next);
      return next;
    });
  }, []);

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast((cur) => (cur === message ? null : cur)), 2400);
  }, []);

  const locate = useCallback(async () => {
    setLocating(true);
    try {
      const position = await new Promise<GeolocationPosition>((resolve, reject) => {
        if (!navigator.geolocation) {
          reject(new Error("浏览器不支持定位"));
          return;
        }
        navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 8000, maximumAge: 60_000 });
      });
      const next = { lat: position.coords.latitude, lng: position.coords.longitude };
      setGeo(next, "locate");
      const result = await api.locate(next.lat, next.lng);
      if (result.city) setCity(result.city);
      return result.name;
    } catch (err) {
      showToast(err instanceof Error ? err.message : "定位失败");
      return null;
    } finally {
      setLocating(false);
    }
  }, [setCity, setGeo, showToast]);

  // ---------- 提醒 ----------
  const refreshReminders = useCallback(async () => {
    if (demoModeRef.current) return;
    try {
      const data = await api.listReminders();
      setServerReminders(data.reminders.map(mapServerReminder));
    } catch {
      // 离线或服务端不可用时保留上次状态
    }
  }, []);

  useEffect(() => {
    if (demoMode) {
      setServerReminders([]);
      return;
    }
    void refreshReminders();
    const sync = () => {
      if (document.visibilityState === "visible") void refreshReminders();
    };
    const timer = window.setInterval(sync, 30_000);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
    };
  }, [demoMode, refreshReminders]);

  const upsertLocal = useCallback((record: WebReminder) => {
    setLocalReminders((prev) => {
      const index = prev.findIndex((r) => r.status === "active" && sameRule(r, record));
      let next: WebReminder[];
      if (index >= 0) {
        next = prev.slice();
        next[index] = { ...record, id: prev[index].id, createdAt: prev[index].createdAt };
      } else {
        next = [...prev, record].slice(-50);
      }
      saveLocalReminders(next);
      return next;
    });
  }, []);

  const updateLocal = useCallback((id: string, patch: Partial<WebReminder>) => {
    setLocalReminders((prev) => {
      const next = prev.map((r) => (r.id === id ? { ...r, ...patch } : r));
      saveLocalReminders(next);
      return next;
    });
  }, []);

  const createReminder = useCallback(
    async (input: CreateReminderInput): Promise<{ mode: "push" | "local"; message: string }> => {
      const direction = input.direction ?? 0;
      const ttlMinutes = input.ttlMinutes ?? 90;
      const makeLocal = (reason?: string): WebReminder => {
        const now = Date.now();
        return {
          id: "local-" + Math.random().toString(36).slice(2, 10) + now.toString(36),
          lineId: input.lineId,
          lineName: input.lineName,
          cityId: input.cityId,
          direction,
          stationName: input.stationName,
          nextStationName: input.nextStationName,
          stationOrder: input.stationOrder,
          advance: input.advance,
          kind: input.kind,
          createdAt: now,
          expiresAt: now + ttlMinutes * 60_000,
          mode: "local",
          status: "active",
          lastError: reason
        };
      };

      if (demoMode) {
        upsertLocal(makeLocal());
        return {
          mode: "local",
          message: "演示模式：已创建本地提醒（应用在前台时每 15 秒检查一次）"
        };
      }

      const env = getPushEnvironment();
      if (env.supported) {
        let subscription: Awaited<ReturnType<typeof ensurePushSubscription>>;
        try {
          subscription = await ensurePushSubscription();
        } catch (err) {
          if (err instanceof PushFallbackError) {
            const reason = err.message || "推送不可用";
            upsertLocal(makeLocal(reason));
            return {
              mode: "local",
              message: `系统推送未开启（${reason}），已改用本地提醒：应用在前台时每 15 秒检查一次`
            };
          }
          // 网络、Service Worker 注册等错误不能伪装成“推送未开启”，交给调用方提示并允许重试。
          throw err;
        }
        // 服务端校验失败、限流、鉴权等错误直接上抛，不静默创建重复的本地提醒。
        const result = await api.createReminder({
          subscription,
          lineId: input.lineId,
          lineName: input.lineName,
          cityId: input.cityId,
          direction,
          stationName: input.stationName,
          nextStationName: input.nextStationName,
          stationOrder: input.stationOrder,
          advance: input.advance,
          kind: input.kind,
          ttlMinutes
        });
        const mapped = mapServerReminder(result.reminder);
        setServerReminders((prev) => [mapped, ...prev.filter((r) => r.id !== mapped.id)]);
        // 若之前因推送不可用创建过同规则本地提醒，升级后移除避免重复
        setLocalReminders((prev) => {
          const next = prev.filter(
            (r) =>
              !(
                r.status === "active" &&
                sameRule(r, {
                  cityId: input.cityId,
                  lineId: input.lineId,
                  direction,
                  stationOrder: input.stationOrder,
                  kind: input.kind,
                  advance: input.advance
                })
              )
          );
          if (next.length !== prev.length) saveLocalReminders(next);
          return next;
        });
        return {
          mode: "push",
          message: "已开启后台提醒：服务端每 15 秒检查一次，应用退到后台也会推送"
        };
      }

      const reason = env.reason ?? "当前环境不支持 Web Push";
      upsertLocal(makeLocal(reason));
      return {
        mode: "local",
        message: `已开启本地提醒：${reason}。应用在前台时每 15 秒检查一次`
      };
    },
    [demoMode, upsertLocal]
  );

  const cancelReminder = useCallback(
    async (id: string): Promise<boolean> => {
      if (id.startsWith("local-")) {
        setLocalReminders((prev) => {
          const next = prev.filter((r) => r.id !== id);
          saveLocalReminders(next);
          return next;
        });
        return true;
      }
      try {
        await api.deleteReminder(id);
        setServerReminders((prev) => prev.filter((r) => r.id !== id));
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : "取消提醒失败");
        return false;
      }
    },
    [showToast]
  );

  // 浏览器可能轮换推送订阅（pushsubscriptionchange）：启动时与 SW 通知时同步到服务端
  useEffect(() => {
    if (demoMode) return;
    let cancelled = false;
    const sync = async (oldEndpoint?: string) => {
      const env = getPushEnvironment();
      if (!env.supported || env.permission !== "granted") return;
      try {
        const subscription = await ensurePushSubscription();
        if (cancelled) return;
        const res = await api.refreshSubscription({
          subscription,
          oldEndpoint
        });
        // 页面侧补偿同步成功后通知 SW 清理待同步订阅。
        if ("serviceWorker" in navigator) {
          const reg = await navigator.serviceWorker.ready.catch(() => undefined);
          reg?.active?.postMessage({ type: "PUSH_REFRESH_SYNCED", endpoint: subscription.endpoint });
        }
        if (!cancelled && res.updated > 0) await refreshReminders();
      } catch {
        // 同步失败不影响现有提醒
      }
    };
    void sync();
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; synced?: boolean } | null;
      if (data?.type !== "pushsubscriptionchange") return;
      if (data.synced) void refreshReminders();
      else void sync();
    };
    if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", onMessage);
    return () => {
      cancelled = true;
      if ("serviceWorker" in navigator) navigator.serviceWorker.removeEventListener("message", onMessage);
    };
  }, [demoMode, refreshReminders]);

  // 本地提醒监控：前台每 15 秒检查一次，回到前台立即检查（系统推送不可用时的兜底）
  useEffect(() => {
    const check = async () => {
      if (document.visibilityState !== "visible" || localCheckingRef.current) return;
      localCheckingRef.current = true;
      try {
      const now = Date.now();
      const expired = localRemindersRef.current.filter((r) => r.status === "active" && r.expiresAt <= now);
      for (const r of expired) updateLocal(r.id, { status: "expired", lastError: "提醒已过期" });
      const active = localRemindersRef.current.filter((r) => r.status === "active" && r.expiresAt > now);
      for (const r of active) {
        try {
          const detail = await api.lineDetail({
            lineId: r.lineId,
            lineName: r.lineName,
            direction: r.direction,
            stationName: r.stationName,
            nextStationName: r.nextStationName,
            targetOrder: r.stationOrder,
            cityId: r.cityId,
            lat: geo.lat,
            lng: geo.lng
          });
          const evaluation = evaluateReminder(detail.buses ?? [], {
            lineName: r.lineName,
            stationName: r.stationName,
            stationOrder: r.stationOrder,
            advance: r.advance,
            kind: r.kind
          });
          if (!evaluation.fire) {
            updateLocal(r.id, { lastCheckedAt: Date.now(), lastError: undefined });
            continue;
          }
          const title = evaluation.title ?? r.lineName + (r.kind === "alight" ? " 下车提醒" : " 到站提醒");
          const body = evaluation.body ?? "";
          const url = reminderUrlFor(r);
          if ("Notification" in window && Notification.permission === "granted") {
            try {
              const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
              const options: NotificationOptions = {
                body,
                icon: "/icons/icon-192.png",
                badge: "/icons/badge-96.png",
                tag: "chelaile-local-" + r.id,
                requireInteraction: true,
                data: { url }
              };
              if (reg) await reg.showNotification(title, options);
              else new Notification(title, options);
            } catch {
              try {
                new Notification(title, { body });
              } catch {
                // 通知不可用时只显示应用内横幅
              }
            }
          }
          updateLocal(r.id, { status: "fired", firedAt: Date.now(), lastCheckedAt: Date.now(), lastError: undefined });
          setReminderAlert((cur) => cur ?? { id: "local-" + r.id + "-" + Date.now(), title, body, url });
        } catch (err) {
          updateLocal(r.id, {
            lastCheckedAt: Date.now(),
            lastError: err instanceof Error ? err.message : "检查失败"
          });
        }
      }
      } finally {
        localCheckingRef.current = false;
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), 15_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [updateLocal, geo.lat, geo.lng]);

  // 应用内提醒横幅 15 秒后自动收起
  useEffect(() => {
    if (!reminderAlert) return;
    const alertId = reminderAlert.id;
    const timer = window.setTimeout(() => {
      setReminderAlert((cur) => (cur && cur.id === alertId ? null : cur));
    }, 15_000);
    return () => window.clearTimeout(timer);
  }, [reminderAlert]);

  const dismissReminderAlert = useCallback(() => setReminderAlert(null), []);

  const reminders = useMemo(() => {
    const all = [...serverReminders, ...localReminders];
    const rank: Record<ReminderStatus, number> = { active: 0, fired: 1, error: 2, expired: 3 };
    return all.sort((a, b) => rank[a.status] - rank[b.status] || b.createdAt - a.createdAt);
  }, [serverReminders, localReminders]);

  // 开启时尽量保持屏幕常亮（对本地/前台提醒更稳）
  const setKeepAwake = useCallback((on: boolean) => {
    setKeepAwakeState(on);
    writeJson(LS.keepAwake, on);
  }, []);

  useEffect(() => {
    let sentinel: { release: () => Promise<void> } | null = null;
    let disposed = false;
    const acquire = async () => {
      if (!keepAwake || disposed || document.visibilityState !== "visible") return;
      const wakeLock = (navigator as Navigator & {
        wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
      }).wakeLock;
      if (!wakeLock) return;
      try {
        sentinel = await wakeLock.request("screen");
      } catch {
        // 电量不足或策略限制时忽略
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    if (keepAwake) {
      void acquire();
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      void sentinel?.release().catch(() => undefined);
    };
  }, [keepAwake]);

  const value = useMemo<StoreValue>(
    () => ({
      page,
      navigate,
      back,
      cities,
      citiesLoading,
      citiesError,
      retryCities: () => setCitiesTick((n) => n + 1),
      city,
      setCity,
      geo,
      geoMeta,
      setGeo,
      locate,
      locating,
      favorites,
      isFavorite: (lineId: string) => favorites.some((f) => f.lineId === lineId),
      toggleFavorite,
      lastSearch,
      setLastSearch,
      demoMode,
      setDemoMode,
      refreshTick,
      refresh: () => setRefreshTick((n) => n + 1),
      toast,
      showToast,
      reminders,
      createReminder,
      cancelReminder,
      refreshReminders,
      reminderAlert,
      dismissReminderAlert,
      keepAwake,
      setKeepAwake
    }),
    [
      page,
      navigate,
      back,
      cities,
      citiesLoading,
      citiesError,
      citiesTick,
      city,
      setCity,
      geo,
      geoMeta,
      setGeo,
      locate,
      locating,
      favorites,
      toggleFavorite,
      lastSearch,
      setLastSearch,
      demoMode,
      setDemoMode,
      refreshTick,
      toast,
      showToast,
      reminders,
      createReminder,
      cancelReminder,
      refreshReminders,
      reminderAlert,
      dismissReminderAlert,
      keepAwake,
      setKeepAwake
    ]
  );

  // 城市列表只拉一次（切换演示模式时重新加载），不会因切换城市重复请求
  useEffect(() => {
    let alive = true;
    const chooseCity = (list: City[]) => {
      setCityState((cur) => {
        if (cur) return cur;
        const fallback = list.find((c) => c.cityId === "241") ?? list[0] ?? null;
        if (fallback) writeJson(LS.city, fallback);
        return fallback;
      });
    };
    if (demoMode) {
      setCities(demoCities);
      setCitiesError(null);
      setCitiesLoading(false);
      chooseCity(demoCities);
      return;
    }
    setCitiesLoading(true);
    setCitiesError(null);
    api
      .cities()
      .then((list) => {
        if (!alive) return;
        setCities(list);
        chooseCity(list);
        setCitiesError(null);
      })
      .catch((err) => {
        if (!alive) return;
        setCitiesError(err instanceof Error ? err.message : "城市列表加载失败");
      })
      .finally(() => {
        if (alive) setCitiesLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [demoMode, citiesTick]);

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreValue {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore 必须在 StoreProvider 内使用");
  return ctx;
}
