/**
 * 服务端提醒：持久化规则 + 定时轮询线路详情 + Web Push 发送。
 *
 * 流程与 Android ReminderService 一致，只是把轮询放到自己的 VPS 上：
 * 手机后台被 iOS 冻结 / 断网时，服务端依然会按规则检查并推送。
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type { BusInfo } from "@chelaile/protocol";
import { evaluateReminder } from "@chelaile/protocol";
import type {
  PushMessage,
  PushSendResult,
  PushSubscriptionRecord,
  VapidKeys
} from "./webpush.ts";
import { fromBase64Url, generateVapidKeys, isAllowedPushEndpoint } from "./webpush.ts";

export type ReminderKind = "board" | "alight";
export type ReminderStatus = "active" | "fired" | "expired" | "error";

export interface ReminderRecord {
  id: string;
  clientId: string;
  subscription: PushSubscriptionRecord;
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
  status: ReminderStatus;
  lastCheckedAt?: number;
  lastAttemptAt?: number;
  lastError?: string;
  firedAt?: number;
}

export interface ReminderInput {
  clientId: string;
  subscription: PushSubscriptionRecord;
  lineId: string;
  lineName: string;
  cityId: string;
  direction?: number;
  stationName: string;
  nextStationName?: string;
  stationOrder: number;
  advance: number;
  kind: ReminderKind;
  ttlMinutes?: number;
}

export class ReminderValidationError extends Error {}

export const MAX_ACTIVE_PER_CLIENT = 10;
export const MAX_ACTIVE_TOTAL = 200;
const MAX_TTL_MINUTES = 240;
const DEFAULT_TTL_MINUTES = 60;

export interface ReminderStoreOptions {
  /** 全服务全局 active 提醒上限，防止通过不断生成新 clientId 耗尽资源。 */
  maxActiveTotal?: number;
}

function asString(value: unknown, field: string, max = 160): string {
  if (typeof value !== "string") throw new ReminderValidationError(`${field} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) throw new ReminderValidationError(`${field} 不能为空`);
  if (trimmed.length > max) throw new ReminderValidationError(`${field} 过长`);
  return trimmed;
}

function asInt(value: unknown, field: string, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new ReminderValidationError(`${field} 必须是整数`);
  if (n < min || n > max) throw new ReminderValidationError(`${field} 必须在 ${min}–${max} 之间`);
  return n;
}

export function validateSubscription(value: unknown): PushSubscriptionRecord {
  if (!value || typeof value !== "object") throw new ReminderValidationError("subscription 必须是对象");
  const raw = value as Record<string, unknown>;
  const endpoint = asString(raw.endpoint, "subscription.endpoint", 2048);
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ReminderValidationError("subscription.endpoint 格式不正确");
  }
  if (url.protocol !== "https:") throw new ReminderValidationError("subscription.endpoint 必须是 https");
  if (!isAllowedPushEndpoint(endpoint)) {
    throw new ReminderValidationError("subscription.endpoint 不在支持的推送服务白名单内");
  }
  const keys = raw.keys;
  if (!keys || typeof keys !== "object") throw new ReminderValidationError("subscription.keys 必须是对象");
  const k = keys as Record<string, unknown>;
  const p256dh = asString(k.p256dh, "subscription.keys.p256dh", 200);
  const auth = asString(k.auth, "subscription.keys.auth", 200);
  try {
    if (fromBase64Url(p256dh).length !== 65) throw new Error("p256dh");
    if (fromBase64Url(auth).length !== 16) throw new Error("auth");
  } catch {
    throw new ReminderValidationError("push 订阅密钥无效（需要 65 字节 p256dh 与 16 字节 auth）");
  }
  return { endpoint, keys: { p256dh, auth } };
}

export function validateReminderInput(value: unknown, options: { clientId?: string } = {}): ReminderInput {
  if (!value || typeof value !== "object") throw new ReminderValidationError("请求体必须是对象");
  const raw = value as Record<string, unknown>;
  const kind = raw.kind === "alight" ? "alight" : raw.kind === "board" ? "board" : null;
  if (!kind) throw new ReminderValidationError("kind 必须是 board 或 alight");
  const subscription = validateSubscription(raw.subscription);
  const ttlRaw = raw.ttlMinutes === undefined ? DEFAULT_TTL_MINUTES : Number(raw.ttlMinutes);
  const ttlMinutes = Number.isFinite(ttlRaw)
    ? Math.min(MAX_TTL_MINUTES, Math.max(1, Math.round(ttlRaw)))
    : DEFAULT_TTL_MINUTES;
  return {
    clientId: options.clientId !== undefined ? asString(options.clientId, "clientId", 100) : asString(raw.clientId, "clientId", 100),
    subscription,
    lineId: asString(raw.lineId, "lineId", 100),
    lineName: asString(raw.lineName, "lineName", 100),
    cityId: asString(raw.cityId, "cityId", 50),
    direction: asInt(raw.direction ?? 0, "direction", 0, 1),
    stationName: asString(raw.stationName, "stationName", 100),
    nextStationName: typeof raw.nextStationName === "string" ? raw.nextStationName.slice(0, 100) : "",
    stationOrder: asInt(raw.stationOrder, "stationOrder", 1, 999),
    advance: asInt(raw.advance, "advance", 0, 20),
    kind,
    ttlMinutes
  };
}

export class ReminderStore {
  readonly filePath: string;
  readonly maxActiveTotal: number;
  reminders: ReminderRecord[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string, options: ReminderStoreOptions = {}) {
    this.filePath = filePath;
    const configured = options.maxActiveTotal ?? MAX_ACTIVE_TOTAL;
    this.maxActiveTotal = Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : MAX_ACTIVE_TOTAL;
  }

  async load(): Promise<void> {
    try {
      const text = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(text) as unknown;
      const list =
        parsed && typeof parsed === "object" && Array.isArray((parsed as { reminders?: unknown }).reminders)
          ? ((parsed as { reminders: unknown[] }).reminders as ReminderRecord[])
          : [];
      const now = Date.now();
      this.reminders = list.filter(
        (r) =>
          r &&
          typeof r === "object" &&
          typeof r.id === "string" &&
          typeof r.clientId === "string" &&
          r.subscription &&
          typeof r.subscription.endpoint === "string" &&
          Number.isFinite(r.stationOrder) &&
          Number.isFinite(r.expiresAt) &&
          (r.status === "active" || r.status === "fired" || r.status === "expired" || r.status === "error") &&
          r.expiresAt > now - 24 * 3600 * 1000
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      this.reminders = [];
    }
  }

  save(): Promise<void> {
    const snapshot = JSON.stringify({ version: 1, reminders: this.reminders }, null, 2);
    const target = this.filePath;
    const next = this.writeChain.then(async () => {
      await mkdir(dirname(target), { recursive: true });
      const tmp = target + ".tmp";
      await writeFile(tmp, snapshot, { encoding: "utf8", mode: 0o600 });
      await rename(tmp, target);
    });
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  add(input: ReminderInput, now: number = Date.now()): ReminderRecord {
    // 同一设备对同一线路同一站同一规则的重复创建视为"更新"，避免重复推送。
    const existing = this.reminders.find(
      (r) =>
        r.clientId === input.clientId &&
        r.status === "active" &&
        r.lineId === input.lineId &&
        r.direction === (input.direction ?? 0) &&
        r.stationOrder === input.stationOrder &&
        r.kind === input.kind &&
        r.advance === input.advance
    );
    if (existing) {
      existing.subscription = input.subscription;
      existing.lineName = input.lineName;
      existing.cityId = input.cityId;
      existing.stationName = input.stationName;
      existing.nextStationName = input.nextStationName ?? "";
      existing.expiresAt = now + (input.ttlMinutes ?? DEFAULT_TTL_MINUTES) * 60_000;
      existing.lastCheckedAt = undefined;
      existing.lastAttemptAt = undefined;
      existing.lastError = undefined;
      return existing;
    }
    const activeForClient = this.reminders.filter((r) => r.clientId === input.clientId && r.status === "active");
    if (activeForClient.length >= MAX_ACTIVE_PER_CLIENT) {
      throw new ReminderValidationError(`每个设备最多同时保留 ${MAX_ACTIVE_PER_CLIENT} 条进行中的提醒`);
    }
    const activeTotal = this.reminders.reduce((count, r) => count + (r.status === "active" ? 1 : 0), 0);
    if (activeTotal >= this.maxActiveTotal) {
      throw new ReminderValidationError("服务当前提醒数量已达上限，请稍后再试");
    }
    const record: ReminderRecord = {
      id: randomBytes(9).toString("hex"),
      clientId: input.clientId,
      subscription: input.subscription,
      lineId: input.lineId,
      lineName: input.lineName,
      cityId: input.cityId,
      direction: input.direction ?? 0,
      stationName: input.stationName,
      nextStationName: input.nextStationName ?? "",
      stationOrder: input.stationOrder,
      advance: input.advance,
      kind: input.kind,
      createdAt: now,
      expiresAt: now + (input.ttlMinutes ?? DEFAULT_TTL_MINUTES) * 60_000,
      status: "active"
    };
    this.reminders.push(record);
    return record;
  }

  /** 返回是否真的删除了。 */
  remove(id: string, clientId: string): boolean {
    const index = this.reminders.findIndex((r) => r.id === id && r.clientId === clientId);
    if (index < 0) return false;
    this.reminders.splice(index, 1);
    return true;
  }

  listForClient(clientId: string): ReminderRecord[] {
    return this.reminders
      .filter((r) => r.clientId === clientId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 浏览器推送订阅轮换后，更新该客户端所有提醒的订阅；返回更新数量。 */
  updateSubscription(clientId: string, subscription: PushSubscriptionRecord, oldEndpoint?: string): number {
    let updated = 0;
    for (const r of this.reminders) {
      if (r.clientId !== clientId) continue;
      if (oldEndpoint && r.subscription.endpoint !== oldEndpoint) continue;
      r.subscription = subscription;
      if (r.status === "error") {
        r.status = "active";
        r.lastError = undefined;
      }
      updated += 1;
    }
    return updated;
  }

  /** 清理过期 24 小时以上的非 active 记录。返回是否有任何改动（含仅状态变化）。 */
  prune(now: number = Date.now()): boolean {
    let changed = false;
    const next: ReminderRecord[] = [];
    for (const r of this.reminders) {
      if (r.status === "active" && r.expiresAt <= now) {
        r.status = "expired";
        if (r.lastError === undefined) r.lastError = "提醒已过期";
        changed = true;
      }
      if (r.expiresAt > now - 24 * 3600 * 1000) {
        next.push(r);
      } else {
        changed = true;
      }
    }
    if (next.length !== this.reminders.length) changed = true;
    this.reminders = next;
    return changed;
  }
}

export interface ReminderEngineDeps {
  store: ReminderStore;
  check: (record: ReminderRecord) => Promise<BusInfo[]>;
  send: (subscription: PushSubscriptionRecord, message: PushMessage) => Promise<PushSendResult>;
  now?: () => number;
  /** 已触发但发送失败时的重试间隔 */
  retryMs?: number;
  log?: (message: string) => void;
}

function reminderPageUrl(record: ReminderRecord): string {
  const q = new URLSearchParams({
    name: record.lineName,
    start: record.stationName,
    cityId: record.cityId
  });
  return `/#/line/${encodeURIComponent(record.lineId)}?${q.toString()}`;
}

function evalTitle(record: ReminderRecord): string {
  const alight = record.kind === "alight";
  return record.lineName + (alight ? " 下车提醒" : " 到站提醒");
}

export class ReminderEngine {
  private readonly deps: ReminderEngineDeps;
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;

  constructor(deps: ReminderEngineDeps) {
    this.deps = deps;
  }

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 执行一轮检查（测试可直接调用）。 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    const now = (this.deps.now ?? Date.now)();
    let dirty = this.deps.store.prune(now);
    try {
      const active = this.deps.store.reminders.filter((r) => r.status === "active");
      for (const record of active) {
        const changed = await this.processOne(record, now);
        dirty = dirty || changed;
      }
    } finally {
      if (dirty) await this.deps.store.save().catch((err) => this.log(`保存提醒失败：${String(err)}`));
      this.ticking = false;
    }
  }

  private async processOne(record: ReminderRecord, now: number): Promise<boolean> {
    let dirty = false;
    record.lastCheckedAt = now;
    dirty = true;
    const retryMs = this.deps.retryMs ?? 60_000;
    if (record.lastAttemptAt !== undefined && now - record.lastAttemptAt < retryMs) {
      return dirty;
    }
    let buses: BusInfo[];
    try {
      buses = await this.deps.check(record);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (record.lastError !== message) {
        record.lastError = message;
        dirty = true;
      }
      return dirty;
    }
    const evaluation = evaluateReminder(buses, {
      lineName: record.lineName,
      stationName: record.stationName,
      stationOrder: record.stationOrder,
      advance: record.advance,
      kind: record.kind
    });
    if (!evaluation.fire) {
      if (record.lastError) {
        record.lastError = undefined;
        dirty = true;
      }
      return dirty;
    }

    record.lastAttemptAt = now;
    const message: PushMessage = {
      title: evaluation.title ?? evalTitle(record),
      body: evaluation.body ?? "",
      url: reminderPageUrl(record),
      tag: `chelaile-reminder-${record.id}`
    };
    const result = await this.deps.send(record.subscription, message);
    if (result.ok) {
      record.status = "fired";
      record.firedAt = now;
      record.lastError = undefined;
      this.log(`提醒已触发：${record.id} ${record.lineName} ${record.stationName}`);
    } else if (result.gone) {
      record.status = "expired";
      record.lastError = `订阅已失效：${result.error ?? result.status}`;
      this.log(`推送订阅已失效，停止提醒：${record.id}`);
    } else {
      record.lastError = result.error ?? `推送失败（${result.status}）`;
      this.log(`推送失败（稍后重试）：${record.id} ${record.lastError}`);
    }
    return true;
  }

  private log(message: string): void {
    if (this.deps.log) this.deps.log(message);
  }
}

/** 读取或生成 VAPID 密钥（环境变量优先，其次持久化文件）。 */
export async function loadOrCreateVapid(
  filePath: string,
  env: Record<string, string | undefined> = process.env
): Promise<VapidKeys> {
  const subject = env.VAPID_SUBJECT?.trim() || "https://github.com/Lumorian/chelaile-open";
  const envPub = env.VAPID_PUBLIC_KEY?.trim();
  const envPriv = env.VAPID_PRIVATE_KEY?.trim();
  if (Boolean(envPub) !== Boolean(envPriv)) {
    throw new Error("VAPID_PUBLIC_KEY 与 VAPID_PRIVATE_KEY 必须同时配置，不能只配置其中一个");
  }
  if (envPub && envPriv) {
    validateVapidPair({ publicKey: envPub, privateKey: envPriv, subject });
    return { publicKey: envPub, privateKey: envPriv, subject };
  }
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    const pub = typeof parsed.publicKey === "string" ? parsed.publicKey : "";
    const priv = typeof parsed.privateKey === "string" ? parsed.privateKey : "";
    if (pub && priv) {
      const keys = { publicKey: pub, privateKey: priv, subject };
      validateVapidPair(keys);
      return keys;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const generated = generateVapidKeys();
  const keys = { ...generated, subject };
  validateVapidPair(keys);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify({ ...keys, subject }, null, 2), { encoding: "utf8", mode: 0o600 });
  return keys;
}

function validateVapidPair(keys: VapidKeys): void {
  if (fromBase64Url(keys.publicKey).length !== 65) throw new Error("VAPID 公钥必须是 65 字节未压缩 P-256 公钥");
  if (fromBase64Url(keys.privateKey).length !== 32) throw new Error("VAPID 私钥必须是 32 字节");
}
