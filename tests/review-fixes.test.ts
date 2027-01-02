/**
 * PR 评审修复回归测试（离线，零网络）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createECDH, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AES_KEY,
  ChelaileClient,
  demoLineDetail,
  evaluateReminder,
  type BusInfo
} from "../packages/protocol/src/index.ts";
import {
  ReminderEngine,
  reminderDetailParams,
  ReminderStore,
  ReminderValidationError,
  loadOrCreateVapid,
  validateReminderInput,
  validateSubscription
} from "../packages/server/src/reminders.ts";
import type { ReminderInput } from "../packages/server/src/reminders.ts";
import { loadOrCreateAuthSecret, signClientToken, verifyClientToken } from "../packages/server/src/auth.ts";
import { RateLimiter } from "../packages/server/src/ratelimit.ts";
import { TtlCache } from "../packages/server/src/cache.ts";
import { generateVapidKeys, toBase64Url } from "../packages/server/src/webpush.ts";
import type { PushSendResult } from "../packages/server/src/webpush.ts";
import { createApp } from "../packages/server/src/app.ts";
import * as routes from "../packages/server/src/routes.ts";
import { ApiClientError, clearClientAuth, getClientAuth, request } from "../apps/web/src/api.ts";
import { reminderOptionsForOrder } from "../apps/web/src/lib/reminderOptions.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSubscription(suffix = "device") {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/send/${suffix}`,
    keys: {
      p256dh: toBase64Url(ecdh.getPublicKey()),
      auth: toBase64Url(randomBytes(16))
    }
  };
}

function makeInput(overrides: Partial<ReminderInput> = {}): ReminderInput {
  return {
    clientId: "client-a",
    subscription: makeSubscription(),
    lineId: "line-38",
    lineName: "38路",
    cityId: "city-a",
    direction: 0,
    stationName: "A站",
    nextStationName: "B站",
    stationOrder: 5,
    advance: 1,
    kind: "alight",
    ttlMinutes: 60,
    ...overrides
  };
}

function encryptJson(data: unknown): string {
  const cipher = createCipheriv("aes-256-ecb", new TextEncoder().encode(AES_KEY), null);
  const plain = Buffer.from(JSON.stringify(data), "utf8");
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString("base64");
}

test("evaluateReminder：advance NaN/undefined 不误触发，distanceToSc 0/-1 回退 distance", () => {
  const stationOrder = 5;
  const bus = { order: stationOrder } as BusInfo;
  const earlier = { order: 3 } as BusInfo;
  for (const advance of [Number.NaN, undefined as unknown as number]) {
    const rule = { lineName: "38路", stationName: "A站", stationOrder, advance, kind: "board" as const };
    assert.equal(evaluateReminder([earlier], rule).fire, false);
    assert.equal(evaluateReminder([bus], rule).fire, true, "advance 无效按 0 处理：车辆到目标站应触发");
  }
  const base = { lineName: "38路", stationName: "A站", stationOrder, advance: 1, kind: "alight" as const };
  for (const distanceToSc of [-1, 0]) {
    const result = evaluateReminder([{ order: 4, distanceToSc, distance: 42 } as unknown as BusInfo], base);
    assert.equal(result.distanceMeters, 42);
  }
});

test("client.getLineDetail：韶关不发 timeTable 回退；非韶关保留静态 state=-5 并统一传 geo", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  const staticDetail = {
    line: { lineId: "L1", name: "38路", startSn: "起点", endSn: "终点", state: -5, desc: "暂无车辆" },
    stations: [],
    buses: [],
    targetOrder: 0,
    predictionText: "暂无车辆",
    depDesc: "暂无车辆",
    realData: false
  };
  const dynWithBuses = {
    line: { lineId: "L1", name: "38路", desc: "即将到站" },
    buses: [{ order: 4, distanceToSc: 120 }],
    targetOrder: 4,
    realData: true
  };
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/api/bus/line!encryptedLineDetail.action")) {
        const body = `**YGKJ${JSON.stringify({
          jsonr: { status: "00", data: { encryptResult: encryptJson(staticDetail) } }
        })}YGKJ##`;
        return new Response(body, { status: 200 });
      }
      if (url.includes("/api/bus/line!timeTable.action")) {
        const body = `**YGKJ${JSON.stringify({ jsonr: { status: "00", data: dynWithBuses } })}YGKJ##`;
        return new Response(body, { status: 200 });
      }
      throw new Error("unexpected url " + url);
    }) as typeof fetch;

    const sg = new ChelaileClient({ baseUrl: "https://h5.test", cityId: "241" });
    const sgDetail = await sg.getLineDetail({
      lineId: "L1",
      lineName: "38路",
      direction: 0,
      stationName: "A站",
      nextStationName: "B站",
      targetOrder: 0,
      cityId: "241"
    });
    assert.equal(sgDetail.buses.length, 0);
    assert.equal(calls.some((u) => u.includes("timeTable.action")), false, "韶关不应请求 timeTable 回退");

    calls.length = 0;
    const geo = { lat: 24.1234, lng: 113.5678 };
    const other = new ChelaileClient({ baseUrl: "https://h5.test", cityId: "006" });
    const detail = await other.getLineDetail({
      lineId: "L1",
      lineName: "38路",
      direction: 1,
      stationName: "A站",
      nextStationName: "B站",
      targetOrder: 0,
      cityId: "006",
      geo
    });
    assert.equal(detail.buses.length, 1);
    assert.equal(detail.line.state, -5, "动态接口无 state 时不能覆盖静态 -5");
    const encryptedCall = calls.find((u) => u.includes("encryptedLineDetail.action"));
    assert.ok(encryptedCall);
    const encryptedUrl = new URL(encryptedCall!);
    assert.equal(encryptedUrl.searchParams.get("lat"), String(geo.lat));
    assert.equal(encryptedUrl.searchParams.get("lng"), String(geo.lng));
    const timeTableCall = calls.find((u) => u.includes("timeTable.action"));
    assert.ok(timeTableCall);
    const timeTableUrl = new URL(timeTableCall!);
    assert.equal(timeTableUrl.searchParams.get("lat"), String(geo.lat));
    assert.equal(timeTableUrl.searchParams.get("lng"), String(geo.lng));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("validateSubscription：拒绝非法 P-256 点；validateReminderInput：alight advance 必须 ≥1", () => {
  const badPoint = Buffer.alloc(65);
  badPoint[0] = 0x04;
  const sub = {
    endpoint: "https://fcm.googleapis.com/send/x",
    keys: { p256dh: toBase64Url(badPoint), auth: toBase64Url(randomBytes(16)) }
  };
  assert.throws(() => validateSubscription(sub), ReminderValidationError);
  assert.throws(
    () => validateReminderInput(makeInput({ kind: "alight", advance: 0 }) as unknown),
    ReminderValidationError
  );
  const parsed = validateReminderInput(
    makeInput({ kind: "board", advance: 0, stationOrder: 2, ttlMinutes: undefined }) as unknown
  );
  assert.equal(parsed.ttlMinutes, 60);
});

test("ReminderStore：跨城市同 lineId 不去重、updateSubscription 不复活非 active、总记录上限淘汰", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-v2-"));
  try {
    const store = new ReminderStore(join(dir, "reminders.json"), { maxTotalRecords: 2, maxActiveTotal: 10 });
    const now = 1_000_000;
    const a = store.add(makeInput({ cityId: "city-a" }), now);
    const b = store.add(makeInput({ cityId: "city-b" }), now);
    assert.notEqual(a.id, b.id);
    assert.equal(store.reminders.length, 2);

    const newSub = makeSubscription("new");
    assert.equal(store.updateSubscription("client-a", newSub, undefined, now), 2);
    assert.equal(a.subscription.endpoint, newSub.endpoint);
    assert.equal(b.subscription.endpoint, newSub.endpoint);

    // 过期后 updateSubscription 不再更新
    assert.equal(store.prune(now + 61 * 60_000), true);
    assert.equal(a.status, "expired");
    const anotherSub = makeSubscription("another");
    assert.equal(store.updateSubscription("client-a", anotherSub, undefined, now + 61 * 60_000), 0);
    assert.equal(a.subscription.endpoint, newSub.endpoint);

    // 总记录已满(2)、都存在 inactive：新记录淘汰最旧 inactive
    const c = store.add(makeInput({ cityId: "city-c" }), now + 61 * 60_000);
    assert.equal(store.reminders.length, 2);
    assert.equal(store.reminders.some((r) => r.id === c.id), true);
    assert.equal(store.reminders.some((r) => r.id === a.id), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("token 过期校验与 RateLimiter 容量/过期清理", () => {
  const secret = "0123456789abcdef0123456789abcdef";
  const token = signClientToken("c-1", secret, { nowMs: 1_000_000, ttlSeconds: 60 });
  assert.equal(verifyClientToken(token, secret, 1_059_999), "c-1");
  assert.equal(verifyClientToken(token, secret, 1_060_000), null);
  assert.equal(verifyClientToken("x." + token.split(".")[1], secret, 1_000_001), null);

  let now = 1_000_000;
  const limiter = new RateLimiter(
    {
      register: { limit: 100, windowMs: 60_000 },
      pushTest: { limit: 100, windowMs: 60_000 },
      refresh: { limit: 100, windowMs: 60_000 },
      read: { limit: 2, windowMs: 60_000 },
      write: { limit: 100, windowMs: 60_000 }
    },
    () => now,
    3
  );
  for (let i = 0; i < 20; i += 1) limiter.check("read", "ip-" + i);
  assert.ok((limiter as unknown as { hits: Map<string, number[]> }).hits.size <= 3);
  // 过期清理：时间推进后同样的 key 不会被旧窗口阻塞
  now += 61_000;
  assert.equal(limiter.check("read", "ip-0").allowed, true);
});

test("TtlCache：覆盖已有 key 不误删其他条目", () => {
  const cache = new TtlCache(2);
  cache.set("a", 1, 60_000);
  cache.set("b", 2, 60_000);
  cache.set("a", 3, 60_000);
  assert.equal(cache.get("a"), 3);
  assert.equal(cache.size, 2);
  assert.equal(cache.get("b"), 2);
});

async function startHttp(options: {
  trustProxy?: boolean | number;
  rateLimits?: Record<string, { limit: number; windowMs: number }>;
  allowedOrigins?: string[];
  authSecret?: string;
  webFiles?: Record<string, string>;
  client?: ChelaileClient;
  cache?: TtlCache;
  now?: () => number;
}) {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-http2-"));
  for (const [name, contents] of Object.entries(options.webFiles ?? {})) {
    const target = join(dir, name);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, contents, "utf8");
  }
  const store = new ReminderStore(join(dir, "reminders.json"));
  await store.load();
  const app = createApp({
    store,
    vapid: { ...generateVapidKeys(), subject: "mailto:test@example.com" },
    authSecret: options.authSecret ?? "0123456789abcdef0123456789abcdef",
    client: options.client ?? ({} as unknown as ChelaileClient),
    cache: options.cache,
    now: options.now,
    webDist: dir,
    logger: () => {},
    logEnabled: false,
    trustProxy: options.trustProxy,
    allowedOrigins: options.allowedOrigins,
    rateLimits: options.rateLimits as never,
    sendPush: (async () => ({ ok: false, status: 502 })) as unknown as (
      ...args: never[]
    ) => Promise<PushSendResult>
  });
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("未监听");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    close: async () => {
      app.server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => app.server.close((err) => (err ? reject(err) : resolve())));
      await rm(dir, { recursive: true, force: true });
    }
  };
}

test("HTTP 安全回归：信任代理取最右 XFF、订阅刷新独立限流、畸形 URI 400", async () => {
  const ctx = await startHttp({
    trustProxy: true,
    rateLimits: {
      register: { limit: 100, windowMs: 60_000 },
      pushTest: { limit: 100, windowMs: 60_000 },
      refresh: { limit: 1, windowMs: 60_000 },
      read: { limit: 100, windowMs: 60_000 },
      write: { limit: 100, windowMs: 60_000 }
    }
  });
  try {
    // 同一真实客户端 IP（最右项），伪造最左项不能绕过 pushTest 限流
    const limited = await startHttp({
      trustProxy: true,
      rateLimits: {
        register: { limit: 100, windowMs: 60_000 },
        pushTest: { limit: 1, windowMs: 60_000 },
        refresh: { limit: 100, windowMs: 60_000 },
        read: { limit: 100, windowMs: 60_000 },
        write: { limit: 100, windowMs: 60_000 }
      }
    });
    try {
      const post = (xff: string) =>
        fetch(limited.base + "/api/push/test", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-For": xff },
          body: JSON.stringify(makeSubscription())
        });
      const first = await post("6.6.6.6, 9.9.9.9");
      assert.equal(first.status, 401);
      const second = await post("7.7.7.7, 9.9.9.9");
      assert.equal(second.status, 429, "最右 XFF 相同应共享限流桶");
    } finally {
      await limited.close();
    }

    const refresh = () =>
      fetch(ctx.base + "/api/push/refresh-subscription", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscription: makeSubscription() })
      });
    assert.equal((await refresh()).status, 401);
    assert.equal((await refresh()).status, 429, "refresh 使用独立限流桶");

    const bad = await fetch(ctx.base + "/api/line/%E0%A4%A/route?cityId=241");
    assert.equal(bad.status, 400);
  } finally {
    await ctx.close();
  }
  await sleep(0);
});

test("ReminderEngine：lastCheckedAt 首次落盘、60 秒内节流不重复写盘、超窗后持久化最新检查时间", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-check-"));
  const file = join(dir, "reminders.json");
  try {
    const store = new ReminderStore(file);
    await store.load();
    let saveCalls = 0;
    const originalSave = store.save.bind(store);
    store.save = async () => {
      saveCalls += 1;
      await originalSave();
    };
    let now = 1_700_000_000_000;
    const engine = new ReminderEngine({
      store,
      now: () => now,
      check: async () => [fakeBus({ order: 9 })],
      send: async () => ({ ok: true, status: 201 })
    });
    const record = store.add(makeInput({ stationOrder: 5, advance: 1 }), now);

    await engine.tick();
    assert.equal(saveCalls, 1, "首次检查立即保存 lastCheckedAt");
    assert.equal(record.lastCheckedAt, now);

    now += 15_000;
    await engine.tick();
    assert.equal(saveCalls, 1, "60 秒内再次检查不重复写盘");
    assert.equal(record.lastCheckedAt, now, "内存中的检查时间仍实时更新");

    now += 60_000;
    await engine.tick();
    assert.equal(saveCalls, 2, "超过 60 秒后落盘最新检查时间");
    const saved = JSON.parse(await readFile(file, "utf8")) as { reminders: Array<{ id: string; lastCheckedAt?: number }> };
    assert.equal(saved.reminders.find((r) => r.id === record.id)?.lastCheckedAt, now);

    // 同规则再次 add 会清空 lastCheckedAt/重置重试；新检查必须立即落盘，
    // 不能沿用 persistedCheckAt 里的旧时间被 60 秒节流跳过。
    now += 15_000;
    store.add(makeInput({ stationOrder: 5, advance: 1 }), now);
    await engine.tick();
    assert.equal(saveCalls, 3, "更新提醒后首次检查应立即落盘");
    assert.equal(record.lastCheckedAt, now);
    const savedAgain = JSON.parse(await readFile(file, "utf8")) as {
      reminders: Array<{ id: string; lastCheckedAt?: number }>;
    };
    assert.equal(savedAgain.reminders.find((r) => r.id === record.id)?.lastCheckedAt, now);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ReminderSheet 选项：只展示服务端可接受且不超过站序的提前站数", () => {
  const order1 = reminderOptionsForOrder(1).map((o) => o.key);
  assert.deepEqual(order1, ["board-0", "board-1", "alight-1"]);
  const order2 = reminderOptionsForOrder(2).map((o) => o.key);
  assert.deepEqual(order2, ["board-0", "board-1", "alight-1", "alight-2"]);
  assert.equal(reminderOptionsForOrder(3).some((o) => o.key === "alight-3"), true);
  assert.equal(reminderOptionsForOrder(Number.NaN).some((o) => o.key === "alight-2"), false);
});

test("HTTP 边界：/api 路径不回退 index.html、未知方法/路径区分 404/405、CORS 同时校验协议且始终 Vary", async () => {
  const ctx = await startHttp({});
  try {
    const baseUrl = new URL(ctx.base);
    const sameHostHttp = baseUrl.origin;
    const sameHostHttps = "https://" + baseUrl.host;

    const apiRoot = await fetch(ctx.base + "/api?x=1");
    assert.equal(apiRoot.status, 404);
    assert.equal((await apiRoot.text()).includes("<!DOCTYPE"), false);

    const unknownPost = await fetch(ctx.base + "/api/not-exist", { method: "POST" });
    assert.equal(unknownPost.status, 404, "未知 API 方法应返回 404 而不是 405");

    const wrongMethod = await fetch(ctx.base + "/api/health", { method: "POST" });
    assert.equal(wrongMethod.status, 405, "已知 API 的不支持方法返回 405");

    const disallowed = await fetch(ctx.base + "/api/health", {
      headers: { Origin: "https://evil.example" }
    });
    assert.equal(disallowed.status, 200);
    assert.match(disallowed.headers.get("vary") ?? "", /Origin/i, "未放行响应也必须带 Vary: Origin");
    assert.equal(disallowed.headers.get("access-control-allow-origin"), null);

    const wrongProtocol = await fetch(ctx.base + "/api/health", {
      headers: { Origin: sameHostHttps }
    });
    assert.equal(wrongProtocol.headers.get("access-control-allow-origin"), null, "同主机但协议不同不应放行");

    const sameOrigin = await fetch(ctx.base + "/api/health", {
      headers: { Origin: sameHostHttp }
    });
    assert.equal(sameOrigin.headers.get("access-control-allow-origin"), sameHostHttp);
  } finally {
    await ctx.close();
  }
});

test("HTTP 代理：trustProxy 下按 X-Forwarded-Proto 最右值校验同源", async () => {
  const ctx = await startHttp({ trustProxy: true });
  try {
    const host = new URL(ctx.base).host;
    const httpsOrigin = "https://" + host;
    const httpsRes = await fetch(ctx.base + "/api/health", {
      headers: { Origin: httpsOrigin, "X-Forwarded-Proto": "http, https" }
    });
    assert.equal(httpsRes.headers.get("access-control-allow-origin"), httpsOrigin);
    const httpRes = await fetch(ctx.base + "/api/health", {
      headers: { Origin: httpsOrigin, "X-Forwarded-Proto": "https, http" }
    });
    assert.equal(httpRes.headers.get("access-control-allow-origin"), null);
  } finally {
    await ctx.close();
  }
});

test("API 客户端：响应体读取阶段超时也会中止并返回 408", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  };
  try {
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal;
      return {
        ok: true,
        status: 200,
        text: () =>
          new Promise<string>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")));
          })
      } as unknown as Response;
    }) as typeof fetch;
    await assert.rejects(
      request("GET", "/api/push/vapid-public-key", {}, undefined, { timeoutMs: 20 }),
      (err: unknown) => err instanceof ApiClientError && err.status === 408
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  }
});


test("RateLimiter：达到 key 容量后拒绝新 key（fail-closed），不淘汰活跃桶；过期后可清理恢复", () => {
  let now = 1_000_000;
  const limiter = new RateLimiter(
    {
      register: { limit: 100, windowMs: 60_000 },
      pushTest: { limit: 100, windowMs: 60_000 },
      refresh: { limit: 100, windowMs: 60_000 },
      read: { limit: 10, windowMs: 60_000 },
      write: { limit: 100, windowMs: 60_000 }
    },
    () => now,
    2
  );
  assert.equal(limiter.check("read", "a").allowed, true);
  assert.equal(limiter.check("read", "b").allowed, true);
  assert.equal(limiter.check("read", "c").allowed, false, "容量满且活跃窗口内应拒绝新 key");
  assert.equal(limiter.check("read", "a").allowed, true, "已有活跃桶不能被淘汰");
  now += 61_000;
  assert.equal(limiter.check("read", "c").allowed, true, "过期清理后应允许新 key");
});

test("并发原子创建：auth/VAPID 首次生成只发布一份完整文件，所有调用者拿到的密钥一致", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-atomic-"));
  try {
    const secretFile = join(dir, "auth-secret");
    const secrets = await Promise.all(
      Array.from({ length: 8 }, () => loadOrCreateAuthSecret(secretFile, {}))
    );
    assert.equal(new Set(secrets).size, 1);
    assert.equal(secrets[0].length, 64);
    assert.equal((await readFile(secretFile, "utf8")).trim(), secrets[0]);

    const vapidFile = join(dir, "vapid.json");
    const vapids = await Promise.all(
      Array.from({ length: 8 }, () => loadOrCreateVapid(vapidFile, {}))
    );
    assert.equal(new Set(vapids.map((v) => v.publicKey)).size, 1);
    assert.equal(new Set(vapids.map((v) => v.privateKey)).size, 1);
    const saved = JSON.parse(await readFile(vapidFile, "utf8")) as { publicKey: string; privateKey: string };
    assert.equal(saved.publicKey, vapids[0].publicKey);
    assert.equal(saved.privateKey, vapids[0].privateKey);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("HTTP token 刷新：允许宽限过期 token 换取同 clientId 新 token，无效/超宽限拒绝", async () => {
  const secret = "refresh-test-secret-0123456789abcdef";
  const nowMs = 1_700_000_000_000;
  const ctx = await startHttp({ authSecret: secret, now: () => nowMs });
  try {
    const expiredToken = signClientToken("c-keep", secret, { nowMs: nowMs - 120_000, ttlSeconds: 60 });
    assert.equal(verifyClientToken(expiredToken, secret, nowMs), null, "expired token 普通校验应失败");
    assert.equal(verifyClientToken(expiredToken, secret, nowMs, { allowExpired: true }), "c-keep");

    const refresh = (token?: string) =>
      fetch(ctx.base + "/api/client/refresh", {
        method: "POST",
        headers: token ? { Authorization: "Bearer " + token } : {}
      });

    const ok = await refresh(expiredToken);
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { ok: boolean; data: { clientId: string; token: string } };
    assert.equal(body.ok, true);
    assert.equal(body.data.clientId, "c-keep");
    assert.notEqual(body.data.token, expiredToken);
    assert.equal(verifyClientToken(body.data.token, secret, nowMs), "c-keep");

    const tooOld = signClientToken("c-old", secret, {
      nowMs: nowMs - 181 * 24 * 3600 * 1000,
      ttlSeconds: 60
    });
    assert.equal((await refresh(tooOld)).status, 401, "超过 180 天宽限期不能刷新");
    assert.equal((await refresh("bad.token")).status, 401);
    assert.equal((await refresh()).status, 401);
  } finally {
    await ctx.close();
  }
});

test("API 客户端：401 优先刷新保留 clientId，刷新失败才清理并重新注册重试", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map<string, string>([
    ["chelaile.clientAuth", JSON.stringify({ clientId: "c-keep", token: "old.token" })]
  ]);
  const calls: Array<{ url: string; method: string; authorization: string | undefined; body: string | undefined }> = [];
  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem(key: string) {
        return storage.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        storage.set(key, value);
      },
      removeItem(key: string) {
        storage.delete(key);
      }
    }
  });
  let stage = 1;
  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const authorization = headers.Authorization;
      calls.push({ url, method, authorization, body: init?.body as string | undefined });
      if (stage === 1) {
        if (url.endsWith("/api/reminders") && authorization === "Bearer old.token") {
          return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
        }
        if (url.endsWith("/api/client/refresh")) {
          if (authorization !== "Bearer old.token") {
            return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
          }
          return new Response(
            JSON.stringify({ ok: true, data: { clientId: "c-keep", token: "new.token" } }),
            { status: 200 }
          );
        }
        if (url.endsWith("/api/reminders") && authorization === "Bearer new.token") {
          return new Response(JSON.stringify({ ok: true, data: { reminders: [] } }), { status: 200 });
        }
      } else {
        if (url.endsWith("/api/client/refresh")) {
          return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
        }
        if (url.endsWith("/api/client/register") && method === "POST") {
          return new Response(
            JSON.stringify({ ok: true, data: { clientId: "c-fresh", token: "reg.token" } }),
            { status: 201 }
          );
        }
        if (url.endsWith("/api/reminders") && authorization === "Bearer reg.token") {
          return new Response(JSON.stringify({ ok: true, data: { reminders: [] } }), { status: 200 });
        }
        if (url.endsWith("/api/reminders")) {
          return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
        }
      }
      throw new Error("unexpected fetch " + url + " (" + method + ", " + authorization + ")");
    }) as typeof fetch;

    const data = await request<{ reminders: unknown[] }>("GET", "/api/reminders", {}, undefined, {
      auth: true
    });
    assert.deepEqual(data, { reminders: [] });
    assert.equal(calls.length, 3);
    assert.equal(calls[0].url, "/api/reminders");
    assert.equal(calls[0].authorization, "Bearer old.token");
    assert.equal(calls[1].url, "/api/client/refresh");
    assert.equal(calls[1].method, "POST");
    assert.equal(calls[1].authorization, "Bearer old.token", "刷新接口必须携带原 token");
    assert.equal(calls[2].url, "/api/reminders");
    assert.equal(calls[2].authorization, "Bearer new.token");
    const stored = JSON.parse(storage.get("chelaile.clientAuth") ?? "{}") as { clientId?: string; token?: string };
    assert.equal(stored.clientId, "c-keep");
    assert.equal(stored.token, "new.token");

    // 刷新失败时清掉旧凭证并重新注册一次，随后用新 token 重试原请求。
    stage = 2;
    calls.length = 0;
    const secondData = await request<{ reminders: unknown[] }>("GET", "/api/reminders", {}, undefined, {
      auth: true
    });
    assert.deepEqual(secondData, { reminders: [] });
    assert.deepEqual(
      calls.map((c) => [c.method, c.url, c.authorization]),
      [
        ["GET", "/api/reminders", "Bearer new.token"],
        ["POST", "/api/client/refresh", "Bearer new.token"],
        ["POST", "/api/client/register", undefined],
        ["GET", "/api/reminders", "Bearer reg.token"]
      ]
    );
    const storedAfterFailure = JSON.parse(storage.get("chelaile.clientAuth") ?? "{}") as {
      clientId?: string;
      token?: string;
    };
    assert.equal(storedAfterFailure.clientId, "c-fresh");
    assert.equal(storedAfterFailure.token, "reg.token");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorageDescriptor);
    } else {
      delete (globalThis as unknown as Record<string, unknown>).localStorage;
    }
  }
});

test("HTTP CORS/预检：仅放行显式白名单 origin，始终带 Vary: Origin，预检 204", async () => {
  const ctx = await startHttp({ allowedOrigins: ["https://app.example.com"] });
  try {
    const preflight = await fetch(ctx.base + "/api/health", {
      method: "OPTIONS",
      headers: {
        Origin: "https://app.example.com",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization"
      }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://app.example.com");
    assert.match(preflight.headers.get("vary") ?? "", /Origin/i);

    const allowed = await fetch(ctx.base + "/api/health", {
      headers: { Origin: "https://app.example.com" }
    });
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://app.example.com");

    const blocked = await fetch(ctx.base + "/api/health", {
      headers: { Origin: "https://app.example.com.evil.test" }
    });
    assert.equal(blocked.headers.get("access-control-allow-origin"), null);
    assert.match(blocked.headers.get("vary") ?? "", /Origin/i);
  } finally {
    await ctx.close();
  }
});

test("HTTP 代理多跳：trustProxy 数字按右侧可信层数取真实客户端，独立限流且同客户端共享桶", async () => {
  const ctx = await startHttp({
    trustProxy: 2,
    rateLimits: {
      register: { limit: 100, windowMs: 60_000 },
      pushTest: { limit: 1, windowMs: 60_000 },
      refresh: { limit: 100, windowMs: 60_000 },
      read: { limit: 100, windowMs: 60_000 },
      write: { limit: 100, windowMs: 60_000 }
    }
  });
  try {
    const post = (xff: string) =>
      fetch(ctx.base + "/api/push/test", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": xff },
        body: JSON.stringify(makeSubscription())
      });
    assert.equal((await post("9.9.9.9, 8.8.8.8")).status, 401);
    assert.equal((await post("7.7.7.7, 8.8.8.8")).status, 401, "不同真实客户端应有独立桶");
    assert.equal((await post("9.9.9.9, 8.8.4.4")).status, 429, "同一真实客户端即使尾代理不同也应共享桶");
  } finally {
    await ctx.close();
  }
});

test("HTTP 静态资源：缺失带扩展名资源返回 404，无扩展名前端路由才回退 index.html", async () => {
  const ctx = await startHttp({
    webFiles: {
      "index.html": "<!DOCTYPE html><html><body>app-shell</body></html>",
      "assets/app.js": "console.log('app');"
    }
  });
  try {
    const missing = await fetch(ctx.base + "/assets/missing.js");
    assert.equal(missing.status, 404);
    const missingText = await missing.text();
    assert.equal(missingText.includes("<!DOCTYPE"), false, "缺失 JS 不应回退为 HTML");

    const spa = await fetch(ctx.base + "/some/frontend/route");
    assert.equal(spa.status, 200);
    assert.match(spa.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await spa.text(), /app-shell/);

    const asset = await fetch(ctx.base + "/assets/app.js");
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type") ?? "", /javascript/);
    assert.match(asset.headers.get("cache-control") ?? "", /immutable/);

    const apiMissing = await fetch(ctx.base + "/api/missing");
    assert.equal(apiMissing.status, 404);
    assert.equal((await apiMissing.text()).includes("DOCTYPE"), false);
  } finally {
    await ctx.close();
  }
});

test("routes.lineDetail 缓存：区分城市/方向，geo 变化复用同一缓存且剔除依赖坐标的距离字段", async () => {
  let calls = 0;
  const seenGeo: unknown[] = [];
  const client = {
    async getLineDetail(params: { geo?: unknown }) {
      calls += 1;
      seenGeo.push(params.geo);
      return {
        line: { lineId: "L1", name: "38路", startSn: "A", endSn: "B", state: 0, desc: "" },
        stations: [
          {
            sId: "s-1",
            sn: "A站",
            order: 1,
            lat: 24.1,
            lng: 113.1,
            distanceToSp: 123,
            physicalStId: "p-1"
          }
        ],
        buses: [
          {
            busId: "b-1",
            order: 4,
            distance: 80,
            distanceToSc: 120,
            plate: "粤F12345"
          }
        ],
        targetOrder: 5,
        predictionText: "即将到站",
        depDesc: "",
        realData: true
      };
    }
  } as unknown as ChelaileClient;
  const ctx: routes.RequestContext = { client, cache: new TtlCache(10) };
  const base = {
    lineId: "L1",
    lineName: "38路",
    direction: "0",
    stationName: "A站",
    nextStationName: "B站",
    targetOrder: "5"
  };
  const first = await routes.lineDetail(ctx, "241", { ...base, geo: { lat: 24.1, lng: 113.1 } });
  const second = await routes.lineDetail(ctx, "241", { ...base, geo: { lat: 39.9, lng: 116.4 } });
  assert.equal(calls, 1, "仅 geo 不同应命中同一缓存");
  assert.equal(second.cached, true);
  assert.deepEqual(seenGeo, [{ lat: 24.1, lng: 113.1 }]);
  assert.deepEqual(second.data, first.data);

  const detail = first.data as {
    stations: Array<Record<string, unknown>>;
    buses: Array<Record<string, unknown>>;
  };
  assert.equal("distanceToSp" in detail.stations[0], false, "站点距离依赖请求坐标，不能进入共享缓存响应");
  assert.equal("distanceToSc" in detail.buses[0], false, "到站距离依赖请求坐标，不能进入共享缓存响应");
  assert.equal("distance" in detail.buses[0], false, "车辆距离依赖请求坐标，不能进入共享缓存响应");
  assert.equal(detail.buses[0].plate, "粤F12345", "非坐标字段应保留");
  assert.equal(detail.stations[0].sn, "A站", "非坐标字段应保留");

  await routes.lineDetail(ctx, "241", { ...base, direction: "1", geo: { lat: 24.1, lng: 113.1 } });
  assert.equal(calls, 2, "方向不同必须分开缓存");
  await routes.lineDetail(ctx, "006", { ...base, geo: { lat: 24.1, lng: 113.1 } });
  assert.equal(calls, 3, "城市不同必须分开缓存");
});

test("ReminderEngine：检查/发送期间被删除或过期的提醒不会误推送或写回", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-concurrent-"));
  const store = new ReminderStore(join(dir, "reminders.json"));
  await store.load();
  let now = 1_700_000_000_000;
  let phase: "check-delete" | "check-expire" | "send-delete" = "check-delete";
  let sendCalls = 0;
  const engine = new ReminderEngine({
    store,
    now: () => now,
    check: async (record) => {
      if (phase === "check-delete") {
        store.remove(record.id, record.clientId);
      } else if (phase === "check-expire") {
        now += 2 * 60_000;
      }
      return [{ order: Math.max(1, record.stationOrder - 1) } as BusInfo];
    },
    send: async (subscription) => {
      sendCalls += 1;
      if (phase === "send-delete") {
        const current = store.reminders.find((r) => r.subscription.endpoint === subscription.endpoint);
        if (current) store.remove(current.id, current.clientId);
      }
      return { ok: true, status: 201 };
    }
  });
  try {
    const deletedDuringCheck = store.add(
      makeInput({ stationOrder: 5, advance: 1, ttlMinutes: 1 }),
      now
    );
    deletedDuringCheck.subscription.endpoint = "https://fcm.googleapis.com/send/check-delete";
    await engine.tick();
    assert.equal(sendCalls, 0, "检查期间被删除不应推送");
    assert.equal(store.reminders.some((r) => r.id === deletedDuringCheck.id), false);

    phase = "check-expire";
    const expiredDuringCheck = store.add(
      makeInput({ stationOrder: 6, advance: 1, ttlMinutes: 1 }),
      now
    );
    expiredDuringCheck.subscription.endpoint = "https://fcm.googleapis.com/send/check-expire";
    await engine.tick();
    assert.equal(sendCalls, 0, "检查期间过期不应推送");
    assert.equal(expiredDuringCheck.status, "active", "过期标记留给 prune 处理，但本轮不能误发");

    phase = "send-delete";
    now += 60 * 60_000;
    const deletedDuringSend = store.add(
      makeInput({ stationOrder: 7, advance: 1, ttlMinutes: 60 }),
      now
    );
    deletedDuringSend.subscription.endpoint = "https://fcm.googleapis.com/send/send-delete";
    await engine.tick();
    assert.equal(sendCalls, 1, "并发删除前已开始的推送可以完成");
    assert.equal(store.reminders.some((r) => r.id === deletedDuringSend.id), false, "发送期间删除的记录不能被写回");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("RateLimiter：Retry-After 按 bucket 窗口/最早释放时间计算，而非固定 60 秒", () => {
  let now = 10_000_000;
  const rules = {
    register: { limit: 100, windowMs: 60 * 60_000 },
    pushTest: { limit: 100, windowMs: 60_000 },
    refresh: { limit: 100, windowMs: 60_000 },
    read: { limit: 100, windowMs: 60_000 },
    write: { limit: 100, windowMs: 60_000 }
  };
  const limiter = new RateLimiter(rules, () => now, 2);
  assert.equal(limiter.check("register", "ip-a").allowed, true);
  assert.equal(limiter.check("register", "ip-b").allowed, true);
  const blocked = limiter.check("register", "ip-c");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 3600, "register 桶按 1 小时窗口计算 Retry-After");

  now += 1_000;
  const laterBlocked = limiter.check("register", "ip-c");
  assert.equal(laterBlocked.allowed, false);
  assert.equal(laterBlocked.retryAfterSeconds, 3599, "随时间推进应给出剩余窗口而非固定 60 秒");

  limiter.reset();
  now = 20_000_000;
  assert.equal(limiter.check("read", "ip-a").allowed, true);
  assert.equal(limiter.check("read", "ip-b").allowed, true);
  const readBlocked = limiter.check("read", "ip-c");
  assert.equal(readBlocked.allowed, false);
  assert.equal(readBlocked.retryAfterSeconds, 60, "read 桶按 60 秒窗口计算 Retry-After");
});

test("API 客户端：刷新遇到 429/5xx/网络异常时保留原凭证且不重新注册", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem(key: string) {
        return storage.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        storage.set(key, value);
      },
      removeItem(key: string) {
        storage.delete(key);
      }
    }
  });
  const oldAuth = JSON.stringify({ clientId: "c-keep", token: "old.token" });
  try {
    for (const mode of ["429", "503", "network"] as const) {
      clearClientAuth();
      storage.set("chelaile.clientAuth", oldAuth);
      let refreshCalls = 0;
      let registerCalls = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization;
        if (url.endsWith("/api/reminders")) {
          if (auth === "Bearer old.token") {
            return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
          }
          throw new Error("不应使用未预期 token 请求提醒: " + auth);
        }
        if (url.endsWith("/api/client/refresh")) {
          refreshCalls += 1;
          assert.equal(auth, "Bearer old.token");
          if (mode === "network") throw new Error("network down");
          return new Response(JSON.stringify({ ok: false, error: "临时失败" }), {
            status: Number(mode)
          });
        }
        if (url.endsWith("/api/client/register")) {
          registerCalls += 1;
          return new Response(JSON.stringify({ ok: true, data: { clientId: "c-new", token: "new.token" } }), {
            status: 201
          });
        }
        throw new Error("unexpected fetch " + url);
      }) as typeof fetch;

      await assert.rejects(
        request("GET", "/api/reminders", {}, undefined, { auth: true }),
        (err: unknown) =>
          err instanceof ApiClientError &&
          err.status === (mode === "network" ? 0 : Number(mode))
      );
      assert.equal(refreshCalls, 1);
      assert.equal(registerCalls, 0, mode + " 瞬态失败不应重新注册丢失 clientId");
      assert.equal(storage.get("chelaile.clientAuth"), oldAuth, mode + " 后本地凭证必须保持不变");
      assert.deepEqual(getClientAuth(), { clientId: "c-keep", token: "old.token" });
    }
  } finally {
    clearClientAuth();
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorageDescriptor);
    } else {
      delete (globalThis as unknown as Record<string, unknown>).localStorage;
    }
  }
});

test("API 客户端：并发 401 共用一次刷新请求并复用新 token", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem(key: string) {
        return storage.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        storage.set(key, value);
      },
      removeItem(key: string) {
        storage.delete(key);
      }
    }
  });
  try {
    clearClientAuth();
    storage.set("chelaile.clientAuth", JSON.stringify({ clientId: "c-keep", token: "old.token" }));
    let refreshCalls = 0;
    let registerCalls = 0;
    let reminderCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization;
      if (url.endsWith("/api/reminders")) {
        reminderCalls += 1;
        if (auth === "Bearer old.token") {
          return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
        }
        if (auth === "Bearer new.token") {
          return new Response(JSON.stringify({ ok: true, data: { reminders: [] } }), { status: 200 });
        }
        throw new Error("unexpected auth " + auth);
      }
      if (url.endsWith("/api/client/refresh")) {
        refreshCalls += 1;
        assert.equal(auth, "Bearer old.token");
        await sleep(30);
        return new Response(JSON.stringify({ ok: true, data: { clientId: "c-keep", token: "new.token" } }), {
          status: 200
        });
      }
      if (url.endsWith("/api/client/register")) {
        registerCalls += 1;
        return new Response(JSON.stringify({ ok: true, data: { clientId: "c-new", token: "reg.token" } }), {
          status: 201
        });
      }
      throw new Error("unexpected fetch " + url);
    }) as typeof fetch;

    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        request<{ reminders: unknown[] }>("GET", "/api/reminders", {}, undefined, { auth: true })
      )
    );
    for (const result of results) assert.deepEqual(result, { reminders: [] });
    assert.equal(refreshCalls, 1, "同一旧 token 的并发 401 只应刷新一次");
    assert.equal(registerCalls, 0, "刷新成功不应重新注册");
    assert.ok(reminderCalls >= 4, "每个请求都应重试一次原接口");
    assert.equal(storage.get("chelaile.clientAuth"), JSON.stringify({ clientId: "c-keep", token: "new.token" }));
    assert.deepEqual(getClientAuth(), { clientId: "c-keep", token: "new.token" });
  } finally {
    clearClientAuth();
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorageDescriptor);
    } else {
      delete (globalThis as unknown as Record<string, unknown>).localStorage;
    }
  }
});

for (const status of [404, 410]) {
  test(`ReminderEngine：旧订阅 ${status} 不影响新订阅，未轮换时正常过期`, async () => {
    let now = 1_700_000_000_000;
    const store = new ReminderStore("unused");
    store.save = async () => {};
    const record = store.add(makeInput(), now);
    const replacement = makeSubscription("new");
    const sent: string[] = [];
    let updated = 0;
    const engine = new ReminderEngine({
      store, now: () => now,
      check: async () => [{ order: 5 }],
      send: async (subscription) => {
        sent.push(subscription.endpoint);
        if (sent.length === 1) {
          updated = store.updateSubscription(record.clientId, replacement, subscription.endpoint, now);
        }
        return { ok: false, gone: true, status };
      }
    });
    await engine.tick();
    assert.equal(updated, 1);
    assert.equal(record.status, "active");
    assert.equal(record.lastError, undefined);
    assert.equal(record.lastAttemptAt, undefined);
    now += 15_000;
    await engine.tick();
    assert.equal(sent[1], replacement.endpoint);
    assert.equal(record.status, "expired");
    assert.equal(record.lastError, "订阅已失效");
  });
}

test("ReminderEngine：200 条提醒、每次 350ms，首轮在 15 秒内完成且并发受限", async () => {
  const start = 1_700_000_000_000;
  let now = start;
  const store = new ReminderStore("unused");
  store.save = async () => {};
  const input = makeInput({ ttlMinutes: 1 });
  for (let i = 0; i < 200; i++) store.add({ ...input, lineId: String(i), clientId: String(i) }, now);
  let peak = 0;
  const starts: number[] = [];
  const pending: Array<() => void> = [];
  const engine = new ReminderEngine({
    store, now: () => now,
    check: () => new Promise((resolve) => {
      starts.push(now - start);
      pending.push(() => resolve([]));
      peak = Math.max(peak, pending.length);
    }),
    send: async () => ({ ok: true, status: 201 })
  });
  const round = engine.tick();
  while (pending.length) {
    now += 350;
    for (const finish of pending.splice(0)) finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await round;
  assert.equal(starts.length, 200);
  assert.ok(peak > 1 && peak <= 8, `最大并发 ${peak}`);
  assert.ok(Math.max(...starts) <= 8_400);
  assert.ok(now - start < 15_000);
});

test("ReminderEngine：同轮合并，第 15 秒捕获到站，下一轮过站不误报", async (t) => {
  const start = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const store = new ReminderStore("unused");
  store.save = async () => {};
  const client = new ChelaileClient();
  const calls: number[] = [];
  client.getLineDetail = async () => {
    const at = Date.now() - start;
    calls.push(at);
    t.mock.timers.tick(300);
    return { ...demoLineDetail(), buses: [{ order: at < 15_000 ? 1 : at < 30_000 ? 5 : 6 }] };
  };
  const ctx = { client, cache: new TtlCache() };
  const records = Array.from({ length: 12 }, (_, i) => store.add(makeInput({ clientId: String(i) })));
  let checks = 0;
  const engine = new ReminderEngine({
    store,
    check: async (r, roundStart) => {
      checks++;
      const result = await routes.lineDetail(ctx, r.cityId, reminderDetailParams(r), roundStart);
      return result.data.buses;
    },
    send: async () => ({ ok: true, status: 201 })
  });
  await engine.tick();
  assert.ok(records.every((r) => r.status === "active"));
  t.mock.timers.setTime(start + 15_000);
  await engine.tick();
  assert.ok(records.every((r) => r.status === "fired"));
  t.mock.timers.setTime(start + 30_000);
  const late = store.add(makeInput());
  await engine.tick();
  assert.equal(late.status, "active");
  assert.equal(checks, 3);
  assert.deepEqual(calls, [0, 15_000, 30_000]);
});

test("TTL：到轮询边界即刷新，旧在途请求返回时不覆盖更新数据", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const cache = new TtlCache();
  await cache.wrap("detail", 15_000, async () => {
    t.mock.timers.tick(300);
    return 1;
  });
  t.mock.timers.setTime(15_000);
  assert.equal(cache.get("detail"), undefined);
  let finish!: (value: number) => void;
  const old = cache.wrap("detail", 15_000, () => new Promise<number>((resolve) => { finish = resolve; }));
  t.mock.timers.tick(300);
  const fresh = await cache.wrap("detail", 15_000, async () => 3, Date.now());
  assert.equal(fresh, 3);
  finish(2);
  assert.equal(await old, 2);
  assert.equal(cache.get("detail"), 3);
  t.mock.timers.tick(1000);
  assert.equal(await cache.wrap("detail", 15_000, async () => 4, Date.now()), 4);
});

test("ReminderEngine：同一端点密钥已更新时忽略旧失败，新密钥下一轮成功后不再重复发送", async () => {
  let now = 1_700_000_000_000;
  const store = new ReminderStore("unused");
  store.save = async () => {};
  const record = store.add(makeInput(), now);
  const replacement = makeSubscription();
  assert.equal(replacement.endpoint, record.subscription.endpoint);
  const keys: string[] = [];
  const engine = new ReminderEngine({
    store, now: () => now,
    check: async () => [{ order: 5 }],
    send: async (subscription) => {
      keys.push(subscription.keys.p256dh);
      if (keys.length === 1) {
        store.updateSubscription(record.clientId, replacement, subscription.endpoint, now);
        return { ok: false, status: 410, gone: true };
      }
      return { ok: true, status: 201 };
    }
  });
  await engine.tick();
  assert.equal(record.status, "active");
  now += 15_000;
  await engine.tick();
  assert.equal(record.status, "fired");
  now += 15_000;
  await engine.tick();
  assert.equal(keys.length, 2);
  assert.equal(keys[1], replacement.keys.p256dh);
});

test("ReminderEngine：503 后重启，过站仍重试原消息，不再查询下一班车", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "reminders.json");
  let now = Date.now();
  const store = new ReminderStore(file);
  const record = store.add(makeInput(), now);
  const messages: unknown[] = [];
  const lifetimes: number[] = [];
  let queries = 0;
  const engine = (store: ReminderStore) => new ReminderEngine({
    store, now: () => now,
    check: async () => [{ order: ++queries === 1 ? 5 : 6 }],
    send: async (_, message, ttlSeconds) => {
      lifetimes.push(ttlSeconds);
      messages.push(message);
      return messages.length === 1 ? { ok: false, status: 503 } : { ok: true, status: 201 };
    }
  });
  await engine(store).tick();
  assert.equal(record.status, "active");
  const restored = new ReminderStore(file);
  await restored.load();
  const retry = engine(restored);
  now += 15_000;
  await retry.tick();
  assert.equal(messages.length, 1);
  now += 45_000;
  await retry.tick();
  now += 30_000;
  await retry.tick();
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[1], messages[0]);
  assert.deepEqual(lifetimes, [120, 60]);
  assert.equal(queries, 1);
  assert.equal(restored.reminders[0].status, "fired");
});

test("ReminderEngine：取消、过期或超出重试窗口后不再发送，不消费下一班车", async () => {
  let now = Date.now();
  const store = new ReminderStore("unused");
  store.save = async () => {};
  const cancelled = store.add(makeInput({ lineId: "cancel" }), now);
  const expired = store.add(makeInput({ lineId: "expire", ttlMinutes: 1 }), now);
  const failed = store.add(makeInput(), now);
  let sends = 0;
  const engine = new ReminderEngine({
    store, now: () => now,
    check: async () => [{ order: 5 }],
    send: async () => { sends++; return { ok: false, status: 503 }; }
  });
  await engine.tick();
  assert.equal(sends, 3);
  store.remove(cancelled.id, cancelled.clientId);
  now += 60_000;
  await engine.tick();
  assert.equal(expired.status, "expired");
  assert.equal(sends, 4);
  now += 60_000;
  await engine.tick();
  assert.equal(failed.status, "error");
  assert.match(failed.lastError ?? "", /投递失败/);
  now += 60_000;
  await engine.tick();
  assert.equal(sends, 4);
});

test("ReminderEngine：200 条提醒，350ms 查询与 2.2s 慢推送各自限流，首查不等推送", async () => {
  let now = 0;
  const store = new ReminderStore("unused");
  store.save = async () => {};
  const input = makeInput({ ttlMinutes: 1 });
  for (let i = 0; i < 200; i++) store.add({ ...input, lineId: String(i), clientId: String(i) }, now);
  const starts: number[] = [];
  const events: { at: number; finish: () => void }[] = [];
  const wait = (ms: number) => new Promise<void>((finish) => events.push({ at: now + ms, finish }));
  let checks = 0, sends = 0, peakChecks = 0, peakSends = 0;
  const engine = new ReminderEngine({
    store, now: () => now,
    check: async () => {
      starts.push(now);
      peakChecks = Math.max(peakChecks, ++checks);
      await wait(350);
      checks--;
      return [{ order: 5 }];
    },
    send: async () => {
      peakSends = Math.max(peakSends, ++sends);
      await wait(2200);
      sends--;
      return { ok: true, status: 201 };
    }
  });
  const round = engine.tick();
  while (events.length) {
    now = Math.min(...events.map((e) => e.at));
    for (const e of events.filter((e) => e.at === now)) {
      events.splice(events.indexOf(e), 1);
      e.finish();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await round;
  assert.equal(starts.length, 200);
  assert.ok(Math.max(...starts) <= 8400);
  assert.ok(peakChecks > 1 && peakChecks <= 8);
  assert.ok(peakSends > 1 && peakSends <= 8);
  assert.equal(store.reminders.filter((r) => r.status === "fired").length, 200);
  assert.ok(now < 60_000);
});

test("ReminderEngine：推送占满时下一轮仍可查询，排队期间取消或过期不再发出", async () => {
  let now = Date.now();
  const store = new ReminderStore("unused");
  store.save = async () => {};
  const records = Array.from({ length: 10 }, (_, i) =>
    store.add(makeInput({ lineId: String(i), ttlMinutes: i === 9 ? 1 : 10 }), now)
  );
  const checked: string[] = [];
  let sends = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const engine = new ReminderEngine({
    store, now: () => now,
    check: async (r) => {
      checked.push(r.lineId);
      return r.lineId === "new" ? [] : [{ order: 5 }];
    },
    send: async () => {
      sends++;
      await held;
      return { ok: true, status: 201 };
    }
  });
  const first = engine.tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(sends, 8);
  assert.equal(checked.length, 10);
  now += 15_000;
  store.remove(records[8].id, records[8].clientId);
  store.add(makeInput({ lineId: "new" }), now);
  const second = engine.tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(checked.slice(10), ["new"]);
  now += 45_000;
  release();
  await Promise.all([first, second]);
  assert.equal(sends, 8);
  assert.equal(records[9].status, "expired");
});

test("ReminderEngine：推送服务拒绝请求时停止重试，重设规则后旧结果不覆盖新提醒", async () => {
  const store = new ReminderStore("unused");
  store.save = async () => {};
  const input = makeInput();
  const record = store.add(input);
  let sends = 0;
  const engine = new ReminderEngine({
    store,
    check: async () => [{ order: 5 }],
    send: async () => {
      if (++sends === 1) {
        store.add(input);
        return { ok: true, status: 201 };
      }
      return { ok: false, status: 403 };
    }
  });
  await engine.tick();
  assert.equal(record.status, "active");
  await engine.tick();
  assert.equal(record.status, "error");
  await engine.tick();
  assert.equal(sends, 2);
});

test("两个页面从空存储并发注册只产生一个身份，旧页面能读取其他页更新的凭证", async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  // Node 22 没有原生 Web Locks，模拟两个页面共享的排他锁。
  if (!navigator.locks) {
    let queue = Promise.resolve();
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (_name: string, run: () => Promise<unknown>) => {
          const result = queue.then(run);
          queue = result.then(() => undefined, () => undefined);
          return result;
        }
      }
    });
    t.after(() => { Reflect.deleteProperty(navigator, "locks"); });
  }
  let value: string | null = null;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => value,
      setItem: (_key: string, raw: string) => { value = raw; },
      removeItem: () => { value = null; }
    }
  });
  Object.assign(globalThis, { window: globalThis });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
    Reflect.deleteProperty(globalThis, "window");
  });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "/api/client/register");
    const id = ++calls;
    await sleep(5);
    return Response.json({ ok: true, data: { clientId: "c-" + id, token: "token-" + id } });
  });
  const a = await import("../apps/web/src/api.ts?tab=a");
  const b = await import("../apps/web/src/api.ts?tab=b");
  const [first, second] = await Promise.all([a.ensureClientAuth(), b.ensureClientAuth()]);
  assert.equal(calls, 1);
  assert.deepEqual(first, second);
  const refreshed = { ...first, token: "new-token" };
  value = JSON.stringify(refreshed);
  a.clearClientAuth(first.token);
  assert.deepEqual(b.getClientAuth(), refreshed);
  assert.deepEqual(await a.ensureClientAuth(), refreshed);
  assert.equal(calls, 1);
});

test("其他线路仍在查询时已持久化触发事件和 503 结果，重启后仅重试原消息", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-inflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "reminders.json");
  let now = Date.now();
  const store = new ReminderStore(file);
  const first = store.add(makeInput(), now);
  store.add(makeInput({ lineId: "slow" }), now);
  await store.save();
  const held = Promise.withResolvers<void>();
  const attempted = Promise.withResolvers<void>();
  let beforeSend: typeof first.pendingDelivery;
  const engine = new ReminderEngine({
    store, now: () => now,
    check: async (r) => {
      if (r === first) return [{ order: 5 }];
      await held.promise;
      return [];
    },
    send: async () => {
      const disk = new ReminderStore(file);
      await disk.load();
      beforeSend = disk.reminders[0].pendingDelivery;
      attempted.resolve();
      return { ok: false, status: 503 };
    }
  });
  const round = engine.tick();
  try {
    await attempted.promise;
    assert.deepEqual(beforeSend, first.pendingDelivery);
    const restored = new ReminderStore(file);
    for (let i = 0; i < 100; i++) {
      await restored.load();
      if (restored.reminders[0].lastError) break;
      await sleep(5);
    }
    assert.equal(restored.reminders[0].lastAttemptAt, now);
    assert.match(restored.reminders[0].lastError ?? "", /重试/);
    now += 61_000;
    const checks: string[] = [];
    const messages: unknown[] = [];
    await new ReminderEngine({
      store: restored, now: () => now,
      check: async (r) => { checks.push(r.lineId); return []; },
      send: async (_, msg) => { messages.push(msg); return { ok: true, status: 201 }; }
    }).tick();
    assert.deepEqual(checks, ["slow"]);
    assert.deepEqual(messages, [first.pendingDelivery?.message]);
  } finally {
    held.resolve();
    await round;
  }
});

test("提醒事件写盘失败时不发送，恢复后只投递原事件，停止时等结果落盘", async () => {
  const store = new ReminderStore("unused");
  const record = store.add(makeInput());
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let unavailable = true;
  store.save = async () => {
    if (unavailable) throw new Error("disk full");
    if (record.status === "fired") {
      writing.resolve();
      await release.promise;
    }
  };
  let checks = 0, sends = 0;
  const engine = new ReminderEngine({
    store,
    check: async () => { checks++; return [{ order: 5 }]; },
    send: async () => { sends++; return { ok: true, status: 201 }; }
  });
  await engine.tick();
  assert.ok(record.pendingDelivery);
  assert.equal(sends, 0);
  unavailable = false;
  const round = engine.tick();
  await writing.promise;
  let stopped = false;
  const stopping = engine.stop().then(() => { stopped = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  release.resolve();
  await Promise.all([stopping, round]);
  assert.equal(stopped, true);
  assert.equal(checks, 1);
  assert.equal(sends, 1);
  assert.equal(record.status, "fired");
});

test("独立重试：慢线路查询未结束时按时重发原消息，重复 tick 不重复投递", async () => {
  let now = Date.now();
  const store = new ReminderStore("unused");
  store.save = async () => {};
  const first = store.add(makeInput(), now);
  const held = Promise.withResolvers<void>();
  let slowChecks = 0;
  const messages: unknown[] = [];
  const engine = new ReminderEngine({
    store, now: () => now,
    check: async (r) => {
      if (r === first) return [{ order: 5 }];
      slowChecks++;
      await held.promise;
      return [];
    },
    send: async (_, msg) => {
      messages.push(msg);
      return messages.length === 1 ? { ok: false, status: 503 } : { ok: true, status: 201 };
    }
  });
  await engine.tick();
  now += 45_000;
  store.add(makeInput({ lineId: "slow" }), now);
  const round = engine.tick();
  try {
    assert.equal(messages.length, 1);
    now += 15_000;
    await Promise.all([engine.tick(), engine.tick()]);
    assert.equal(slowChecks, 1);
    assert.deepEqual(messages, [messages[0], messages[0]]);
    assert.equal(first.status, "fired");
  } finally {
    held.resolve();
    await round;
  }
});

test("结果补写：推送成功后写盘短暂失败，无活跃提醒也会补写，重启不再发送", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-recover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ReminderStore(join(dir, "reminders.json"));
  const record = store.add(makeInput());
  const save = store.save.bind(store);
  let failed = false;
  store.save = async () => {
    if (record.status === "fired" && !failed) {
      failed = true;
      throw new Error("disk full");
    }
    await save();
  };
  let now = Date.now();
  let sends = 0;
  const deps = {
    store, now: () => now, check: async () => [{ order: 5 }],
    send: async () => { sends++; return { ok: true, status: 201 }; }
  };
  const engine = new ReminderEngine(deps);
  await engine.tick();
  assert.equal(failed, true);
  assert.equal(record.status, "fired");
  now += 60_000;
  await engine.tick();
  const restored = new ReminderStore(store.filePath);
  await restored.load();
  await new ReminderEngine({ ...deps, store: restored }).tick();
  assert.equal(sends, 1);
  assert.equal(restored.reminders[0].status, "fired");
  assert.equal(restored.reminders[0].pendingDelivery, undefined);
});

for (const failure of [false, true]) {
  test(`重设规则：同毫秒重设后旧查询的${failure ? "错误" : "到站结果"}不能写入新提醒`, async () => {
    const now = Date.now();
    const store = new ReminderStore("unused");
    store.save = async () => {};
    const input = makeInput();
    const record = store.add(input, now);
    let checks = 0, sends = 0;
    const engine = new ReminderEngine({
      store, now: () => now,
      check: async () => {
        if (++checks === 1) {
          store.add({ ...input, stationName: "新站" }, now);
          if (failure) throw new Error("stale");
        }
        return [{ order: 5 }];
      },
      send: async () => { sends++; return { ok: true, status: 201 }; }
    });
    await engine.tick();
    assert.equal(sends, 0);
    assert.equal(record.lastError, undefined);
    assert.equal(record.lastCheckedAt, undefined);
    assert.equal(record.status, "active");
    await engine.tick();
    assert.equal(checks, 2);
    assert.equal(sends, 1);
    assert.equal(record.status, "fired");
  });
}

test("跨轮查询：B 阻塞 36 秒时，A 在 15 秒到站只触发一次，B 无重叠", async () => {
  const start = Date.now();
  let elapsed = 0, sends = 0;
  const store = new ReminderStore("unused");
  store.save = async () => {};
  const fast = store.add(makeInput({ lineId: "A" }), start);
  store.add(makeInput({ lineId: "B" }), start);
  const held = Promise.withResolvers<void>();
  const checks: string[] = [];
  const engine = new ReminderEngine({
    store, now: () => start + elapsed * 1000,
    check: async (r) => {
      checks.push(r.lineId + elapsed);
      if (r.lineId === "B") { await held.promise; return []; }
      return elapsed >= 12 && elapsed < 34 ? [{ order: 5 }] : [];
    },
    send: async () => { sends++; return { ok: true, status: 201 }; }
  });
  const first = engine.tick();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (elapsed of [15, 30]) await engine.tick();
    assert.deepEqual(checks, ["A0", "B0", "A15"]);
    assert.equal(fast.status, "fired");
    assert.equal(sends, 1);
  } finally {
    elapsed = 36;
    held.resolve();
    await first;
  }
});

test("入队后重设规则不能沿用其他客户端在重设前发出的同线路查询", async () => {
  const store = new ReminderStore("unused");
  store.save = async () => {};
  for (let i = 0; i < 8; i++) store.add(makeInput({ lineId: String(i) }));
  const input = makeInput({ clientId: "other", lineId: "0" });
  const last = store.add(input);
  const held = Promise.withResolvers<void>();
  let checks = 0, sends = 0;
  const engine = new ReminderEngine({
    store,
    check: async (r) => {
      if (r.lineId === "0") checks++;
      await held.promise;
      return r.lineId === "0" ? [{ order: 5 }] : [];
    },
    send: async () => { sends++; return { ok: true, status: 201 }; }
  });
  const first = engine.tick();
  store.add(input);
  held.resolve();
  await first;
  assert.equal(checks, 1);
  assert.equal(sends, 1);
  assert.equal(last.status, "active");
  assert.equal(last.lastCheckedAt, undefined);
  await engine.tick();
  assert.equal(checks, 2);
  assert.equal(sends, 2);
  assert.equal(last.status, "fired");
});

test("跨轮共享 8 个名额，排队中通过持久化重设的规则不使用旧快照", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-queued-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ReminderStore(join(dir, "reminders.json"));
  for (let i = 0; i < 8; i++) store.add(makeInput({ lineId: String(i) }));
  const queued = makeInput({ lineId: "queued" });
  const original = store.add(queued);
  const held = Promise.withResolvers<void>();
  const checks: string[] = [];
  let sends = 0;
  const engine = new ReminderEngine({
    store,
    check: async (r) => {
      checks.push(r.lineId);
      await held.promise;
      return r.lineId === "queued" ? [{ order: 5 }] : [];
    },
    send: async () => { sends++; return { ok: true, status: 201 }; }
  });
  const first = engine.tick();
  const current = await store.commit((draft) => draft.add({ ...queued, ttlMinutes: 90 }));
  assert.equal(current.id, original.id);
  await store.commit((draft) => draft.add(makeInput({ lineId: "new" })));
  const second = engine.tick();
  assert.equal(checks.length, 8);
  held.resolve();
  await Promise.all([first, second]);
  assert.equal(sends, 0);
  assert.equal(current.lastCheckedAt, undefined);
  assert.equal(checks.filter((line) => line === "new").length, 1);
  await engine.tick();
  assert.equal(sends, 1);
  assert.equal(current.status, "fired");
});

test("HTTP 写入草稿时读取和轮询只看到已提交记录，同时完成的推送不会被覆盖", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-commit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ReminderStore(join(dir, "reminders.json"));
  const first = store.add(makeInput());
  const sending = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  const checks: string[] = [];
  const engine = new ReminderEngine({
    store,
    check: async (r) => { checks.push(r.lineId); return [{ order: 5 }]; },
    send: async () => {
      sending.resolve();
      await sent.promise;
      return { ok: true, status: 201 };
    }
  });
  const firstRound = engine.tick();
  await sending.promise;
  const staged = Promise.withResolvers<void>();
  const adding = store.commit((draft) => {
    const record = draft.add(makeInput({ lineId: "second" }));
    staged.resolve();
    return record;
  });
  await staged.promise;
  assert.deepEqual(store.listForClient(first.clientId), [first]);
  const secondRound = engine.tick();
  sent.resolve();
  const third = store.commit((draft) => draft.add(makeInput({ lineId: "third" })));
  await Promise.all([firstRound, secondRound, adding, third]);
  assert.deepEqual(checks, [first.lineId]);
  assert.equal(store.reminders[0], first);
  assert.equal(first.status, "fired");
  await store.load();
  assert.deepEqual(store.reminders.map((r) => [r.lineId, r.status]), [
    [first.lineId, "fired"], ["second", "active"], ["third", "active"]
  ]);
});
