import {
  demoCities,
  demoLineDetail,
  demoLineRoute,
  demoNearLines,
  demoNearStations,
  demoSearchLines,
  demoStationDetail,
  type City,
  type LineDetailData,
  type LineRouteData,
  type LineSummary,
  type NearLinesData,
  type NearStationsData,
  type StationDetailData
} from "../../../packages/protocol/src/index.ts";
import { kvDelete, kvSet } from "./pwaDb.ts";

export interface Envelope<T> {
  ok: boolean;
  data: T;
  cached?: boolean;
  fetchedAt?: string;
  error?: string;
}

export class ApiClientError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
  }
}

const BASE = (import.meta.env?.VITE_API_BASE as string | undefined) ?? "";
const AUTH_KEY = "chelaile.clientAuth";
const DEFAULT_TIMEOUT_MS = 15_000;

export interface ClientAuth {
  clientId: string;
  token: string;
}

let cachedAuth: ClientAuth | null = null;
let lastStoredAuth: string | null | undefined;
let registerPromise: Promise<ClientAuth> | null = null;
const refreshPromises = new Map<string, Promise<ClientAuth | null>>();

/** 将凭证同步到 SW 使用的 IndexedDB；失败只影响无页面订阅恢复，不阻塞请求。 */
function syncAuthToIdb(auth: ClientAuth): void {
  void kvSet("clientAuth", auth).catch(() => undefined);
}

function loadClientAuth(): ClientAuth | null {
  // storage 事件可能尚未送达。读取共享存储也让已打开的页面立即看到其他页更新的身份。
  try {
    const raw = localStorage.getItem(AUTH_KEY);
    if (raw === lastStoredAuth) return cachedAuth;
    lastStoredAuth = raw;
    const parsed = raw ? JSON.parse(raw) as Partial<ClientAuth> : null;
    if (!parsed || typeof parsed.clientId !== "string" || typeof parsed.token !== "string" || !parsed.clientId || !parsed.token) {
      cachedAuth = null;
    } else if (parsed.token !== cachedAuth?.token || parsed.clientId !== cachedAuth.clientId) {
      cachedAuth = { clientId: parsed.clientId, token: parsed.token };
      syncAuthToIdb(cachedAuth);
    }
  } catch {
    // 存储不可用时沿用本页凭证。
  }
  return cachedAuth;
}

function saveClientAuth(auth: ClientAuth): void {
  cachedAuth = auth;
  try {
    const raw = JSON.stringify(auth);
    localStorage.setItem(AUTH_KEY, raw);
    lastStoredAuth = raw;
  } catch {
    // 隐私模式忽略持久化，仍保留内存 token
  }
  syncAuthToIdb(auth);
}

/** 清除本地客户端凭证（下次请求会重新注册），同时清掉 SW 的副本。 */
export function clearClientAuth(expectedToken?: string): void {
  // 仅当当前凭证仍是失败请求使用的那个时才清理，避免并发 401 互相覆盖新 token。
  if (expectedToken !== undefined && loadClientAuth()?.token !== expectedToken) return;
  cachedAuth = null;
  try {
    localStorage.removeItem(AUTH_KEY);
    lastStoredAuth = null;
  } catch {
    // ignore
  }
  void kvDelete("clientAuth").catch(() => undefined);
}

export function getClientAuth(): ClientAuth | null {
  return loadClientAuth();
}

interface RequestOptions {
  auth?: boolean;
  /** 在不启用 auth 自动注册的情况下附带指定 Bearer token（用于 401 刷新）。 */
  bearerToken?: string;
  retried?: boolean;
  timeoutMs?: number;
}

async function registerClient(): Promise<ClientAuth> {
  const data = await request<ClientAuth>("POST", "/api/client/register", {}, undefined, { auth: false });
  if (!data || typeof data.clientId !== "string" || typeof data.token !== "string" || !data.clientId || !data.token) {
    throw new ApiClientError("客户端注册响应无效", 500);
  }
  const auth = { clientId: data.clientId, token: data.token };
  saveClientAuth(auth);
  return auth;
}

async function withAuthLock<T>(run: () => Promise<T>): Promise<T> {
  // 不支持 Web Locks 的环境仍使用页内共享的 Promise。
  let entered = false;
  try {
    if (navigator.locks) {
      return await navigator.locks.request(AUTH_KEY, () => {
        entered = true;
        return run();
      });
    }
  } catch (err) {
    if (entered || !(err instanceof DOMException && err.name === "SecurityError")) throw err;
  }
  return run();
}

/** 确保已有服务端签发的客户端 token；首次使用时自动注册。 */
export async function ensureClientAuth(): Promise<ClientAuth> {
  const existing = loadClientAuth();
  if (existing) return existing;
  if (!registerPromise) {
    registerPromise = withAuthLock(async () => loadClientAuth() ?? registerClient()).finally(() => {
      registerPromise = null;
    });
  }
  return registerPromise;
}

async function performRefresh(failedToken: string): Promise<ClientAuth | null> {
  try {
    const data = await request<ClientAuth>("POST", "/api/client/refresh", {}, undefined, {
      auth: false,
      bearerToken: failedToken,
      timeoutMs: 10_000
    });
    if (
      !data ||
      typeof data.clientId !== "string" ||
      typeof data.token !== "string" ||
      !data.clientId ||
      !data.token
    ) {
      throw new ApiClientError("客户端刷新响应无效", 502);
    }
    const auth = { clientId: data.clientId, token: data.token };
    saveClientAuth(auth);
    return auth;
  } catch (err) {
    // 只有刷新接口明确表示凭证失效时才返回 null 让调用方重新注册；
    // 网络错误、超时、429、5xx 等瞬时故障必须抛出并保留原凭证，避免丢失提醒归属。
    if (err instanceof ApiClientError && (err.status === 401 || err.status === 403)) return null;
    throw err;
  }
}

/** 401 时刷新客户端 token（服务端允许过期 token 换取新 token）；瞬时失败抛错，凭证失效返回 null。 */
async function refreshClientAuth(failedToken: string): Promise<ClientAuth | null> {
  // 如果并发请求已经把本地凭证换成新 token，不用再刷新。
  const latest = loadClientAuth();
  if (latest && latest.token !== failedToken) return latest;
  // 同一旧 token 的并发 401 共用一次刷新请求，避免反复消耗共享的 refresh 限流桶。
  const pending = refreshPromises.get(failedToken);
  if (pending) return pending;
  const promise = withAuthLock(async () => {
    const current = loadClientAuth();
    if (current?.token !== failedToken) return current;
    const refreshed = await performRefresh(failedToken);
    if (!refreshed) clearClientAuth(failedToken);
    return refreshed;
  }).finally(() => {
    if (refreshPromises.get(failedToken) === promise) refreshPromises.delete(failedToken);
  });
  refreshPromises.set(failedToken, promise);
  return promise;
}

// 子视图的首批请求早于父组件的 effect，API 与 React 必须从同一个快照启动。
const DEMO_KEY = "chelaile.demo";
let demoEnabled = false;
try {
  demoEnabled = JSON.parse(localStorage.getItem(DEMO_KEY) ?? "false") === true;
} catch {
  // 存储不可用时沿用默认模式。
}

/** 演示模式：所有请求走内置样例数据，不发网络请求。 */
export function setDemoEnabled(on: boolean) {
  demoEnabled = on;
  try {
    localStorage.setItem(DEMO_KEY, JSON.stringify(on));
  } catch {
    // 隐私模式仍能在当前页面切换。
  }
}

export function isDemoEnabled(): boolean {
  return demoEnabled;
}

const later = <T>(value: T): Promise<T> => new Promise((resolve) => window.setTimeout(() => resolve(value), 180));

export async function request<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  params: Record<string, string | number | undefined> = {},
  payload?: unknown,
  options: RequestOptions = {}
): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
  }
  const url = BASE + path + (qs.toString() ? "?" + qs.toString() : "");
  const auth = options.auth ? await ensureClientAuth() : null;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  if (auth) headers.Authorization = `Bearer ${auth.token}`;
  else if (options.bearerToken) headers.Authorization = `Bearer ${options.bearerToken}`;

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      signal: controller.signal
    });
    // 超时定时器要覆盖响应体读取，避免服务端响应头很快但 body 长时间不结束时无限等待。
    text = await res.text();
  } catch (err) {
    if (controller.signal.aborted) throw new ApiClientError("请求超时，请检查网络后重试", 408);
    throw new ApiClientError(err instanceof Error ? "网络请求失败：" + err.message : "网络请求失败", 0);
  } finally {
    window.clearTimeout(timeout);
  }

  // 客户端令牌过期/轮换：优先用原 token 调刷新接口，保留同一 clientId（服务端提醒归属不变）。
  // 只有刷新接口明确返回 401/403 才清理凭证并重新注册；瞬时故障抛错并保留原凭证。
  // 并发 401 时若其他请求已换到新 token，直接重试即可。
  if (options.auth && res.status === 401 && !options.retried) {
    const latest = loadClientAuth();
    if (auth && latest && latest.token === auth.token) {
      await refreshClientAuth(auth.token);
    }
    return request<T>(method, path, params, payload, {
      auth: true,
      retried: true,
      timeoutMs: options.timeoutMs
    });
  }

  let body: Envelope<T>;
  try {
    body = JSON.parse(text) as Envelope<T>;
  } catch {
    throw new ApiClientError("服务返回了非 JSON 内容（" + res.status + "）", res.status);
  }
  if (!res.ok || body.ok === false) throw new ApiClientError(body.error ?? "请求失败", res.status);
  return body.data;
}

async function get<T>(
  path: string,
  params: Record<string, string | number | undefined> = {},
  options: RequestOptions = {}
): Promise<T> {
  return request<T>("GET", path, params, undefined, options);
}

async function post<T>(path: string, payload: unknown, options: RequestOptions = {}): Promise<T> {
  return request<T>("POST", path, {}, payload, options);
}

async function del<T>(
  path: string,
  params: Record<string, string | number | undefined> = {},
  options: RequestOptions = {}
): Promise<T> {
  return request<T>("DELETE", path, params, undefined, options);
}

export interface LocateResult {
  name: string | null;
  city: City | null;
}

export interface PushSubscriptionPayload {
  endpoint: string;
  version?: number;
  keys: { p256dh: string; auth: string };
}

export interface ServerReminderPayload {
  id: string;
  upgradeId?: string;
  ruleVersion?: number;
  lineId: string;
  lineName: string;
  cityId: string;
  direction: number;
  stationName: string;
  nextStationName?: string;
  stationOrder: number;
  advance: number;
  kind: "board" | "alight";
  createdAt: number;
  expiresAt: number;
  status: "active" | "fired" | "expired" | "error";
  lastCheckedAt?: number;
  lastAttemptAt?: number;
  lastError?: string;
  firedAt?: number;
}

export interface CreateReminderPayload {
  expectedId?: string;
  expectedRuleVersion?: number;
  upgradeId?: string;
  subscription: PushSubscriptionPayload;
  lineId: string;
  lineName: string;
  cityId: string;
  direction: number;
  stationName: string;
  nextStationName: string;
  stationOrder: number;
  advance: number;
  kind: "board" | "alight";
  ttlMinutes?: number;
}

export const api = {
  health: () => get<{ status: string; time: string; pushConfigured?: boolean }>("/api/health"),

  cities: () => (demoEnabled ? later(demoCities) : get<City[]>("/api/cities")),

  locate: (lat: number, lng: number) =>
    demoEnabled ? later<LocateResult>({ name: "韶关", city: demoCities[0] }) : get<LocateResult>("/api/locate", { lat, lng }),

  pushVapidPublicKey: () => get<{ publicKey: string; subject: string }>("/api/push/vapid-public-key"),

  pushTest: (subscription: PushSubscriptionPayload) =>
    post<{ delivered: boolean }>("/api/push/test", subscription, { auth: true }),

  listReminders: () =>
    get<{ reminders: ServerReminderPayload[]; ruleVersions?: Record<string, number> }>("/api/reminders", {}, { auth: true }),

  prepareUpgrade: () =>
    post<{ clientId: string; upgradeId: string }>("/api/reminder-upgrades", {}, { auth: true }),

  cancelUpgrade: (id: string) =>
    del<{ clientId: string; removedId?: string; ruleVersion?: number }>("/api/reminder-upgrades/" + encodeURIComponent(id), {}, { auth: true }),

  claimUpgrade: (id: string) =>
    post<{ server: boolean }>("/api/reminder-upgrades/" + encodeURIComponent(id) + "/claim", {}, { auth: true }),

  createReminder: (payload: CreateReminderPayload) =>
    post<{ reminder: ServerReminderPayload }>("/api/reminders", payload, { auth: true }),

  deleteReminder: (id: string) =>
    del<{ removed: boolean; ruleVersion?: number }>("/api/reminders/" + encodeURIComponent(id), {}, { auth: true }),

  refreshSubscription: (payload: { subscription: PushSubscriptionPayload; oldEndpoint?: string }) =>
    post<{ updated: number }>("/api/push/refresh-subscription", payload, { auth: true }),

  searchLines: (cityId: string, q: string, limit = 40) =>
    demoEnabled ? later(demoSearchLines(q)) : get<LineSummary[]>("/api/lines", { cityId, q, limit }),

  lineRoute: (lineId: string, cityId: string) =>
    demoEnabled ? later(demoLineRoute(lineId)) : get<LineRouteData>("/api/line/" + encodeURIComponent(lineId) + "/route", { cityId }),

  lineDetail: (p: {
    lineId: string;
    lineName: string;
    direction: number | string;
    stationName: string;
    nextStationName: string;
    lineNo?: string;
    targetOrder: number | string;
    maxAgeMs?: number;
    cityId: string;
    lat?: number;
    lng?: number;
  }, demo = demoEnabled) =>
    demo
      ? later(demoLineDetail(p.lineId, Number(p.targetOrder)))
      : get<LineDetailData>("/api/line/" + encodeURIComponent(p.lineId) + "/detail", { ...p }),

  nearbyLines: (cityId: string, lat: number, lng: number) =>
    demoEnabled ? later(demoNearLines()) : get<NearLinesData>("/api/nearby/lines", { cityId, lat, lng }),

  nearbyStations: (cityId: string, lat: number, lng: number) =>
    demoEnabled ? later(demoNearStations()) : get<NearStationsData>("/api/nearby/stations", { cityId, lat, lng }),

  stationDetail: (physicalStId: string, name: string, cityId: string) =>
    demoEnabled
      ? later(demoStationDetail(physicalStId, name))
      : get<StationDetailData>("/api/station/" + encodeURIComponent(physicalStId), { name, cityId })
};
