/**
 * Web Push / PWA 辅助：
 * - Service Worker 注册与能力检测（iOS 需要 16.4+ 且从主屏幕独立窗口打开）
 * - 订阅推送（VAPID）、发送测试通知
 * - 安装到主屏幕提示的捕获与调用
 * - 提醒规则与状态的文案
 */
import { api, ensureClientAuth, type ClientAuth, type PushSubscriptionPayload, type ServerReminderPayload } from "./api.ts";
import { kvGet, kvSet, kvUpdate, nextPushVersion } from "./pwaDb.ts";
import type { ReminderKind } from "../../../packages/protocol/src/index.ts";

/** 环境/权限类的推送不可用；与网络、服务端请求失败区分开，后者不应降级为本地提醒。 */
export class PushFallbackError extends Error {
  readonly code: "unsupported" | "permission";
  constructor(message: string, code: "unsupported" | "permission") {
    super(message);
    this.name = "PushFallbackError";
    this.code = code;
  }
}

export interface PushEnvironment {
  isIOS: boolean;
  isStandalone: boolean;
  isSecure: boolean;
  hasSW: boolean;
  hasPush: boolean;
  hasNotification: boolean;
  permission: NotificationPermission | "unsupported";
  supported: boolean;
  reason: string | null;
}

export function getPushEnvironment(): PushEnvironment {
  if (typeof window === "undefined") {
    return {
      isIOS: false,
      isStandalone: false,
      isSecure: false,
      hasSW: false,
      hasPush: false,
      hasNotification: false,
      permission: "unsupported",
      supported: false,
      reason: "非浏览器环境"
    };
  }
  const nav = navigator as Navigator & { standalone?: boolean };
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isStandalone =
    (typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches) ||
    nav.standalone === true;
  const isSecure = window.isSecureContext;
  const hasSW = "serviceWorker" in navigator;
  const hasPush = "PushManager" in window;
  const hasNotification = "Notification" in window;
  const permission: NotificationPermission | "unsupported" = hasNotification ? Notification.permission : "unsupported";

  let reason: string | null = null;
  if (!isSecure) reason = "需要 HTTPS（localhost 除外）";
  else if (!hasNotification) reason = "浏览器不支持系统通知";
  else if (!hasSW || !hasPush) reason = "浏览器不支持 Web Push";
  else if (isIOS && !isStandalone) reason = "iPhone / iPad 需先添加到主屏幕，并从主屏幕图标打开";

  return { isIOS, isStandalone, isSecure, hasSW, hasPush, hasNotification, permission, supported: reason === null, reason };
}

/**
 * 把客户端 token 与 VAPID 公钥写入 IndexedDB，供 Service Worker 在页面未打开时
 * 响应 pushsubscriptionchange、自行重新订阅并通知服务端更新端点。
 */
export async function saveSwContext(auth: ClientAuth, vapidPublicKey: string): Promise<void> {
  await Promise.all([kvSet("clientAuth", auth), kvSet("vapidPublicKey", vapidPublicKey)]);
}

let swRegisterPromise: Promise<ServiceWorkerRegistration | null> | null = null;

// register 成功只代表开始安装，预缓存失败时 ready 可能永远不返回。
async function waitForActiveWorker(reg: ServiceWorkerRegistration): Promise<ServiceWorkerRegistration> {
  const installing = reg.installing;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onChange: (() => void) | undefined;
  try {
    const failure = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Service Worker 启动超时")), 10_000);
      onChange = () => {
        if (!reg.active && installing?.state === "redundant") reject(new Error("Service Worker 安装失败"));
      };
      installing?.addEventListener("statechange", onChange);
      onChange();
    });
    return await Promise.race([navigator.serviceWorker.ready, failure]);
  } finally {
    clearTimeout(timer);
    if (onChange) installing?.removeEventListener("statechange", onChange);
  }
}

/** 注册 Service Worker（同源 /sw.js，作用域 /），只缓存成功激活的注册。 */
export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (swRegisterPromise) return swRegisterPromise;
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !window.isSecureContext) {
    swRegisterPromise = Promise.resolve(null);
    return swRegisterPromise;
  }
  swRegisterPromise = navigator.serviceWorker
    .register("/sw.js", { scope: "/" })
    .then((reg) => {
      // 有新版本时提示等待中的 worker 立即接管
      if (reg.waiting) reg.waiting.postMessage({ type: "SKIP_WAITING" });
      reg.addEventListener("updatefound", () => {
        const next = reg.installing;
        if (!next) return;
        next.addEventListener("statechange", () => {
          if (next.state === "installed" && navigator.serviceWorker.controller) {
            next.postMessage({ type: "SKIP_WAITING" });
          }
        });
      });
      return waitForActiveWorker(reg);
    })
    .catch((err) => {
      console.warn("Service Worker 注册失败", err);
      // 失败不永久缓存，下次用户操作仍可重试注册。
      swRegisterPromise = null;
      return null;
    });
  return swRegisterPromise;
}

function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function urlBase64ToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function subscriptionToPayload(subscription: PushSubscription): PushSubscriptionPayload {
  const json = subscription.toJSON();
  const endpoint = json.endpoint ?? subscription.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!endpoint || !p256dh || !auth) throw new Error("浏览器没有返回完整的推送订阅信息");
  return { endpoint, keys: { p256dh, auth } };
}

function sameSubscriptionPayload(a: PushSubscriptionPayload, b: PushSubscriptionPayload): boolean {
  return a.endpoint === b.endpoint && a.keys.p256dh === b.keys.p256dh && a.keys.auth === b.keys.auth;
}

const PENDING_REFRESH_KEY = "pendingPushRefresh";
const LAST_SUBSCRIPTION_KEY = "lastPushSubscription";

interface PendingRefresh {
  /** 退订前先写旧端点。新订阅尚未取得时，SW 不应发出同步请求。 */
  waitingVersion?: number;
  subscription?: PushSubscriptionPayload;
  oldEndpoint?: string;
  oldEndpoints?: string[];
}

function previousEndpoints(pending: PendingRefresh) {
  return pending.oldEndpoints ?? (pending.oldEndpoint ? [pending.oldEndpoint] : []);
}

function pendingVersion(pending: PendingRefresh) {
  return pending.waitingVersion ?? pending.subscription?.version ?? 0;
}

// A→B 的同步可能已提交但丢失响应。再次换钥时，A 和 B 都要迁移到 C。
function migrationSources(pending: PendingRefresh | undefined, endpoint?: string) {
  if (!pending) return endpoint ? { oldEndpoint: endpoint } : {};
  const previous = previousEndpoints(pending);
  if (!previous.length) return {}; // 沿用按客户端同步全部规则的任务
  const sources = new Set(previous);
  if (pending.subscription) sources.add(pending.subscription.endpoint);
  if (endpoint) sources.add(endpoint);
  return { oldEndpoints: [...sources] };
}

function matchesPending(pending: PendingRefresh | undefined, subscription: PushSubscriptionPayload) {
  const saved = pending?.subscription;
  return saved?.endpoint === subscription.endpoint && saved.keys.p256dh === subscription.keys.p256dh &&
    saved.keys.auth === subscription.keys.auth && (saved.version ?? 0) <= (subscription.version ?? 0);
}

async function stageReplacement(oldEndpoint: string | undefined, version: number | undefined) {
  if (!version) throw new Error("无法保存旧订阅，请检查浏览器存储权限后重试");
  const pending = await kvUpdate<PendingRefresh>(PENDING_REFRESH_KEY, (prev) => {
    if (prev && pendingVersion(prev) > version) return prev;
    return { waitingVersion: version, ...migrationSources(prev, oldEndpoint) };
  });
  if (pending?.waitingVersion !== version) throw new Error("推送订阅正在更新，请重试");
}

async function syncReplacement(subscription: PushSubscriptionPayload, reg: ServiceWorkerRegistration) {
  const version = subscription.version;
  if (!version) return;
  let ready = false;
  const pending = await kvUpdate<PendingRefresh>(PENDING_REFRESH_KEY, (prev) => {
    if (!prev || pendingVersion(prev) > version || matchesPending(prev, subscription)) return prev;
    ready = true;
    return { subscription, ...migrationSources(prev) };
  });
  if (!pending || !matchesPending(pending, subscription)) return;
  const endpoints = previousEndpoints(pending);
  try {
    for (const oldEndpoint of endpoints.length ? endpoints : [undefined]) {
      await api.refreshSubscription({ subscription, oldEndpoint });
    }
  } catch (err) {
    // 只在任务首次就绪时唤醒 SW，避免页面与 SW 在离线时互相触发重试。
    if (ready) reg.active?.postMessage({ type: "RETRY_PUSH_REFRESH" });
    throw err;
  }
  await kvUpdate<PendingRefresh>(PENDING_REFRESH_KEY, (current) =>
    current && matchesPending(current, subscription) && pendingVersion(current) === pendingVersion(pending) &&
    JSON.stringify(previousEndpoints(current)) === JSON.stringify(endpoints) ? undefined : current)
    .catch(() => undefined);
}

/**
 * 申请通知权限并拿到当前浏览器对该 VAPID 公钥的推送订阅。
 * 必须由用户点击触发（iOS 要求用户手势）。
 */
export async function ensurePushSubscription(): Promise<PushSubscriptionPayload> {
  const env = getPushEnvironment();
  if (!env.supported) throw new PushFallbackError(env.reason ?? "当前环境不支持 Web Push", "unsupported");
  if (Notification.permission !== "granted") {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      throw new PushFallbackError(
        permission === "denied" ? "通知权限被拒绝，请在浏览器/系统设置中开启" : "未授予通知权限",
        "permission"
      );
    }
  }
  const reg = await registerServiceWorker();
  if (!reg) throw new Error("Service Worker 启动失败，请检查网络和浏览器存储权限后重试");
  const { publicKey } = await api.pushVapidPublicKey();
  // SW 无页面上下文时也需要 token 与 VAPID 公钥来恢复订阅。
  try {
    const auth = await ensureClientAuth();
    await saveSwContext(auth, publicKey);
  } catch (err) {
    console.warn("保存 Service Worker 推送上下文失败", err);
  }
  // 先取版本再读取订阅，避免旧快照在异步等待后拿到比新轮换更大的版本。
  const version = await nextPushVersion().catch(() => undefined);
  const last = await kvGet<PushSubscriptionPayload>(LAST_SUBSCRIPTION_KEY).catch(() => undefined);
  let subscription = await reg.pushManager.getSubscription();
  let lostSubscription = false;
  if (subscription) {
    const currentKey = subscription.options.applicationServerKey
      ? arrayBufferToBase64Url(subscription.options.applicationServerKey)
      : "";
    // 服务端 VAPID 密钥变了：旧订阅无法再推送，需要重新订阅
    if (currentKey && currentKey !== publicKey) {
      await stageReplacement(subscription.endpoint, version);
      await subscription.unsubscribe();
      subscription = null;
    }
  } else {
    lostSubscription = true;
  }
  if (!subscription) {
    if (lostSubscription && version) {
      // 浏览器订阅在页面打开期间丢失：退订事件不会到达页面，先保存旧端点/迁移任务再重订阅。
      await stageReplacement(last?.endpoint, version);
    }
    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey)
    });
  }
  const payload = { ...subscriptionToPayload(subscription), version };
  // 浏览器可能未派发 pushsubscriptionchange 就换到新订阅：覆盖缓存前按端点与两项密钥
  // 发现变化并登记旧端点，让现有提醒也迁移到新订阅；同步失败时保留待同步任务。
  if (version && last && !sameSubscriptionPayload(last, payload)) {
    await stageReplacement(last.endpoint, version);
  }
  await kvSet(LAST_SUBSCRIPTION_KEY, payload).catch(() => undefined);
  await syncReplacement(payload, reg);
  return payload;
}

/** 开启推送订阅并让服务端发一条测试通知。 */
export async function enablePushAndTest(): Promise<{ ok: boolean; message: string }> {
  try {
    const subscription = await ensurePushSubscription();
    // VAPID 轮换或重新订阅后，把现有服务端提醒迁移到当前 endpoint，再做测试推送。
    await api.refreshSubscription({ subscription });
    await api.pushTest(subscription);
    return { ok: true, message: "测试通知已发送，请留意系统通知栏" };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "推送测试失败" };
  }
}

/** 打开页面时尝试同步一次通知权限状态（某些浏览器支持读取权限）。 */
export function readNotificationPermission(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission;
}

// ---------- 安装到主屏幕（beforeinstallprompt） ----------
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstallPrompt = event as BeforeInstallPromptEvent;
    window.dispatchEvent(new Event("chelaile:installprompt"));
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    window.dispatchEvent(new Event("chelaile:installprompt"));
  });
}

export function hasInstallPrompt(): boolean {
  return deferredInstallPrompt !== null;
}

export async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  const event = deferredInstallPrompt;
  if (!event) return "unavailable";
  try {
    await event.prompt();
    const choice = await event.userChoice;
    deferredInstallPrompt = null;
    window.dispatchEvent(new Event("chelaile:installprompt"));
    return choice.outcome;
  } catch {
    return "unavailable";
  }
}

// ---------- 提醒相关文案 ----------
export function reminderRuleText(rule: { kind: ReminderKind; advance: number }): string {
  if (rule.kind === "alight") {
    return rule.advance <= 0 ? "到站时提醒下车" : `提前 ${rule.advance} 站提醒下车`;
  }
  return rule.advance <= 0 ? "车辆到站时提醒" : `提前 ${rule.advance} 站提醒到站`;
}

export function reminderStatusText(status: ReminderStatus): string {
  switch (status) {
    case "active":
      return "进行中";
    case "fired":
      return "已触发";
    case "expired":
      return "已过期";
    case "error":
      return "异常";
  }
}

export type ReminderStatus = "active" | "fired" | "expired" | "error";

export function reminderUrlFor(record: {
  lineId: string;
  lineName: string;
  stationName: string;
  cityId: string;
}): string {
  const q = new URLSearchParams({
    name: record.lineName,
    start: record.stationName,
    cityId: record.cityId
  });
  return `/#/line/${encodeURIComponent(record.lineId)}?${q.toString()}`;
}

export function isServerReminder(r: ServerReminderPayload): boolean {
  return !r.id.startsWith("local-");
}
