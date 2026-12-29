/**
 * 服务端提醒：持久化规则 + 定时轮询线路详情 + Web Push 发送。
 *
 * 流程与 Android ReminderService 一致，只是把轮询放到自己的 VPS 上：
 * 手机后台被 iOS 冻结 / 断网时，服务端依然会按规则检查并推送。
 */
import { createPublicKey, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { BusInfo } from "@chelaile/protocol";
import { PollQueue } from "../../protocol/src/pollQueue.ts";
import { HttpError } from "../../protocol/src/http.ts";
import { evaluateReminder } from "@chelaile/protocol";
import type {
  PushMessage,
  PushSendResult,
  PushSubscriptionRecord,
  VapidKeys
} from "./webpush.ts";
import { fromBase64Url, generateVapidKeys, isAllowedPushEndpoint, validateVapidKeys } from "./webpush.ts";
import { publishFileExclusive } from "./atomic.ts";

export type ReminderKind = "board" | "alight";
export type ReminderStatus = "active" | "fired" | "expired" | "error";

export interface ReminderRecord {
  id: string;
  /** 仅对应本次本地升级，重设同一规则后旧操作不能再删除它。 */
  upgradeId?: string;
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
  ruleVersion?: number;
  lastCheckedAt?: number;
  lastAttemptAt?: number;
  lastError?: string;
  firedAt?: number;
  pendingDelivery?: { triggeredAt: number; message: PushMessage };
}

export interface ReminderInput {
  expectedId?: string;
  expectedRuleVersion?: number;
  upgradeId?: string;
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
export class ReminderConflictError extends Error {}

export const MAX_ACTIVE_PER_CLIENT = 10;
export const MAX_ACTIVE_TOTAL = 200;
export const MAX_TOTAL_RECORDS = 2000;
const MAX_RECORDS_PER_CLIENT = 100;
const MAX_TTL_MINUTES = 240;
const DEFAULT_TTL_MINUTES = 60;

export interface ReminderStoreOptions {
  /** 全服务全局 active 提醒上限，防止通过不断生成新 clientId 耗尽资源。 */
  maxActiveTotal?: number;
  /** 含已触发/过期/失败记录在内的总存储上限。 */
  maxTotalRecords?: number;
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
    const pub = fromBase64Url(p256dh);
    if (pub.length !== 65 || pub[0] !== 0x04) throw new Error("p256dh");
    createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: pub.subarray(1, 33).toString("base64url"),
        y: pub.subarray(33, 65).toString("base64url")
      },
      format: "jwk"
    });
    if (fromBase64Url(auth).length !== 16) throw new Error("auth");
  } catch {
    throw new ReminderValidationError("push 订阅密钥无效（需要 65 字节 P-256 p256dh 与 16 字节 auth）");
  }
  const subscription: PushSubscriptionRecord = { endpoint, keys: { p256dh, auth } };
  if (raw.version !== undefined) {
    if (typeof raw.version !== "number" || !Number.isSafeInteger(raw.version) || raw.version < 1) {
      throw new ReminderValidationError("subscription.version 必须为正整数");
    }
    subscription.version = raw.version;
  }
  return subscription;
}

export function validateReminderInput(value: unknown, options: { clientId?: string } = {}): ReminderInput {
  if (!value || typeof value !== "object") throw new ReminderValidationError("请求体必须是对象");
  const raw = value as Record<string, unknown>;
  const kind = raw.kind === "alight" ? "alight" : raw.kind === "board" ? "board" : null;
  if (!kind) throw new ReminderValidationError("kind 必须是 board 或 alight");
  const subscription = validateSubscription(raw.subscription);
  const ttlMissing = raw.ttlMinutes === undefined || raw.ttlMinutes === null || raw.ttlMinutes === "" || raw.ttlMinutes === false;
  const ttlRaw = ttlMissing ? DEFAULT_TTL_MINUTES : Number(raw.ttlMinutes);
  const ttlMinutes = ttlMissing || !Number.isFinite(ttlRaw)
    ? DEFAULT_TTL_MINUTES
    : Math.min(MAX_TTL_MINUTES, Math.max(1, Math.round(ttlRaw)));
  const stationOrder = asInt(raw.stationOrder, "stationOrder", 1, 999);
  const advanceMin = kind === "alight" ? 1 : 0;
  const advance = asInt(raw.advance, "advance", advanceMin, Math.min(20, stationOrder));
  return {
    expectedId: raw.expectedId === undefined ? undefined : asString(raw.expectedId, "expectedId", 100),
    expectedRuleVersion: raw.expectedRuleVersion === undefined
      ? undefined
      : asInt(raw.expectedRuleVersion, "expectedRuleVersion", 0, Number.MAX_SAFE_INTEGER),
    upgradeId: raw.upgradeId === undefined ? undefined : asString(raw.upgradeId, "upgradeId", 100),
    clientId: options.clientId !== undefined ? asString(options.clientId, "clientId", 100) : asString(raw.clientId, "clientId", 100),
    subscription,
    lineId: asString(raw.lineId, "lineId", 100),
    lineName: asString(raw.lineName, "lineName", 100),
    cityId: asString(raw.cityId, "cityId", 50),
    direction: asInt(raw.direction ?? 0, "direction", 0, 1),
    stationName: asString(raw.stationName, "stationName", 100),
    nextStationName: typeof raw.nextStationName === "string" ? raw.nextStationName.slice(0, 100) : "",
    stationOrder,
    advance,
    kind,
    ttlMinutes
  };
}

function sameSubscription(a: PushSubscriptionRecord, b: PushSubscriptionRecord): boolean {
  return a.endpoint === b.endpoint && a.keys.p256dh === b.keys.p256dh && a.keys.auth === b.keys.auth;
}

// 旧客户端的无版本快照只允许更新尚未启用版本号的记录。
function canReplaceSubscription(current: PushSubscriptionRecord, next: PushSubscriptionRecord): boolean {
  if (current.version === undefined) return true;
  if (next.version === undefined) return false;
  if (current.version !== next.version) return next.version > current.version;
  // 同一请求可能在写盘失败或响应丢失后重试。
  return sameSubscription(current, next);
}

interface ClientSubscription {
  subscription: PushSubscriptionRecord;
  savedAt: number;
}

const SUBSCRIPTION_RETENTION_MS = 24 * 3600 * 1000;
const UPGRADE_TTL_MS = 120_000;

export class ReminderStore {
  readonly filePath: string;
  readonly maxActiveTotal: number;
  readonly maxTotalRecords: number;
  reminders: ReminderRecord[] = [];
  private subscriptions = new Map<string, ClientSubscription>();
  /** 按客户端 + 规则记录单调递增版本；删除后保留一段时间以拒绝迟到的创建请求。 */
  ruleVersions = new Map<string, { version: number; updatedAt: number }>();
  private upgrades = new Map<string, { clientId: string; expiresAt: number }>();
  private writeChain: Promise<void> = Promise.resolve();
  private queuedWrite?: Promise<void>;

  constructor(filePath: string, options: ReminderStoreOptions = {}) {
    this.filePath = filePath;
    const configured = options.maxActiveTotal ?? MAX_ACTIVE_TOTAL;
    this.maxActiveTotal = Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : MAX_ACTIVE_TOTAL;
    const configuredTotal = options.maxTotalRecords ?? MAX_TOTAL_RECORDS;
    this.maxTotalRecords = Number.isFinite(configuredTotal) && configuredTotal >= 1 ? Math.floor(configuredTotal) : MAX_TOTAL_RECORDS;
  }

  private static ruleKey(rule: {
    cityId: string;
    lineId: string;
    direction?: number;
    stationOrder: number;
    kind: ReminderKind;
    advance: number;
  }): string {
    return JSON.stringify([rule.cityId, rule.lineId, rule.direction ?? 0, rule.stationOrder, rule.kind, rule.advance]);
  }

  private ruleStateKey(clientId: string, rule: Parameters<typeof ReminderStore.ruleKey>[0]): string {
    return clientId + "\u0000" + ReminderStore.ruleKey(rule);
  }

  private currentRuleVersion(clientId: string, rule: Parameters<typeof ReminderStore.ruleKey>[0]): number {
    return this.ruleVersions.get(this.ruleStateKey(clientId, rule))?.version ?? 0;
  }

  private touchRule(
    clientId: string,
    rule: Parameters<typeof ReminderStore.ruleKey>[0],
    now: number,
    minimum = 0
  ): number {
    const key = this.ruleStateKey(clientId, rule);
    const version = Math.max(this.ruleVersions.get(key)?.version ?? 0, minimum) + 1;
    this.ruleVersions.set(key, { version, updatedAt: now });
    return version;
  }

  ruleVersionFor(clientId: string, rule: Parameters<typeof ReminderStore.ruleKey>[0] & { ruleVersion?: number }): number {
    return Math.max(this.currentRuleVersion(clientId, rule), rule.ruleVersion ?? 0);
  }

  /** 返回该客户端所有规则（含已删除的墓碑）当前版本，供页面在写操作中校验。 */
  ruleVersionsForClient(clientId: string): Record<string, number> {
    const result: Record<string, number> = {};
    const prefix = clientId + "\u0000";
    for (const [key, entry] of this.ruleVersions) {
      if (key.startsWith(prefix)) result[key.slice(prefix.length)] = entry.version;
    }
    return result;
  }

  async load(): Promise<void> {
    this.upgrades.clear();
    try {
      const text = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(text) as { reminders?: ReminderRecord[]; subscriptions?: Record<string, ClientSubscription> };
      const rawVersions = (parsed as { ruleVersions?: Record<string, unknown> })?.ruleVersions;
      const list = Array.isArray(parsed?.reminders) ? parsed.reminders : [];
      const now = Date.now();
      this.subscriptions = new Map(Object.entries(parsed?.subscriptions ?? {})
        .filter(([, entry]) => entry?.savedAt > now - SUBSCRIPTION_RETENTION_MS &&
          entry.subscription?.version !== undefined && typeof entry.subscription.endpoint === "string")
        .slice(-this.maxTotalRecords));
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
      const versions = new Map<string, { version: number; updatedAt: number }>();
      if (rawVersions && typeof rawVersions === "object") {
        for (const [key, raw] of Object.entries(rawVersions)) {
          const entry = raw as { version?: unknown; updatedAt?: unknown } | number;
          const version = typeof entry === "number" ? entry : entry?.version;
          const updatedAt = typeof entry === "number" ? now : entry?.updatedAt;
          if (
            typeof version === "number" && Number.isSafeInteger(version) && version >= 0 &&
            typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt > now - SUBSCRIPTION_RETENTION_MS
          ) {
            versions.set(key, { version, updatedAt });
          }
        }
      }
      for (const r of this.reminders) {
        const key = this.ruleStateKey(r.clientId, r);
        const version = Math.max(versions.get(key)?.version ?? 0, Number.isFinite(r.ruleVersion) ? r.ruleVersion! : 0);
        versions.set(key, { version, updatedAt: now });
      }
      this.ruleVersions = versions;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      this.reminders = [];
      this.subscriptions.clear();
      this.ruleVersions.clear();
    }
  }

  /** HTTP 写操作与轮询保存共用同一写队列。仅在原子替换成功后发布草稿。 */
  async commit<T>(edit: (draft: ReminderStore) => T): Promise<T> {
    let result!: T;
    await this.save((draft) => {
      result = edit(draft);
      return result !== false; // 删除不存在的记录无需写盘
    });
    return result;
  }

  save(edit?: (draft: ReminderStore) => boolean): Promise<void> {
    // 仅合并相邻的轮询保存，不能跨过 HTTP 写操作。
    if (!edit && this.queuedWrite) return this.queuedWrite;
    const target = this.filePath;
    const next = this.writeChain.then(async () => {
      if (this.queuedWrite === next) this.queuedWrite = undefined;
      const draft = edit ? new ReminderStore(target, this) : this;
      const originals = this.reminders;
      const subscriptions = this.subscriptions;
      if (edit) {
        draft.reminders = originals.map((r) => ({ ...r }));
        draft.subscriptions = new Map(this.subscriptions);
        draft.ruleVersions = new Map(this.ruleVersions);
        draft.upgrades = new Map(this.upgrades);
        try {
          if (!edit(draft)) return;
        } catch (err) {
          // 冲突时立即撤销这次升级的授权，不影响其他操作。写盘失败则保留授权以便重试。
          if (err instanceof ReminderConflictError) this.upgrades = draft.upgrades;
          throw err;
        }
      }
      await draft.writeSnapshot();
      if (edit) this.publish(draft, originals, subscriptions);
    });
    this.queuedWrite = edit ? undefined : next;
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  private async writeSnapshot(): Promise<void> {
    const target = this.filePath;
    const snapshot = JSON.stringify({
      version: 2,
      reminders: this.reminders,
      subscriptions: Object.fromEntries(this.subscriptions),
      ruleVersions: Object.fromEntries(this.ruleVersions)
    }, null, 2);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, snapshot, { encoding: "utf8", mode: 0o600 });
      await rename(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  private publish(
    draft: ReminderStore,
    originals: ReminderRecord[],
    subscriptions: Map<string, ClientSubscription>
  ): void {
    // 写盘期间查询或投递可能完成。未重设的规则保留原对象和最新状态，
    // HTTP 轮换只改订阅，不能把已触发记录回滚为 active。
    const live = new Map(this.reminders.map((r) => [r.id, r]));
    // prune 可能已清除过期历史，不能把它当作本次新增的记录恢复。
    if (originals.length !== live.size) {
      const pruned = new Set(originals.filter((r) => !live.has(r.id)).map((r) => r.id));
      draft.reminders = draft.reminders.filter((r) => !pruned.has(r.id));
    }
    this.reminders = draft.reminders.map((r) => {
      const current = live.get(r.id);
      if (!current || current.ruleVersion !== r.ruleVersion) {
        // 落盘后才消费升级 ID，写入失败可重试。不能覆盖写盘期间其他页面新领的 ID。
        if (r.upgradeId) this.upgrades.delete(r.upgradeId);
        return r;
      }
      current.subscription = r.subscription;
      return current;
    });
    if (subscriptions !== this.subscriptions) {
      for (const [id, entry] of subscriptions) {
        if (!this.subscriptions.has(id) && draft.subscriptions.get(id) === entry) draft.subscriptions.delete(id);
      }
    }
    this.subscriptions = draft.subscriptions;
    for (const [key, entry] of draft.ruleVersions) {
      const current = this.ruleVersions.get(key);
      if (!current || current.version <= entry.version) this.ruleVersions.set(key, entry);
    }
  }

  private latestSubscription(clientId: string, next: PushSubscriptionRecord, now: number) {
    let current = this.subscriptions.get(clientId)?.subscription;
    // 旧版文件只有规则里的订阅。首次写入时从同一客户端的记录恢复版本。
    if (!current) {
      for (const r of this.reminders) {
        if (r.clientId === clientId && (r.subscription.version ?? 0) > (current?.version ?? 0)) {
          current = r.subscription;
        }
      }
    }
    if (current && !canReplaceSubscription(current, next)) return current;
    if (next.version !== undefined) {
      this.subscriptions.delete(clientId);
      this.subscriptions.set(clientId, { subscription: next, savedAt: now });
      if (this.subscriptions.size > this.maxTotalRecords) {
        const oldest = this.subscriptions.keys().next().value;
        if (oldest !== undefined) this.subscriptions.delete(oldest);
      }
    }
    return next;
  }

  // 仅为本地升级签发短期 ID。重启后未提交的 ID 自动失效，已提交的随提醒落盘。
  prepareUpgrade(clientId: string, now: number = Date.now()): string {
    let own = 0;
    for (const [id, entry] of this.upgrades) {
      if (entry.expiresAt <= now) this.upgrades.delete(id);
      else if (entry.clientId === clientId) own++;
    }
    if (own >= MAX_ACTIVE_PER_CLIENT || this.upgrades.size >= this.maxTotalRecords) {
      throw new ReminderValidationError("待升级提醒数量已达上限，请稍后再试");
    }
    const id = randomBytes(16).toString("hex");
    this.upgrades.set(id, { clientId, expiresAt: now + UPGRADE_TTL_MS });
    return id;
  }

  async cancelUpgrade(id: string, clientId: string): Promise<{ removedId?: string; ruleVersion?: number }> {
    // 先禁止后续提交。若已有写入在途，删除操作排在它之后，返回前必须确认已落盘。
    if (this.upgrades.get(id)?.clientId === clientId) this.upgrades.delete(id);
    let result: { removedId?: string; ruleVersion?: number } = {};
    await this.save((draft) => {
      const record = draft.reminders.find((r) => r.clientId === clientId && r.upgradeId === id);
      if (!record || !draft.remove(record.id, clientId)) return false;
      result = { removedId: record.id, ruleVersion: draft.ruleVersionFor(clientId, record) };
      return true;
    });
    return result;
  }

  /**
   * 前台投递前按升级 ID 裁决由哪一端投递：服务端已创建则保留记录并返回 true；
   * 否则作废未使用的升级授权并返回 false，让前台按本地提醒兜底。
   */
  async claimUpgrade(id: string, clientId: string): Promise<boolean> {
    let server = false;
    await this.save((draft) => {
      if (draft.reminders.some((r) => r.clientId === clientId && r.upgradeId === id)) {
        server = true;
        return false;
      }
      // 与创建共用写队列：排队的创建完成后仍无记录，才作废授权，迟到提交只能得到 409。
      if (draft.upgrades.get(id)?.clientId === clientId) {
        this.upgrades.delete(id);
        draft.upgrades.delete(id);
      }
      return false;
    });
    return server;
  }

  add(input: ReminderInput, now: number = Date.now()): ReminderRecord {
    // 同一设备对同一线路同一站同一规则的重复创建视为"更新"，避免重复推送。
    const existing = this.reminders.find(
      (r) =>
        r.clientId === input.clientId &&
        r.status === "active" &&
        r.cityId === input.cityId &&
        r.lineId === input.lineId &&
        r.direction === (input.direction ?? 0) &&
        r.stationOrder === input.stationOrder &&
        r.kind === input.kind &&
        r.advance === input.advance
    );
    if (input.upgradeId) {
      // 201 丢失后重试只能取回原结果，不能延长有效期或再次激活。
      if (existing?.upgradeId === input.upgradeId && existing.expiresAt > now) return existing;
      const entry = this.upgrades.get(input.upgradeId);
      if (!entry || entry.clientId !== input.clientId || entry.expiresAt <= now) {
        throw new ReminderConflictError("本地提醒已取消或升级状态已改变，请确认后重新设置");
      }
    }
    const currentRuleVersion = this.currentRuleVersion(input.clientId, input);
    if (input.expectedRuleVersion !== undefined && input.expectedRuleVersion !== currentRuleVersion) {
      throw new ReminderConflictError("提醒已变更，请刷新后确认");
    }
    if (input.upgradeId) this.upgrades.delete(input.upgradeId);
    // 在写队列内确认重设目标。期间若被删除或换成同规则的新记录，不能再创建或覆盖。
    const invalidTarget = input.expectedId !== undefined &&
      (!existing || existing.id !== input.expectedId || existing.expiresAt <= now);
    if (invalidTarget || (input.upgradeId && existing && !input.expectedId)) {
      throw new ReminderConflictError("原提醒已取消或失效，请确认后重新设置");
    }
    if (existing) {
      existing.upgradeId = input.upgradeId;
      existing.ruleVersion = this.touchRule(
        input.clientId,
        input,
        now,
        Math.max(existing.ruleVersion ?? 0, currentRuleVersion)
      );
      existing.subscription = this.latestSubscription(input.clientId, input.subscription, now);
      existing.lineName = input.lineName;
      existing.cityId = input.cityId;
      existing.stationName = input.stationName;
      existing.nextStationName = input.nextStationName ?? "";
      existing.expiresAt = now + (input.ttlMinutes ?? DEFAULT_TTL_MINUTES) * 60_000;
      existing.lastCheckedAt = undefined;
      existing.lastAttemptAt = undefined;
      existing.pendingDelivery = undefined;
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
    // 同一设备的非 active 记录也设上限；全服务总量超限时优先淘汰最旧的已结束记录。
    const ownInactive = this.reminders
      .filter((r) => r.clientId === input.clientId && r.status !== "active")
      .sort((a, b) => a.createdAt - b.createdAt);
    while (ownInactive.length >= MAX_RECORDS_PER_CLIENT) {
      const victim = ownInactive.shift();
      if (!victim) break;
      const idx = this.reminders.indexOf(victim);
      if (idx >= 0) this.reminders.splice(idx, 1);
    }
    while (this.reminders.length >= this.maxTotalRecords) {
      const victim = this.reminders
        .filter((r) => r.status !== "active")
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!victim) throw new ReminderValidationError("服务当前提醒数量已达上限，请稍后再试");
      const idx = this.reminders.indexOf(victim);
      if (idx >= 0) this.reminders.splice(idx, 1);
    }
    const ruleVersion = this.touchRule(input.clientId, input, now, currentRuleVersion);
    const record: ReminderRecord = {
      id: randomBytes(9).toString("hex"),
      ...(input.upgradeId && { upgradeId: input.upgradeId }),
      clientId: input.clientId,
      subscription: this.latestSubscription(input.clientId, input.subscription, now),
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
      ruleVersion,
      status: "active"
    };
    this.reminders.push(record);
    return record;
  }

  /** 返回是否真的删除了。 */
  remove(id: string, clientId: string): boolean {
    const index = this.reminders.findIndex((r) => r.id === id && r.clientId === clientId);
    if (index < 0) return false;
    const [record] = this.reminders.splice(index, 1);
    if (record) {
      this.touchRule(record.clientId, record, Date.now(), record.ruleVersion ?? 0);
    }
    return true;
  }

  listForClient(clientId: string): ReminderRecord[] {
    return this.reminders
      .filter((r) => r.clientId === clientId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 浏览器推送订阅轮换后，只更新该客户端仍 active 且未过期的提醒；返回更新数量。 */
  updateSubscription(
    clientId: string,
    subscription: PushSubscriptionRecord,
    oldEndpoint?: string,
    now: number = Date.now()
  ): number {
    // 即使没有匹配的提醒也要记住已确认版本，防止迟到的创建请求绑定旧端点。
    const latest = this.latestSubscription(clientId, subscription, now);
    // 创建可能先确认更高版本。无旧端点的迟到同步只有在订阅内容完全一致时才能迁移旧规则。
    if (!oldEndpoint && !sameSubscription(latest, subscription)) return 0;
    let updated = 0;
    for (const r of this.reminders) {
      if (r.clientId !== clientId) continue;
      if (r.status !== "active" || r.expiresAt <= now) continue;
      if (oldEndpoint && r.subscription.endpoint !== oldEndpoint) continue;
      if (latest.version !== undefined && r.subscription.version === latest.version) continue;
      if (!canReplaceSubscription(r.subscription, latest)) continue;
      r.subscription = latest;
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
        if (r.pendingDelivery || r.lastError === undefined) r.lastError = "提醒已过期";
        r.pendingDelivery = undefined;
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
    // 仍有记录（含已触发/过期的历史行）引用该规则时保留对应版本，
    // 否则页面从历史行读回版本后重建会被服务端按 0 校验而永久 409。
    const referenced = new Set<string>();
    for (const r of this.reminders) referenced.add(this.ruleStateKey(r.clientId, r));
    for (const [key, entry] of this.ruleVersions) {
      if (referenced.has(key)) {
        if (entry.updatedAt <= now - SUBSCRIPTION_RETENTION_MS) {
          entry.updatedAt = now;
          changed = true;
        }
        continue;
      }
      if (entry.updatedAt <= now - SUBSCRIPTION_RETENTION_MS) {
        this.ruleVersions.delete(key);
        changed = true;
      }
    }
    const subscriptions = this.subscriptions;
    for (const [clientId, entry] of subscriptions) {
      if (entry.savedAt <= now - SUBSCRIPTION_RETENTION_MS) {
        if (this.subscriptions === subscriptions) this.subscriptions = new Map(subscriptions);
        this.subscriptions.delete(clientId);
        changed = true;
      }
    }
    return changed;
  }
}

export interface ReminderEngineDeps {
  store: ReminderStore;
  check: (record: ReminderRecord, roundStart: number) => Promise<BusInfo[]>;
  send: (subscription: PushSubscriptionRecord, message: PushMessage, ttlSeconds: number) => Promise<PushSendResult>;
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

function safeLogText(value: string, max = 120): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function evalTitle(record: ReminderRecord): string {
  const alight = record.kind === "alight";
  return record.lineName + (alight ? " 下车提醒" : " 到站提醒");
}

// 检查时间只用于界面展示；节流落盘，避免每个 15 秒轮询周期都重写整份提醒文件。
const CHECK_STATE_SAVE_INTERVAL_MS = 60_000;

const POLL_CONCURRENCY = 8;
const PUSH_CONCURRENCY = 8;
const DELIVERY_WINDOW_MS = 120_000;

export function reminderDetailParams(record: ReminderRecord) {
  return {
    lineId: record.lineId,
    lineName: record.lineName,
    direction: String(record.direction),
    stationName: record.stationName,
    nextStationName: record.nextStationName ?? "",
    targetOrder: String(record.stationOrder)
  };
}

export class ReminderEngine {
  private readonly deps: ReminderEngineDeps;
  private persistedCheckAt = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private readonly queries = new PollQueue(POLL_CONCURRENCY);
  private saveFailed = false;
  private readonly rounds = new Set<Promise<void>>();
  private readonly scheduled = new Set<ReminderRecord>();
  private readonly waiting: Array<() => void> = [];
  private sending = 0;

  constructor(deps: ReminderEngineDeps) {
    this.deps = deps;
  }

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => this.log(`提醒轮询异常：${err instanceof Error ? err.message : String(err)}`));
    }, intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    // 查询与投递可以跨轮重叠，退出时须等待所有轮次的投递结果写完。
    await Promise.all(this.rounds);
    if (this.saveFailed) await this.save();
  }

  tick(): Promise<void> {
    const round = this.runRound().finally(() => this.rounds.delete(round));
    this.rounds.add(round);
    return round;
  }

  private async runRound(): Promise<void> {
    const now = (this.deps.now ?? Date.now)();
    const pruned = this.deps.store.prune(now);
    const deliveries: Promise<void>[] = [];
    const active: ReminderRecord[] = [];
    // 到期事件独立重试，其他查询只受各自的在途状态和全局并发上限约束。
    for (const record of this.deps.store.reminders) {
      if (record.status !== "active" || this.scheduled.has(record)) continue;
      if (!record.pendingDelivery) {
        active.push(record);
        continue;
      }
      const due = record.lastAttemptAt === undefined ||
        now - record.lastAttemptAt >= (this.deps.retryMs ?? 60_000);
      if (due || now >= record.pendingDelivery.triggeredAt + DELIVERY_WINDOW_MS) {
        deliveries.push(this.scheduleDelivery(record));
      }
    }
    // 即使只剩 fired / expired 等终态，也要补写上次失败的结果。
    const recovery = pruned || this.saveFailed ? this.save() : undefined;
    if (active.length) await this.poll(active, now, deliveries);
    await Promise.all([recovery, ...deliveries]);
  }

  private async poll(active: ReminderRecord[], now: number, deliveries: Promise<void>[]): Promise<void> {
    let dirty = false;
    const entries = active.map((record) => ({ record, version: record.ruleVersion }));
    await this.queries.run(entries,
      ({ record }) => JSON.stringify([record.cityId, reminderDetailParams(record)]),
      async (group) => {
        let query: Promise<BusInfo[]> | undefined;
        await Promise.all(group.map(async ({ record, version }) => {
          // 等待并发额度时也可能重设，同一查询组只处理入队时的版本。
          if (record.ruleVersion !== version) return;
          try {
            if (await this.checkOne(record, () => query ??= this.deps.check(record, now))) dirty = true;
            if (record.pendingDelivery && !this.scheduled.has(record)) {
              deliveries.push(this.scheduleDelivery(record));
            }
          } catch (err) {
            this.log(`提醒处理异常：${record.id} ${safeLogText(String(err))}`);
          }
        }));
      }
    );
    if (dirty) await this.save();
  }

  private async save(): Promise<boolean> {
    const checked = new Map<string, number>();
    for (const r of this.deps.store.reminders) {
      if (r.lastCheckedAt !== undefined) checked.set(r.id, r.lastCheckedAt);
    }
    try {
      await this.deps.store.save();
      this.saveFailed = false;
      this.persistedCheckAt = checked;
      return true;
    } catch (err) {
      this.saveFailed = true;
      this.log(`保存提醒失败：${String(err)}`);
      return false;
    }
  }

  private async checkOne(current: ReminderRecord, check: () => Promise<BusInfo[]>): Promise<boolean> {
    const nowFn = this.deps.now ?? Date.now;
    const now = nowFn();
    if (!this.deps.store.reminders.includes(current) || current.status !== "active" || current.expiresAt <= now) return false;
    let dirty = false;
    // 记录更新（add）会清空 lastCheckedAt 并重置 lastAttemptAt；此时必须忽略旧的
    // persistedCheckAt，让更新后的首次检查立即落盘，而不是等满一个节流周期。
    const lastPersisted =
      current.lastCheckedAt === undefined
        ? 0
        : this.persistedCheckAt.get(current.id) ?? current.lastCheckedAt;
    current.lastCheckedAt = now;
    // 首次检查立即落盘，之后最多每 60 秒持久化一次检查时间；界面读取的是内存值。
    if (now - lastPersisted >= CHECK_STATE_SAVE_INTERVAL_MS) dirty = true;
    // 同规则重设会复用记录对象，成功和失败响应都只属于发起查询时的版本。
    const version = current.ruleVersion;
    const stillActive = () => current.ruleVersion === version && current.status === "active" &&
      current.expiresAt > nowFn() && this.deps.store.reminders.includes(current);
    let buses: BusInfo[];
    try {
      buses = await check();
    } catch (err) {
      if (!stillActive()) return false;
      const detail = err instanceof HttpError ? err.summary : err instanceof Error ? err.message : String(err);
      const message = "线路实时数据检查失败";
      if (current.lastError !== message) {
        current.lastError = message;
        dirty = true;
      }
      this.log(`提醒检查失败：${current.id} ${detail.replace(/[\r\n]+/g, " ").slice(0, 200)}`);
      return dirty;
    }
    if (!stillActive()) return false;
    const evaluation = evaluateReminder(buses, {
      lineName: current.lineName,
      stationName: current.stationName,
      stationOrder: current.stationOrder,
      advance: current.advance,
      kind: current.kind
    });
    if (!evaluation.fire) {
      if (current.lastError) {
        current.lastError = undefined;
        dirty = true;
      }
      return dirty;
    }

    const message: PushMessage = {
      title: evaluation.title ?? evalTitle(current),
      body: evaluation.body ?? "",
      url: reminderPageUrl(current),
      tag: `chelaile-reminder-${current.id}`
    };
    // 锁定本次到站事件。车辆过站后仍投递相同内容，重启后也无需重新判定。
    current.pendingDelivery = { triggeredAt: nowFn(), message };
    current.lastError = undefined;
    // 由 scheduleDelivery 立即持久化，不等其他线路查完。
    return false;
  }

  private async scheduleDelivery(record: ReminderRecord): Promise<void> {
    this.scheduled.add(record);
    // 先确保事件可恢复，再进入限流队列。落盘失败时保留待投递状态，下一轮重试。
    if (!(await this.save())) {
      this.scheduled.delete(record);
      return;
    }
    if (this.sending >= PUSH_CONCURRENCY) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.sending++;
    }
    try {
      await this.deliver(record);
      await this.save();
    } catch (err) {
      this.log(`提醒投递异常：${record.id} ${safeLogText(String(err))}`);
    } finally {
      this.scheduled.delete(record);
      const next = this.waiting.shift();
      if (next) next();
      else this.sending--;
    }
  }

  private async deliver(current: ReminderRecord): Promise<void> {
    const nowFn = this.deps.now ?? Date.now;
    const now = nowFn();
    const pending = current.pendingDelivery;
    if (!pending || !this.deps.store.reminders.includes(current) || current.status !== "active") return;
    const deadline = Math.min(current.expiresAt, pending.triggeredAt + DELIVERY_WINDOW_MS);
    if (now >= deadline) {
      current.status = now >= current.expiresAt ? "expired" : "error";
      current.lastError = current.status === "expired" ? "提醒已过期" : "提醒投递失败，已超过重试时限";
      current.pendingDelivery = undefined;
      return;
    }
    current.lastAttemptAt = now;
    const { endpoint, keys: { p256dh, auth } } = current.subscription;
    let result: PushSendResult;
    try {
      result = await this.deps.send(current.subscription, pending.message, Math.ceil((deadline - now) / 1000));
    } catch (err) {
      result = { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
    // 发送期间记录可能被用户删除或已过期；不允许把已删除/过期记录重新写回 active/fired。
    const after = this.deps.store.reminders.find((r) => r.id === current.id);
    if (after !== current || after.status !== "active" || after.pendingDelivery !== pending) return;
    if (after.expiresAt <= nowFn()) {
      after.status = "expired";
      after.lastError = "提醒已过期";
    } else if (result.ok) {
      after.status = "fired";
      after.firedAt = nowFn();
      after.lastError = undefined;
      this.log(`提醒已触发：${after.id} ${safeLogText(after.lineName)} ${safeLogText(after.stationName)}`);
    } else if (
      after.subscription.endpoint !== endpoint ||
      after.subscription.keys.p256dh !== p256dh ||
      after.subscription.keys.auth !== auth
    ) {
      // 旧请求的错误和重试冷却均不适用于轮换后的新订阅。
      after.lastAttemptAt = undefined;
      after.lastError = undefined;
    } else if (result.gone) {
      after.status = "expired";
      after.lastError = "订阅已失效";
      this.log(`推送订阅已失效，停止提醒：${after.id}`);
    } else if (nowFn() >= deadline) {
      after.status = "error";
      after.lastError = "提醒投递失败，已超过重试时限";
    } else if (result.status >= 400 && result.status < 500 && ![408, 425, 429].includes(result.status)) {
      after.status = "error";
      after.lastError = "提醒投递失败，推送服务拒绝请求";
    } else {
      after.lastError = "推送服务请求失败，稍后重试";
      this.log(
        `推送失败（稍后重试）：${after.id} status=${result.status} ${(result.error ?? "").replace(/[\r\n]+/g, " ").slice(0, 200)}`
      );
    }
    if (after.status !== "active") after.pendingDelivery = undefined;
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
    await chmod(filePath, 0o600).catch(() => undefined);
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
  const published = await publishFileExclusive(
    filePath,
    JSON.stringify({ ...keys, subject }, null, 2),
    0o600
  );
  if (published) return keys;
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
  await chmod(filePath, 0o600).catch(() => undefined);
  const pub = typeof parsed.publicKey === "string" ? parsed.publicKey : "";
  const priv = typeof parsed.privateKey === "string" ? parsed.privateKey : "";
  if (!pub || !priv) throw new Error("VAPID 密钥文件已存在但内容无效");
  const existing = { publicKey: pub, privateKey: priv, subject };
  validateVapidPair(existing);
  return existing;
}

export function validateVapidPair(keys: VapidKeys): void {
  try {
    validateVapidKeys(keys);
  } catch (err) {
    throw new Error(`VAPID 密钥无效：${err instanceof Error ? err.message : String(err)}`);
  }
}
