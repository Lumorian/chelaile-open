/**
 * 第二轮 PR 评审修复回归测试（离线，零网络）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createECDH, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AES_KEY,
  ChelaileClient,
  evaluateReminder,
  type BusInfo
} from "../packages/protocol/src/index.ts";
import {
  ReminderEngine,
  ReminderStore,
  ReminderValidationError,
  validateReminderInput,
  validateSubscription
} from "../packages/server/src/reminders.ts";
import type { ReminderInput } from "../packages/server/src/reminders.ts";
import { signClientToken, verifyClientToken } from "../packages/server/src/auth.ts";
import { RateLimiter } from "../packages/server/src/ratelimit.ts";
import { TtlCache } from "../packages/server/src/cache.ts";
import { generateVapidKeys, toBase64Url } from "../packages/server/src/webpush.ts";
import type { PushSendResult } from "../packages/server/src/webpush.ts";
import { createApp } from "../packages/server/src/app.ts";
import { ApiClientError, request } from "../apps/web/src/api.ts";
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
  trustProxy?: boolean;
  rateLimits?: Record<string, { limit: number; windowMs: number }>;
}) {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-http2-"));
  const store = new ReminderStore(join(dir, "reminders.json"));
  await store.load();
  const app = createApp({
    store,
    vapid: { ...generateVapidKeys(), subject: "mailto:test@example.com" },
    authSecret: "0123456789abcdef0123456789abcdef",
    client: {} as unknown as ChelaileClient,
    webDist: dir,
    logger: () => {},
    logEnabled: false,
    trustProxy: options.trustProxy,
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
