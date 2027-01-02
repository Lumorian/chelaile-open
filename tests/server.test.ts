/**
 * 服务端 HTTP 层集成测试（离线）：鉴权、归属校验、限流、日志脱敏、推送测试不回显。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pollLocalReminders } from "../apps/web/src/lib/localReminders.ts";
import { createLocalReminderStore } from "../apps/web/src/lib/localReminderStore.ts";
import { ApiClientError } from "../apps/web/src/api.ts";
import { createServerReminderList } from "../apps/web/src/lib/serverReminderList.ts";
import type { WebReminder } from "../apps/web/src/store.tsx";
import type { ChelaileClient } from "../packages/protocol/src/index.ts";
import { createApp } from "../packages/server/src/app.ts";
import { ReminderEngine, ReminderStore, validateReminderInput } from "../packages/server/src/reminders.ts";
import { generateVapidKeys, toBase64Url } from "../packages/server/src/webpush.ts";
import type { PushSendResult } from "../packages/server/src/webpush.ts";

function makeSubscription(suffix = "device-1") {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const p256dh = toBase64Url(ecdh.getPublicKey());
  const auth = randomBytes(16).toString("base64url");
  return {
    endpoint: `https://fcm.googleapis.com/send/${suffix}`,
    keys: { p256dh, auth }
  };
}

function makePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientId: "spoofed-client",
    subscription: makeSubscription(),
    lineId: "line-38",
    lineName: "38路",
    cityId: "006",
    direction: 1,
    stationName: "人民广场",
    nextStationName: "下一站",
    stationOrder: 5,
    advance: 1,
    kind: "alight",
    ttlMinutes: 60,
    ...overrides
  };
}

async function startApp(options: {
  logger?: (msg: string) => void;
  sendPush?: (sub: unknown, msg: unknown, vapid: unknown) => Promise<PushSendResult>;
  rateLimits?: Record<string, { limit: number; windowMs: number }>;
  store?: ReminderStore;
  webDist?: string;
  client?: ChelaileClient;
  now?: () => number;
}) {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-http-"));
  const store = options.store ?? new ReminderStore(join(dir, "reminders.json"));
  if (!options.store) await store.load();
  const app = createApp({
    store,
    vapid: { ...generateVapidKeys(), subject: "mailto:test@example.com" },
    authSecret: "test-auth-secret-at-least-16-chars",
    client: options.client ?? ({} as unknown as ChelaileClient),
    webDist: options.webDist ?? dir,
    logger: options.logger ?? (() => {}),
    logEnabled: true,
    rateLimits: options.rateLimits as never,
    sendPush: options.sendPush as never,
    now: options.now
  });
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("服务未监听端口");
  const base = `http://127.0.0.1:${address.port}`;
  const close = async () => {
    app.server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) =>
      app.server.close((err) => (err ? reject(err) : resolve()))
    );
    await rm(dir, { recursive: true, force: true });
  };
  return { app, store, base, close };
}

async function register(base: string): Promise<{ clientId: string; token: string }> {
  const res = await fetch(base + "/api/client/register", { method: "POST" });
  assert.equal(res.status, 201);
  const json = (await res.json()) as { ok: boolean; data: { clientId: string; token: string } };
  assert.equal(json.ok, true);
  return json.data;
}

test("HTTP 鉴权：匿名拒绝、token 归属优先于请求体 clientId、不能访问/删除他人提醒", async () => {
  const ctx = await startApp({});
  try {
    const anonymous = await fetch(ctx.base + "/api/reminders");
    assert.equal(anonymous.status, 401);
    const anonymousPost = await fetch(ctx.base + "/api/reminders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makePayload())
    });
    assert.equal(anonymousPost.status, 401);
    const badToken = await fetch(ctx.base + "/api/reminders", {
      headers: { Authorization: "Bearer not-a-valid-token" }
    });
    assert.equal(badToken.status, 401);

    const a = await register(ctx.base);
    const b = await register(ctx.base);
    assert.match(a.clientId, /^c-[0-9a-f]{32}$/);
    assert.notEqual(a.token, b.token);

    const createdRes = await fetch(ctx.base + "/api/reminders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + a.token },
      body: JSON.stringify(makePayload({ clientId: b.clientId }))
    });
    assert.equal(createdRes.status, 201);
    const created = (await createdRes.json()) as { ok: boolean; data: { reminder: Record<string, unknown> } };
    assert.equal(created.ok, true);
    assert.equal(ctx.store.reminders.length, 1);
    assert.equal(ctx.store.reminders[0].clientId, a.clientId, "必须使用 token 归属，忽略伪造 clientId");
    assert.notEqual(ctx.store.reminders[0].clientId, b.clientId);
    assert.equal("clientId" in created.data.reminder, false);
    assert.equal("subscription" in created.data.reminder, false);
    const reminderId = created.data.reminder.id as string;

    const listA = await fetch(ctx.base + "/api/reminders", {
      headers: { Authorization: "Bearer " + a.token }
    });
    const listAJson = (await listA.json()) as { data: { reminders: Record<string, unknown>[] } };
    assert.equal(listAJson.data.reminders.length, 1);
    assert.equal("clientId" in listAJson.data.reminders[0], false);
    assert.equal("subscription" in listAJson.data.reminders[0], false);

    const listB = await fetch(ctx.base + "/api/reminders", {
      headers: { Authorization: "Bearer " + b.token }
    });
    const listBJson = (await listB.json()) as { data: { reminders: Record<string, unknown>[] } };
    assert.equal(listBJson.data.reminders.length, 0);

    const deleteByB = await fetch(ctx.base + "/api/reminders/" + reminderId, {
      method: "DELETE",
      headers: { Authorization: "Bearer " + b.token }
    });
    assert.equal(deleteByB.status, 404);
    assert.equal(ctx.store.reminders.length, 1);

    const deleteByA = await fetch(ctx.base + "/api/reminders/" + reminderId, {
      method: "DELETE",
      headers: { Authorization: "Bearer " + a.token }
    });
    assert.equal(deleteByA.status, 200);
    assert.equal(ctx.store.reminders.length, 0);
  } finally {
    await ctx.close();
  }
});

test("HTTP 重设：取消先提交，迟到的 POST 不能重建或投递，也不能覆盖之后新建的同规则", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const headers = { Authorization: "Bearer " + token };
  const url = ctx.base + "/api/reminders";
  const payload = makePayload();
  const post = (body: unknown) => fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const original = (await (await post(payload)).json()).data.reminder;
  const reset = { ...payload, expectedId: original.id, lineName: "更新线路" };
  const updated = await post(reset);
  assert.equal(updated.status, 201);
  assert.equal((await updated.json()).data.reminder.id, original.id);
  assert.equal((await fetch(url + "/" + original.id, { method: "DELETE", headers })).status, 200);
  assert.equal((await post(reset)).status, 409);
  await ctx.store.load();
  assert.deepEqual(ctx.store.reminders, []);
  let sends = 0;
  await new ReminderEngine({
    store: ctx.store, check: async () => [{ order: 5 }],
    send: async () => { sends++; return { ok: true, status: 201 }; }
  }).tick();
  assert.equal(sends, 0);

  const fresh = (await (await post(payload)).json()).data.reminder;
  assert.notEqual(fresh.id, original.id);
  assert.equal((await post(reset)).status, 409);
  assert.equal((await post({ ...reset, expectedId: fresh.id, stationOrder: 6 })).status, 409);
  assert.equal((await post({ ...reset, expectedId: "" })).status, 400);
  await ctx.store.load();
  assert.deepEqual(ctx.store.reminders.map((r) => [r.id, r.lineName]), [[fresh.id, payload.lineName]]);
});

test("HTTP 订阅轮换：需要 token，只更新该客户端匹配 oldEndpoint 的提醒", async () => {
  const ctx = await startApp({});
  try {
    const a = await register(ctx.base);
    const oldSub = makeSubscription("old-a");
    const createRes = await fetch(ctx.base + "/api/reminders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + a.token },
      body: JSON.stringify(makePayload({ subscription: oldSub }))
    });
    assert.equal(createRes.status, 201);

    const newSub = makeSubscription("new-a");
    const noAuth = await fetch(ctx.base + "/api/push/refresh-subscription", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscription: newSub })
    });
    assert.equal(noAuth.status, 401);

    const mismatch = await fetch(ctx.base + "/api/push/refresh-subscription", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + a.token },
      body: JSON.stringify({ subscription: newSub, oldEndpoint: "https://fcm.googleapis.com/send/other" })
    });
    const mismatchJson = (await mismatch.json()) as { data: { updated: number } };
    assert.equal(mismatch.status, 200);
    assert.equal(mismatchJson.data.updated, 0);
    assert.equal(ctx.store.reminders[0].subscription.endpoint, oldSub.endpoint);

    const ok = await fetch(ctx.base + "/api/push/refresh-subscription", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + a.token },
      body: JSON.stringify({ subscription: newSub, oldEndpoint: oldSub.endpoint })
    });
    const okJson = (await ok.json()) as { data: { updated: number } };
    assert.equal(ok.status, 200);
    assert.equal(okJson.data.updated, 1);
    assert.equal(ctx.store.reminders[0].subscription.endpoint, newSub.endpoint);
  } finally {
    await ctx.close();
  }
});

test("HTTP /api/push/test：需鉴权、限流、失败不回显上游状态/订阅状态", async () => {
  let sendCalls = 0;
  const ctx = await startApp({
    sendPush: async () => {
      sendCalls += 1;
      return { ok: false, status: 502, error: "upstream internal detail" };
    }
  });
  try {
    const noAuth = await fetch(ctx.base + "/api/push/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeSubscription())
    });
    assert.equal(noAuth.status, 401);
    assert.equal(sendCalls, 0);

    const creds = await register(ctx.base);
    const res = await fetch(ctx.base + "/api/push/test", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + creds.token },
      body: JSON.stringify(makeSubscription())
    });
    assert.equal(res.status, 502);
    assert.equal(sendCalls, 1);
    const text = await res.text();
    assert.equal(text.includes("pushServiceStatus"), false);
    assert.equal(text.includes("upstream internal detail"), false);
    assert.deepEqual(JSON.parse(text), { ok: false, error: "推送服务请求失败，请稍后再试" });
  } finally {
    await ctx.close();
  }

  const goneCtx = await startApp({
    sendPush: async () => ({ ok: false, status: 410, gone: true, error: "gone" })
  });
  try {
    const creds = await register(goneCtx.base);
    const res = await fetch(goneCtx.base + "/api/push/test", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + creds.token },
      body: JSON.stringify(makeSubscription())
    });
    assert.equal(res.status, 410);
    assert.deepEqual(await res.json(), { ok: false, error: "推送订阅已失效，请重新开启通知" });
  } finally {
    await goneCtx.close();
  }
});

test("HTTP 限流：写接口超过限制返回 429 与 Retry-After", async () => {
  const ctx = await startApp({
    rateLimits: { write: { limit: 2, windowMs: 60_000 } }
  });
  try {
    const creds = await register(ctx.base);
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(ctx.base + "/api/reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + creds.token },
        body: JSON.stringify(makePayload({ stationOrder: i + 1 }))
      });
      assert.equal(res.status, 201);
    }
    const limited = await fetch(ctx.base + "/api/reminders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + creds.token },
      body: JSON.stringify(makePayload({ stationOrder: 3 }))
    });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("Retry-After")) >= 1);
    assert.deepEqual(await limited.json(), { ok: false, error: "请求过于频繁，请稍后再试" });
  } finally {
    await ctx.close();
  }
});

test("HTTP 日志脱敏：只记录 pathname，不记录 query/token/Authorization", async () => {
  const logs: string[] = [];
  const ctx = await startApp({ logger: (msg) => logs.push(msg) });
  try {
    const creds = await register(ctx.base);
    const res = await fetch(
      ctx.base + "/api/reminders?clientId=secret-client&access_token=" + encodeURIComponent(creds.token),
      { headers: { Authorization: "Bearer " + creds.token } }
    );
    assert.equal(res.status, 200);
    assert.ok(logs.length > 0, "应产生访问日志");
    const joined = logs.join("\n");
    assert.equal(joined.includes("secret-client"), false);
    assert.equal(joined.includes(creds.token), false);
    assert.equal(joined.includes("Bearer"), false);
    assert.match(joined, /^GET \/api\/reminders 200 \d+ms$/m);
  } finally {
    await ctx.close();
  }
});

test("HTTP 线路详情缓存：key 区分城市与方向，同一请求命中缓存", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const fakeClient = {
    getLineDetail: async (params: Record<string, unknown>) => {
      calls.push(params);
      return {
        line: { lineId: params.lineId, name: params.lineName, startSn: "A", endSn: "B" },
        stations: [],
        buses: [{ order: 2, distanceToSc: 100 }],
        targetOrder: Number(params.targetOrder) || 0
      };
    }
  } as unknown as ChelaileClient;
  const ctx = await startApp({ client: fakeClient });
  try {
    const query = (cityId: string, direction: number) =>
      `/api/line/L1/detail?cityId=${cityId}&lineName=38&direction=${direction}&stationName=A&nextStationName=B&targetOrder=0`;
    const first = await fetch(ctx.base + query("006", 0));
    assert.equal(first.status, 200);
    const firstJson = (await first.json()) as { cached: boolean };
    assert.equal(firstJson.cached, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cityId, "006");
    assert.equal(calls[0].direction, "0");

    // 完全相同请求命中缓存
    const hit = await fetch(ctx.base + query("006", 0));
    const hitJson = (await hit.json()) as { cached: boolean };
    assert.equal(hitJson.cached, true);
    assert.equal(calls.length, 1);

    // 相反方向不得复用缓存
    const opposite = await fetch(ctx.base + query("006", 1));
    assert.equal(opposite.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].direction, "1");
    const oppositeJson = (await opposite.json()) as { cached: boolean };
    assert.equal(oppositeJson.cached, false);

    // 不同城市不得复用缓存
    const otherCity = await fetch(ctx.base + query("010", 1));
    assert.equal(otherCity.status, 200);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].cityId, "010");
    const otherCityJson = (await otherCity.json()) as { cached: boolean };
    assert.equal(otherCityJson.cached, false);
  } finally {
    await ctx.close();
  }
});

for (const reset of [false, true]) {
  test(`HTTP 前台提醒：排除${reset ? "重设前的在途请求，避免漏报" : "创建前的缓存，避免误报"}`, async (t) => {
    const start = Date.now();
    let now = start + 2700;
    t.mock.method(Date, "now", () => now);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const client = {
      async getLineDetail() {
        if (++calls === 1) {
          started.resolve();
          if (reset) await release.promise;
          return { buses: [{ order: reset ? 4 : 5 }] };
        }
        return { buses: [{ order: reset ? 5 : 6 }] };
      }
    } as unknown as ChelaileClient;
    const ctx = await startApp({ client });
    t.after(ctx.close);
    const url = ctx.base + "/api/line/L/detail?cityId=241&targetOrder=5";
    const page = fetch(url);
    await started.promise;
    if (!reset) await page;
    const rule: WebReminder = {
      id: "local-1", lineId: "L", lineName: "38", cityId: "241", direction: 0,
      stationName: "A", nextStationName: "B", stationOrder: 5, advance: 0, kind: "board",
      createdAt: start, expiresAt: start + 60_000, mode: "local", status: "active"
    };
    let rows: WebReminder[] = [
      { ...rule, id: "local-2", kind: "alight", advance: 1 },
      reset ? { ...rule, ruleSetAt: start + 5400 } : { ...rule, createdAt: start + 5400 }
    ];
    now = start + 15_000;
    let requests = 0;
    // 如果退化为等待旧请求，让测试能结束并报告错误的站序。
    const timeout = setTimeout(release.resolve, 1000);
    try {
      await pollLocalReminders({
        current: () => rows,
        change: async (edit) => { rows = edit(rows); },
        query: async (_, maxAgeMs) => {
          requests++;
          const res = await fetch(url + "&maxAgeMs=" + maxAgeMs);
          return (await res.json()).data.buses;
        }
      });
    } finally {
      clearTimeout(timeout);
      release.resolve();
      await page;
    }
    assert.equal(rows[1].status, reset ? "fired" : "active");
    assert.equal(!!rows[1].pendingAlert, reset);
    assert.equal(requests, 1, "同组不同规则只查一次");
    const hit = await fetch(url + "&maxAgeMs=9600");
    const snapshot = await hit.json();
    assert.equal(snapshot.cached, true);
    assert.equal(snapshot.data.buses[0].order, reset ? 5 : 6);
    assert.equal(calls, 2, "旧请求晚返回也不会覆盖新快照");
  });
}

test("HTTP 前台提醒：上一轮请求晚到 550ms，下一轮仍能捕获 8–26 秒的到站窗口", async (t) => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const client = {
    async getLineDetail() {
      const elapsed = now - start;
      return { buses: [{ order: elapsed < 8000 ? 4 : elapsed < 26000 ? 5 : 6 }] };
    }
  } as unknown as ChelaileClient;
  const ctx = await startApp({ client });
  t.after(ctx.close);
  const rule: WebReminder = {
    id: "local-1", lineId: "L", lineName: "38", cityId: "241", direction: 0,
    stationName: "A", nextStationName: "B", stationOrder: 5, advance: 0, kind: "board",
    createdAt: start - 60_000, expiresAt: start + 60_000, mode: "local", status: "active"
  };
  let rows: WebReminder[] = [rule];
  const observed: number[] = [];
  const alerts: string[] = [];
  for (const elapsed of [1, 15001, 30001]) {
    now = start + elapsed;
    await pollLocalReminders({
      current: () => rows,
      change: async (edit) => { rows = edit(rows); },
      query: async (_, maxAgeMs) => {
        if (elapsed === 1) now += 550;
        const res = await fetch(ctx.base + "/api/line/L/detail?cityId=241&targetOrder=5&maxAgeMs=" + maxAgeMs);
        const { data } = await res.json();
        observed.push(data.buses[0].order);
        return data.buses;
      },
      notify: async (alert) => { alerts.push(alert.id); }
    });
  }
  assert.deepEqual(observed, [4, 5], "第二轮到站后停止查询");
  assert.deepEqual(alerts, [rule.id]);
  assert.equal(rows[0].firedAt, start + 15001);
});

test("上游 HTTP 503 映射为 502，异常和访问日志均不含坐标、用户或查询参数", async (t) => {
  const { HttpError } = await import("../packages/protocol/src/http.ts");
  const logs: string[] = [];
  const query = "?lat=24.813761&lng=113.591965&userId=private-id";
  const fail = async () => { throw new HttpError(503, "https://example.org/upstream" + query); };
  const client = { getNearbyLines: fail, getLineDetail: fail, locateCity: fail } as unknown as ChelaileClient;
  const ctx = await startApp({ logger: (message) => logs.push(message), client });
  t.after(ctx.close);
  const statuses: number[] = [];
  for (const path of ["/api/nearby/lines", "/api/line/L1/detail", "/api/locate"]) {
    const res = await fetch(ctx.base + path + query);
    statuses.push(res.status);
    assert.deepEqual(await res.json(), { ok: false, error: "上游服务请求失败" });
  }
  assert.deepEqual(statuses, [502, 502, 502]);
  assert.doesNotMatch(logs.join("\n"), /\?|24\.813761|113\.591965|private-id|userId|example\.org/);
  assert.equal(logs.filter((s) => s.includes("/upstream") && s.includes("503")).length, 3);
  assert.equal(logs.filter((s) => /^GET \/api\/\S+ 502 \d+ms$/.test(s)).length, 3);
});

for (const sameEndpoint of [false, true]) {
  for (const source of ["SW", "页面启动"]) {
    test(`订阅乱序：页面先创建新规则，迟到的${source}同步仍迁移旧规则（${sameEndpoint ? "同端点换密钥" : "轮换端点"}）`, async (t) => {
      const ctx = await startApp({});
      t.after(ctx.close);
      const { token } = await register(ctx.base);
      const post = (path: string, body: unknown) => fetch(ctx.base + path, {
        method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify(body)
      });
      const old = { ...makeSubscription("a"), version: 11 };
      const rotation = { ...makeSubscription(sameEndpoint ? "a" : "b"), version: 12 };
      const latest = { ...rotation, version: 13 };
      for (const [lineId, subscription] of [["1", old], ["2", latest]] as const) {
        assert.equal((await post("/api/reminders", makePayload({ lineId, subscription }))).status, 201);
      }
      const refresh = async (oldEndpoint?: string, subscription = rotation) => {
        const res = await post("/api/push/refresh-subscription", { subscription, oldEndpoint });
        assert.equal(res.status, 200);
        return (await res.json()).data.updated;
      };
      await ctx.store.load();
      assert.equal(await refresh(makeSubscription("other").endpoint), 0);
      const endpoint = source === "SW" ? old.endpoint : undefined;
      if (!endpoint) {
        assert.equal(await refresh(undefined, { ...rotation, endpoint: makeSubscription("other").endpoint }), 0);
        assert.equal(await refresh(undefined, { ...rotation, keys: { ...rotation.keys, auth: old.keys.auth } }), 0);
        assert.equal(await refresh(undefined, { ...rotation, keys: { ...rotation.keys, p256dh: old.keys.p256dh } }), 0);
      }
      assert.equal(await refresh(endpoint), 1);
      assert.equal(await refresh(endpoint), 0);
      await ctx.store.load();
      assert.deepEqual(ctx.store.reminders.map((r) => r.subscription), [latest, latest]);
      await new ReminderEngine({
        store: ctx.store, check: async () => [{ order: 5 }],
        send: async (sub) => sub.keys.auth === latest.keys.auth
          ? { ok: true, status: 201 } : { ok: false, status: 410, gone: true }
      }).tick();
      await ctx.store.load();
      assert.deepEqual(ctx.store.reminders.map((r) => r.status), ["fired", "fired"]);
    });
  }

  test(`订阅乱序：SW ${sameEndpoint ? "同端点换密钥" : "轮换端点"}完成后，迟到的页面同步不能回滚订阅`, async (t) => {
    const ctx = await startApp({});
    t.after(ctx.close);
    const { token } = await register(ctx.base);
    const post = async (path: string, body: unknown) => fetch(ctx.base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(body)
    });
    const old = makeSubscription("a");
    const current = { ...makeSubscription(sameEndpoint ? "a" : "b"), version: 12 };
    const create = (subscription: unknown) => post("/api/reminders", makePayload({ subscription }));
    const refresh = async (subscription: unknown, oldEndpoint?: string) => {
      const res = await post("/api/push/refresh-subscription", { subscription, oldEndpoint });
      assert.equal(res.status, 200);
      return (await res.json()).data.updated;
    };
    assert.equal((await create(old)).status, 201);
    const delayed = { ...old, version: 11 };
    assert.equal(await refresh(current, old.endpoint), 1);
    await ctx.store.load();
    assert.equal(await refresh(delayed), 0);
    assert.equal(await refresh(old), 0);
    assert.equal((await create(delayed)).status, 201);
    assert.deepEqual(ctx.store.reminders[0].subscription, current);
    const latest = { ...makeSubscription("c"), version: 13 };
    assert.equal(await refresh(latest), 1);
    assert.deepEqual(ctx.store.reminders[0].subscription, latest);
    const bad = await post("/api/push/refresh-subscription", { subscription: { ...old, version: -1 } });
    assert.equal(bad.status, 400);
  });
}

for (const existing of [true, false]) {
  test(`迟到的新规则使用最新订阅，轮换时${existing ? "已有其他规则" : "尚无提醒"}且中途重启`, async (t) => {
    const ctx = await startApp({});
    t.after(ctx.close);
    const { token } = await register(ctx.base);
    const post = (path: string, body: unknown) => fetch(ctx.base + path, {
      method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify(body)
    });
    const old = { ...makeSubscription("old"), version: 11 };
    const latest = { ...makeSubscription("new"), version: 12 };
    const create = (lineId: string) => post("/api/reminders", makePayload({ lineId, subscription: old }));
    if (existing) assert.equal((await create("1")).status, 201);
    const refresh = await post("/api/push/refresh-subscription", { subscription: latest, oldEndpoint: old.endpoint });
    assert.equal(refresh.status, 200);
    assert.equal((await refresh.json()).data.updated, existing ? 1 : 0);
    await ctx.store.load();
    assert.equal((await create("2")).status, 201);
    await ctx.store.load();
    assert.deepEqual(ctx.store.reminders.map((r) => r.subscription), existing ? [latest, latest] : [latest]);
    await new ReminderEngine({
      store: ctx.store, check: async () => [{ order: 5 }],
      send: async (sub) => sub.endpoint === latest.endpoint
        ? { ok: true, status: 201 } : { ok: false, status: 410, gone: true }
    }).tick();
    assert.ok(ctx.store.reminders.every((r) => r.status === "fired"));
  });
}

for (const action of ["创建", "删除", "重设", "轮换", "升级", "撤销升级"]) {
  test(`HTTP ${action}写盘失败不改变已提交状态，重启后可以重试`, async (t) => {
    const ctx = await startApp({});
    t.after(ctx.close);
    const { token } = await register(ctx.base);
    const headers = { Authorization: "Bearer " + token };
    const post = (body: unknown, path = "/api/reminders") =>
      fetch(ctx.base + path, { method: "POST", headers, body: JSON.stringify(body) });
    const upgrade = action.includes("升级") ? await upgradeApi(ctx.base, token).prepareUpgrade() : undefined;
    const payload = makePayload({ subscription: { ...makeSubscription("old"), version: 1 }, upgradeId: upgrade?.upgradeId });
    if (action !== "创建" && action !== "升级") assert.equal((await post(payload)).status, 201);
    const before = structuredClone(ctx.store.reminders);
    const change = () => {
      if (action === "删除") return fetch(ctx.base + "/api/reminders/" + before[0].id, { method: "DELETE", headers });
      if (action === "撤销升级") return fetch(ctx.base + "/api/reminder-upgrades/" + upgrade!.upgradeId, { method: "DELETE", headers });
      if (action === "轮换") return post({ subscription: { ...makeSubscription("new"), version: 2 } }, "/api/push/refresh-subscription");
      return post({ ...payload, stationName: "新站名" });
    };
    // 允许写入临时文件，只让最后一步原子替换失败。
    const file = ctx.store.filePath;
    if (before.length) await rename(file, file + ".backup");
    await mkdir(file);
    assert.equal((await change()).status, 500);
    await rmdir(file);
    if (before.length) await rename(file + ".backup", file);
    const list = await fetch(ctx.base + "/api/reminders", { headers });
    assert.equal((await list.json()).data.reminders.length, before.length);
    assert.deepEqual(ctx.store.reminders, before);
    let sends = 0;
    if (action === "创建") {
      await new ReminderEngine({
        store: ctx.store, check: async () => [{ order: 5 }],
        send: async () => { sends++; return { ok: true, status: 201 }; }
      }).tick();
      assert.equal(sends, 0);
    }
    const restored = new ReminderStore(file);
    await restored.load();
    assert.deepEqual(restored.reminders, before);
    assert.equal((await change()).status, ["删除", "轮换", "撤销升级"].includes(action) ? 200 : 201);
    await ctx.store.load();
    if (action === "删除" || action === "撤销升级") assert.equal(ctx.store.reminders.length, 0);
    else if (action === "轮换") assert.equal(ctx.store.reminders[0].subscription.version, 2);
    else assert.equal(ctx.store.reminders[0].stationName, "新站名");
  });
}

function sharedLocalStorage(t: import("node:test").TestContext, initial: WebReminder[]) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const data = new Map([["chelaile.localReminders", JSON.stringify(initial)]]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) }
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
}

function upgradeApi(base: string, token: string) {
  const headers = { Authorization: "Bearer " + token };
  const url = base + "/api/reminder-upgrades";
  return {
    async prepareUpgrade(): Promise<{ clientId: string; upgradeId: string }> {
      const res = await fetch(url, { method: "POST", headers });
      assert.equal(res.status, 201);
      return (await res.json()).data;
    },
    async cancelUpgrade(id: string): Promise<{ clientId: string; removedId?: string }> {
      const res = await fetch(url + "/" + id, { method: "DELETE", headers });
      assert.equal(res.status, 200);
      return (await res.json()).data;
    },
    async claimUpgrade(id: string): Promise<{ server: boolean }> {
      const res = await fetch(url + "/" + id + "/claim", { method: "POST", headers });
      assert.equal(res.status, 200);
      return (await res.json()).data;
    }
  };
}

for (const upgrade of [false, true]) {
  test(`HTTP 提醒：${upgrade ? "升级本地提醒" : "首次列表延迟时重设"}期间取消，重载后无记录且不投递`, async (t) => {
    const ctx = await startApp({});
    t.after(ctx.close);
    const { token } = await register(ctx.base);
    const headers = { Authorization: "Bearer " + token };
    const url = ctx.base + "/api/reminders";
    const payload = makePayload();
    const post = async (expectedId?: string, upgradeId?: string): Promise<WebReminder> => {
      const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, expectedId, upgradeId }) });
      assert.equal(response.status, 201);
      return { ...(await response.json()).data.reminder, mode: "push" };
    };
    const record = upgrade
      ? { ...payload, id: "local-A", createdAt: Date.now(), expiresAt: Date.now() + 60_000, mode: "local", status: "active" } as WebReminder
      : await post();
    let rows: WebReminder[] = [];
    sharedLocalStorage(t, upgrade ? [record] : []);
    const local = createLocalReminderStore();
    const deleted: string[] = [];
    const upgrades = upgradeApi(ctx.base, token);
    const list = createServerReminderList((next) => { rows = next; }, local, {
      ...upgrades,
      async cancelUpgrade(id) {
        const result = await upgrades.cancelUpgrade(id);
        assert.ok(result.removedId);
        deleted.push(result.removedId);
        return result;
      }
    });
    const first = Promise.withResolvers<WebReminder[]>();
    const opening = list.refresh(() => first.promise);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let called = false;
    const create = list.create(record, assert.fail, (save) => save(async (expectedId, upgradeId) => {
      called = true;
      entered.resolve();
      assert.equal(expectedId, upgrade ? undefined : record.id);
      await release.promise;
      assert.equal(!!upgradeId, upgrade);
      return post(expectedId, upgradeId);
    }));
    const response = await fetch(url, { headers });
    assert.equal(called, false);
    first.resolve((await response.json()).data.reminders);
    await opening;
    await entered.promise;
    const cancel = list.cancel(record, async (id) => {
      deleted.push(id);
      assert.equal((await fetch(url + "/" + id, { method: "DELETE", headers })).status, 200);
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(deleted, []);
    assert.equal(local.current("real").length, Number(upgrade));
    release.resolve();
    await create;
    assert.equal(await cancel, true);
    assert.equal(deleted.length, 1);
    assert.deepEqual(local.current("real"), []);
    assert.deepEqual(rows, []);
    await ctx.store.load();
    assert.deepEqual(ctx.store.reminders, []);
    let sent = 0;
    await new ReminderEngine({
      store: ctx.store, check: async () => [{ order: 5 }],
      send: async () => { sent++; return { ok: true, status: 201 }; }
    }).tick();
    assert.equal(sent, 0);
  });
}

for (const scenario of ["201 丢失后同页取消", "201 丢失后重开页面取消", "跨页先取消后提交", "跨页先提交后取消，201 迟到"]) {
  test(`HTTP 本地升级：${scenario}，重新加载后没有记录且投递 0 次`, async (t) => {
    const ctx = await startApp({});
    t.after(ctx.close);
    const { token } = await register(ctx.base);
    const headers = { Authorization: "Bearer " + token };
    const upgrades = upgradeApi(ctx.base, token);
    const payload = makePayload();
    const source = {
      ...payload, id: "local-A", ruleVersion: "v1", mode: "local", status: "active",
      createdAt: Date.now(), expiresAt: Date.now() + 60_000
    } as WebReminder;
    sharedLocalStorage(t, [source]);
    const open = () => {
      const local = createLocalReminderStore();
      let rows: WebReminder[] = [];
      const list = createServerReminderList((next) => { rows = next; }, local, upgrades);
      return { list, local, rows: () => rows };
    };
    const a = open(), b = open();
    const url = ctx.base + "/api/reminders";
    const load = async () => {
      const data = (await (await fetch(url, { headers })).json()).data as {
        reminders: WebReminder[];
        ruleVersions?: Record<string, number>;
      };
      return {
        reminders: data.reminders.map((r) => ({ ...r, mode: "push" as const, serverRuleVersion: r.ruleVersion })),
        ruleVersions: data.ruleVersions
      };
    };
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pause = () => { held.resolve(); return release.promise; };
    const before = scenario === "跨页先取消后提交";
    const lost = scenario.startsWith("201 丢失");
    const create = a.list.create(source, load, (save) => save(async (expectedId, upgradeId) => {
      assert.ok(upgradeId);
      assert.equal(b.local.current("real")[0].pendingUpgrade?.upgradeId, upgradeId);
      if (before) await pause();
      const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, expectedId, upgradeId }) });
      assert.equal(response.status, before ? 409 : 201);
      const json = await response.json();
      if (!response.ok) throw new ApiClientError(json.error, response.status);
      if (lost) throw new TypeError("响应丢失");
      await pause();
      return { ...json.data.reminder, mode: "push" };
    }));
    if (lost) {
      await assert.rejects(create, /响应丢失/); // 等待原页面写队列清空后再取消
      await ctx.store.load();
      assert.equal(ctx.store.reminders.length, 1);
      // 升级结果不明确时已立即按升级 ID 核对，本地副本移除并出现服务端记录。
      assert.deepEqual(open().local.current("real"), []);
      const page = scenario.includes("同页") ? a : open();
      if (!scenario.includes("同页")) await page.list.refresh(load);
      const pushed = page.rows().find((r) => r.mode === "push");
      assert.ok(pushed);
      const deleted = await page.list.cancel(pushed, async (id) => {
        const res = await fetch(url + "/" + id, { method: "DELETE", headers });
        assert.equal(res.status, 200);
        return (await res.json()).data;
      });
      assert.equal(deleted, true);
      await a.list.refresh(load);
    } else {
      await held.promise;
      assert.equal(ctx.store.reminders.length, before ? 0 : 1);
      const cancelFrom = scenario.includes("同页") ? a : b;
      // 使用其它页面尚未收到 storage 通知时看到的旧行。
      assert.equal(await cancelFrom.list.cancel(source, assert.fail), true);
    }
    assert.deepEqual(open().local.current("real"), []);
    assert.deepEqual(ctx.store.reminders, []);
    release.resolve();
    if (before) await assert.rejects(create, /已取消/);
    else if (!lost) assert.equal(await create, undefined);
    assert.deepEqual(a.rows(), []);
    assert.deepEqual(open().local.current("real"), []);
    const restored = new ReminderStore(ctx.store.filePath);
    await restored.load();
    assert.deepEqual(restored.reminders, []);
    let sends = 0;
    await new ReminderEngine({
      store: restored, check: async () => [{ order: 5 }],
      send: async () => { sends++; return { ok: true, status: 201 }; }
    }).tick();
    assert.equal(sends, 0);
  });
}

test("HTTP 升级 ID 绑定客户端，重试不重复创建，旧操作不能删除或覆盖新版本", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const a = await register(ctx.base), b = await register(ctx.base);
  const owner = upgradeApi(ctx.base, a.token);
  const ticket = await owner.prepareUpgrade();
  const payload = makePayload();
  const post = (token: string, extra: object) => fetch(ctx.base + "/api/reminders", {
    method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify({ ...payload, ...extra })
  });
  assert.equal((await fetch(ctx.base + "/api/reminder-upgrades", { method: "POST" })).status, 401);
  assert.equal((await fetch(ctx.base + "/api/reminder-upgrades/" + ticket.upgradeId, { method: "DELETE" })).status, 401);
  assert.equal((await post(b.token, ticket)).status, 409);
  await upgradeApi(ctx.base, b.token).cancelUpgrade(ticket.upgradeId);
  assert.equal((await post(a.token, ticket)).status, 201);
  const first = structuredClone(ctx.store.reminders[0]);
  await ctx.store.load();
  assert.equal((await post(a.token, { ...ticket, ttlMinutes: 120 })).status, 201);
  assert.deepEqual(ctx.store.reminders, [first]);
  assert.equal((await post(a.token, { ...ticket, stationOrder: 6 })).status, 409);
  await upgradeApi(ctx.base, b.token).cancelUpgrade(ticket.upgradeId);
  assert.deepEqual(ctx.store.reminders, [first]);
  assert.equal((await post(a.token, { expectedId: first.id, stationName: "新站" })).status, 201);
  assert.equal((await owner.cancelUpgrade(ticket.upgradeId)).removedId, undefined);
  assert.equal((await post(a.token, ticket)).status, 409);
  await ctx.store.load();
  assert.equal(ctx.store.reminders.length, 1);
  assert.equal(ctx.store.reminders[0].stationName, "新站");
  const stale = await owner.prepareUpgrade();
  assert.equal((await post(a.token, stale)).status, 409);
  const deleted = await fetch(ctx.base + "/api/reminders/" + first.id, {
    method: "DELETE", headers: { Authorization: "Bearer " + a.token }
  });
  assert.equal(deleted.status, 200);
  assert.equal((await post(a.token, stale)).status, 409);
  assert.deepEqual(ctx.store.reminders, []);
});

test("HTTP 升级：未提交的 ID 重启失效，已落盘的撤销可以在丢响应后重试", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const upgrades = upgradeApi(ctx.base, token);
  const headers = { Authorization: "Bearer " + token };
  const post = (upgradeId: string) => fetch(ctx.base + "/api/reminders", {
    method: "POST", headers, body: JSON.stringify(makePayload({ upgradeId }))
  });
  const first = await upgrades.prepareUpgrade();
  const other = await upgrades.prepareUpgrade();
  assert.equal((await post(first.upgradeId)).status, 201);
  const id = ctx.store.reminders[0].id;
  await ctx.store.load();
  assert.equal((await post(other.upgradeId)).status, 409);
  assert.equal((await upgrades.cancelUpgrade(first.upgradeId)).removedId, id);
  await ctx.store.load();
  assert.equal((await upgrades.cancelUpgrade(first.upgradeId)).removedId, undefined);
  assert.equal((await post(first.upgradeId)).status, 409);
  assert.equal((await post(other.upgradeId)).status, 409);
  assert.deepEqual(ctx.store.reminders, []);
});

test("待升级 ID 有数量和时间上限，过期后不会占满容量或获准新建", () => {
  const store = new ReminderStore("unused.json", { maxTotalRecords: 1 });
  const now = Date.now();
  const first = store.prepareUpgrade("device", now);
  assert.throws(() => store.prepareUpgrade("other", now + 119_999), /已达上限/);
  const payload = makePayload({ clientId: "device", upgradeId: first });
  assert.throws(() => store.add(validateReminderInput(payload), now + 120_000), /已取消或升级状态/);
  assert.notEqual(store.prepareUpgrade("other", now + 120_000), first);
  assert.deepEqual(store.reminders, []);
});

test("HTTP 规则版本：读取后的取消会让迟到创建返回 409，重读列表后可重建", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const headers = { Authorization: "Bearer " + token };
  const url = ctx.base + "/api/reminders";
  const list = async () => (await (await fetch(url, { headers })).json()).data as {
    reminders: WebReminder[];
    ruleVersions: Record<string, number>;
  };
  const post = (extra: Record<string, unknown>) => fetch(url, {
    method: "POST", headers, body: JSON.stringify(makePayload(extra))
  });
  assert.deepEqual((await list()).ruleVersions, {});
  const createdRes = await post({ expectedRuleVersion: 0 });
  assert.equal(createdRes.status, 201);
  const created = (await createdRes.json()).data.reminder as WebReminder;
  assert.equal(created.ruleVersion, 1);
  const [key] = Object.keys((await list()).ruleVersions);
  assert.ok(key);
  assert.equal((await post({ expectedId: created.id, expectedRuleVersion: 0, stationName: "旧版本" })).status, 409);
  const deletedRes = await fetch(url + "/" + created.id, { method: "DELETE", headers });
  assert.equal(deletedRes.status, 200);
  assert.equal((await deletedRes.json()).data.ruleVersion, 2);
  // 旧页面在新建+取消之前读到的版本，迟到的 POST 既不能重建也不能覆盖取消。
  assert.equal((await post({ expectedRuleVersion: 0 })).status, 409);
  assert.equal((await post({ expectedRuleVersion: 1 })).status, 409);
  await ctx.store.load();
  assert.deepEqual(ctx.store.reminders, []);
  let sends = 0;
  await new ReminderEngine({
    store: ctx.store, check: async () => [{ order: 5 }],
    send: async () => { sends++; return { ok: true, status: 201 }; }
  }).tick();
  assert.equal(sends, 0);
  assert.equal((await list()).ruleVersions[key], 2);
  const freshRes = await post({ expectedRuleVersion: 2 });
  assert.equal(freshRes.status, 201);
  assert.equal((await freshRes.json()).data.reminder.ruleVersion, 3);
});

test("后台提醒列表：新建等待进行中的列表刷新，跨页取消后的迟到 POST 被拒绝且两页为空", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const headers = { Authorization: "Bearer " + token };
  const url = ctx.base + "/api/reminders";
  const input = {
    lineId: "line-38", lineName: "38路", cityId: "006", direction: 1,
    stationName: "人民广场", nextStationName: "下一站", stationOrder: 5, advance: 1, kind: "alight" as const
  };
  const payload = makePayload();
  const load = async () => {
    const data = (await (await fetch(url, { headers })).json()).data as {
      reminders: WebReminder[]; ruleVersions?: Record<string, number>;
    };
    return {
      reminders: data.reminders.map((r) => ({ ...r, mode: "push" as const, serverRuleVersion: r.ruleVersion })),
      ruleVersions: data.ruleVersions ?? {}
    };
  };
  const post = async (extra: Record<string, unknown>) => {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, ...extra }) });
    const json = await res.json();
    if (!res.ok) throw new ApiClientError(json.error, res.status);
    return { ...json.data.reminder, mode: "push" as const, serverRuleVersion: json.data.reminder.ruleVersion } as WebReminder;
  };
  const removePush = async (id: string) => {
    const res = await fetch(url + "/" + id, { method: "DELETE", headers });
    assert.equal(res.status, 200);
    return (await res.json()).data;
  };
  sharedLocalStorage(t, []);
  let rowsA: WebReminder[] = [];
  let rowsB: WebReminder[] = [];
  const a = createServerReminderList((next) => { rowsA = next; }, createLocalReminderStore());
  const b = createServerReminderList((next) => { rowsB = next; }, createLocalReminderStore());
  await a.refresh(load);
  assert.deepEqual(rowsA, []);
  await b.refresh(load);
  const created = await b.create(input, load, (save) => save(async (expectedId, upgradeId, expectedRuleVersion) => {
    assert.equal(expectedId, undefined);
    assert.equal(upgradeId, undefined);
    return post({ expectedId, upgradeId, expectedRuleVersion });
  }));
  assert.ok(created);
  assert.deepEqual(rowsB.map((r) => r.id), [created.id]);

  // A 打开面板，列表 GET 延迟；B 创建后 A 才拿到记录。
  const gate = Promise.withResolvers<void>();
  const opening = a.refresh(async () => {
    await gate.promise;
    return load();
  });
  const entered = Promise.withResolvers<void>();
  const releasePost = Promise.withResolvers<void>();
  let captured: { expectedId?: string; expectedRuleVersion?: number } | undefined;
  const creating = a.create(input, load, (save) => save(async (expectedId, upgradeId, expectedRuleVersion) => {
    captured = { expectedId, expectedRuleVersion };
    entered.resolve();
    await releasePost.promise;
    return post({ expectedId, expectedRuleVersion, upgradeId });
  }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(captured, undefined, "新建必须等待正在进行的列表刷新，不能按旧空列表直接提交");
  gate.resolve();
  await opening;
  await entered.promise;
  assert.deepEqual(captured, { expectedId: created.id, expectedRuleVersion: 1 });

  // B 在 A 的 POST 到达服务端前取消。
  assert.equal(await b.cancel(created, removePush), true);
  assert.deepEqual(rowsB, []);
  releasePost.resolve();
  await assert.rejects(creating, (err: unknown) => err instanceof ApiClientError && err.status === 409);
  await a.refresh(load);
  assert.deepEqual(rowsA, []);
  await ctx.store.load();
  assert.deepEqual(ctx.store.reminders, []);
  let sends = 0;
  await new ReminderEngine({
    store: ctx.store, check: async () => [{ order: 5 }],
    send: async () => { sends++; return { ok: true, status: 201 }; }
  }).tick();
  assert.equal(sends, 0);
  const restored = new ReminderStore(ctx.store.filePath);
  await restored.load();
  assert.deepEqual(restored.reminders, []);
});

test("HTTP 本地升级：201 丢失后立即核对移除本地副本，前台不重复投递本地通知", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const headers = { Authorization: "Bearer " + token };
  const upgrades = upgradeApi(ctx.base, token);
  const payload = makePayload();
  const source = {
    ...payload, id: "local-A", ruleVersion: "v1", mode: "local", status: "active",
    createdAt: Date.now(), expiresAt: Date.now() + 60_000
  } as WebReminder;
  sharedLocalStorage(t, [source]);
  const local = createLocalReminderStore();
  let rows: WebReminder[] = [];
  const list = createServerReminderList((next) => { rows = next; }, local, upgrades);
  const url = ctx.base + "/api/reminders";
  const load = async () => {
    const data = (await (await fetch(url, { headers })).json()).data as {
      reminders: WebReminder[]; ruleVersions?: Record<string, number>;
    };
    return {
      reminders: data.reminders.map((r) => ({ ...r, mode: "push" as const, serverRuleVersion: r.ruleVersion })),
      ruleVersions: data.ruleVersions ?? {}
    };
  };
  await list.refresh(load);
  const create = list.create(source, load, (save) => save(async (expectedId, upgradeId) => {
    assert.ok(upgradeId);
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, expectedId, upgradeId }) });
    assert.equal(res.status, 201);
    throw new TypeError("响应丢失");
  }));
  await assert.rejects(create, /响应丢失/);
  assert.deepEqual(local.current("real"), []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mode, "push");
  await ctx.store.load();
  assert.equal(ctx.store.reminders.length, 1);

  const notifications: string[] = [];
  await pollLocalReminders({
    current: () => local.current("real"),
    change: (edit) => local.change("real", edit),
    query: async () => [{ order: 5 }],
    notify: async (alert) => { notifications.push(alert.id); }
  });
  assert.deepEqual(notifications, []);
  let sends = 0;
  await new ReminderEngine({
    store: ctx.store, check: async () => [{ order: 5 }],
    send: async () => { sends++; return { ok: true, status: 201 }; }
  }).tick();
  assert.equal(sends, 1);
});

test("HTTP 规则版本：有历史行时保留对应版本，次日同一时间可重建同一提醒", async (t) => {
  let now = Date.now();
  const ctx = await startApp({ now: () => now });
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const headers = { Authorization: "Bearer " + token };
  const url = ctx.base + "/api/reminders";
  const payload = makePayload({ ttlMinutes: 90 });
  const post = (extra: Record<string, unknown>) => fetch(url, {
    method: "POST", headers, body: JSON.stringify({ ...payload, ...extra })
  });
  const list = async () => (await (await fetch(url, { headers })).json()).data as {
    reminders: WebReminder[];
    ruleVersions: Record<string, number>;
  };
  const createdRes = await post({ expectedRuleVersion: 0 });
  assert.equal(createdRes.status, 201);
  const created = (await createdRes.json()).data.reminder as WebReminder;
  assert.equal(created.ruleVersion, 1);

  // 模拟到站，提醒变为 fired。
  await new ReminderEngine({
    store: ctx.store,
    now: () => now,
    check: async () => [{ order: 5 }],
    send: async () => ({ ok: true, status: 201 })
  }).tick();
  assert.equal(ctx.store.reminders[0]?.status, "fired");

  // 24 小时后再运行一次引擎：规则版本原本被清理，但历史行仍在 24 小时保留期内。
  now += 24 * 3600 * 1000 + 60_000;
  await new ReminderEngine({
    store: ctx.store,
    now: () => now,
    check: async () => [],
    send: async () => ({ ok: true, status: 201 })
  }).tick();
  const data = await list();
  assert.equal(data.reminders.length, 1, "历史行仍在保留期内");
  assert.equal(data.reminders[0]?.status, "fired");
  const [key] = Object.keys(data.ruleVersions);
  assert.ok(key);
  assert.equal(data.ruleVersions[key], 1, "有历史行时保留规则版本");

  // 重新打开页面从历史行读回版本 1，点击同一选项重建应成功而不是 409。
  sharedLocalStorage(t, []);
  let rows: WebReminder[] = [];
  const clientList = createServerReminderList((next) => { rows = next; }, createLocalReminderStore());
  const load = async () => {
    const d = await list();
    return {
      reminders: d.reminders.map((r) => ({
        ...r, mode: "push" as const, serverRuleVersion: r.ruleVersion
      })),
      ruleVersions: d.ruleVersions
    };
  };
  await clientList.refresh(load);
  assert.deepEqual(rows.map((r) => r.id), [created.id]);
  const input = {
    lineId: "line-38", lineName: "38路", cityId: "006", direction: 1,
    stationName: "人民广场", nextStationName: "下一站", stationOrder: 5, advance: 1, kind: "alight" as const
  };
  const rebuilt = await clientList.create(input, load, (save) => save(async (expectedId, upgradeId, expectedRuleVersion) => {
    assert.equal(expectedId, undefined);
    assert.equal(upgradeId, undefined);
    assert.equal(expectedRuleVersion, 1);
    const res = await post({ expectedId, upgradeId, expectedRuleVersion });
    assert.equal(res.status, 201);
    const json = await res.json();
    return {
      ...json.data.reminder, mode: "push" as const, serverRuleVersion: json.data.reminder.ruleVersion
    };
  }));
  assert.ok(rebuilt);
  assert.equal(rebuilt?.ruleVersion, 2);
  assert.notEqual(rebuilt?.id, created.id);
});

test("HTTP 规则版本：取消后的旧版本隔日被回收，完整刷新后原标签页可重建", async (t) => {
  let now = Date.now();
  const ctx = await startApp({ now: () => now });
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const headers = { Authorization: "Bearer " + token };
  const url = ctx.base + "/api/reminders";
  const payload = makePayload();
  const input = {
    lineId: "line-38", lineName: "38路", cityId: "006", direction: 1,
    stationName: "人民广场", nextStationName: "下一站", stationOrder: 5, advance: 1, kind: "alight" as const
  };
  const load = async () => {
    const data = (await (await fetch(url, { headers })).json()).data as {
      reminders: WebReminder[];
      ruleVersions?: Record<string, number>;
    };
    return {
      reminders: data.reminders.map((r) => ({
        ...r, mode: "push" as const, serverRuleVersion: r.ruleVersion
      })),
      ruleVersions: data.ruleVersions ?? {}
    };
  };
  sharedLocalStorage(t, []);
  let rows: WebReminder[] = [];
  const list = createServerReminderList((next) => { rows = next; }, createLocalReminderStore());
  await list.refresh(load);
  const createPush = async (expectedRuleVersion: number): Promise<WebReminder> => {
    const res = await fetch(url, {
      method: "POST", headers, body: JSON.stringify({ ...payload, expectedRuleVersion })
    });
    assert.equal(res.status, 201);
    const json = await res.json();
    return {
      ...json.data.reminder, mode: "push" as const, serverRuleVersion: json.data.reminder.ruleVersion
    };
  };
  const created = await createPush(0);
  await list.refresh(load);
  assert.equal(await list.cancel(created, async (id) => {
    const res = await fetch(url + "/" + id, { method: "DELETE", headers });
    assert.equal(res.status, 200);
    return (await res.json()).data;
  }), true);
  assert.deepEqual(rows, []);
  // 原标签页仍记得删除后的版本 2；次日服务端回收版本后，完整刷新应清除它。
  now += 24 * 3600 * 1000 + 60_000;
  await new ReminderEngine({
    store: ctx.store,
    now: () => now,
    check: async () => [],
    send: async () => ({ ok: true, status: 201 })
  }).tick();
  await list.refresh(load);
  const createdAgain = await list.create(input, load, (save) => save(async (expectedId, upgradeId, expectedRuleVersion) => {
    assert.equal(expectedId, undefined);
    assert.equal(upgradeId, undefined);
    assert.equal(expectedRuleVersion, 0, "完整刷新后应清除服务端已回收的旧版本");
    const res = await fetch(url, {
      method: "POST", headers, body: JSON.stringify({ ...payload, expectedId, upgradeId, expectedRuleVersion })
    });
    assert.equal(res.status, 201);
    const json = await res.json();
    return {
      ...json.data.reminder, mode: "push" as const, serverRuleVersion: json.data.reminder.ruleVersion
    };
  }));
  assert.ok(createdAgain);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, createdAgain?.id);
});

test("后台提醒列表：跨页取消先于列表读取完成，已点击的重设不会变成新建", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const headers = { Authorization: "Bearer " + token };
  const url = ctx.base + "/api/reminders";
  const payload = makePayload();
  const input = {
    lineId: "line-38", lineName: "38路", cityId: "006", direction: 1,
    stationName: "人民广场", nextStationName: "下一站", stationOrder: 5, advance: 1, kind: "alight" as const
  };
  const load = async () => {
    const data = (await (await fetch(url, { headers })).json()).data as {
      reminders: WebReminder[];
      ruleVersions?: Record<string, number>;
    };
    return {
      reminders: data.reminders.map((r) => ({
        ...r, mode: "push" as const, serverRuleVersion: r.ruleVersion
      })),
      ruleVersions: data.ruleVersions ?? {}
    };
  };
  const removePush = async (id: string) => {
    const res = await fetch(url + "/" + id, { method: "DELETE", headers });
    assert.equal(res.status, 200);
    return (await res.json()).data;
  };
  sharedLocalStorage(t, []);
  let rowsA: WebReminder[] = [];
  let rowsB: WebReminder[] = [];
  const a = createServerReminderList((next) => { rowsA = next; }, createLocalReminderStore());
  const b = createServerReminderList((next) => { rowsB = next; }, createLocalReminderStore());
  const createdRes = await fetch(url, {
    method: "POST", headers, body: JSON.stringify({ ...payload, expectedRuleVersion: 0 })
  });
  assert.equal(createdRes.status, 201);
  const createdJson = await createdRes.json();
  const created: WebReminder = {
    ...createdJson.data.reminder, mode: "push", serverRuleVersion: createdJson.data.reminder.ruleVersion
  };
  await a.refresh(load);
  await b.refresh(load);
  assert.deepEqual(rowsA.map((r) => r.id), [created.id]);
  assert.deepEqual(rowsB.map((r) => r.id), [created.id]);

  // A 再次打开面板：列表 GET 暂缓在服务端读取之前，页面仍显示原记录。
  const gate = Promise.withResolvers<void>();
  const opening = a.refresh(async () => {
    await gate.promise;
    return load();
  });
  let posts = 0;
  const creating = a.create(input, load, (save) => save(async () => {
    posts += 1;
    assert.fail("目标被取消后不应再发出创建 POST");
  }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(posts, 0);

  // B 在 A 的 GET 读取前取消，A 尚未发出 POST。
  assert.equal(await b.cancel(created, removePush), true);
  assert.deepEqual(rowsB, []);
  gate.resolve();
  await opening;
  await assert.rejects(creating, /原提醒已取消或变更/);
  assert.equal(posts, 0);
  assert.deepEqual(rowsA, []);

  await ctx.store.load();
  assert.deepEqual(ctx.store.reminders, []);
  let sends = 0;
  await new ReminderEngine({
    store: ctx.store, check: async () => [{ order: 5 }],
    send: async () => { sends++; return { ok: true, status: 201 }; }
  }).tick();
  assert.equal(sends, 0);
  const restored = new ReminderStore(ctx.store.filePath);
  await restored.load();
  assert.deepEqual(restored.reminders, []);
});

test("HTTP 升级裁决：提交前认领作废授权，提交后认领保留服务端记录", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const a = await register(ctx.base);
  const b = await register(ctx.base);
  const headersA = { Authorization: "Bearer " + a.token };
  const url = ctx.base + "/api/reminders";
  const payload = makePayload();
  const prepare = async () => (await (await fetch(ctx.base + "/api/reminder-upgrades", {
    method: "POST", headers: headersA
  })).json()).data as { clientId: string; upgradeId: string };
  const claim = (token: string, id: string) => fetch(
    ctx.base + "/api/reminder-upgrades/" + id + "/claim",
    { method: "POST", headers: { Authorization: "Bearer " + token } }
  );
  const post = (token: string, extra: Record<string, unknown>) => fetch(url, {
    method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify({ ...payload, ...extra })
  });

  // 其他客户端无法认领或作废本客户端的升级授权。
  const bound = await prepare();
  assert.deepEqual((await (await claim(b.token, bound.upgradeId)).json()).data, { server: false });
  assert.equal((await post(a.token, { upgradeId: bound.upgradeId })).status, 201);
  const boundRecord = ctx.store.reminders[0];
  assert.ok(boundRecord);
  assert.equal((await fetch(url + "/" + boundRecord.id, { method: "DELETE", headers: headersA })).status, 200);

  // 未提交的升级：认领作废授权，之后的创建只能得到 409。
  const before = await prepare();
  assert.deepEqual((await (await claim(a.token, before.upgradeId)).json()).data, { server: false });
  assert.equal((await post(a.token, { upgradeId: before.upgradeId })).status, 409);
  assert.equal((await fetch(ctx.base + "/api/reminder-upgrades/" + before.upgradeId + "/claim", {
    method: "POST"
  })).status, 401);

  // 已提交的升级：认领返回服务端已负责，记录保留且不会重复创建。
  const after = await prepare();
  assert.equal((await post(a.token, { upgradeId: after.upgradeId })).status, 201);
  const claimed = await claim(a.token, after.upgradeId);
  assert.equal(claimed.status, 200);
  assert.deepEqual((await claimed.json()).data, { server: true });
  assert.equal(ctx.store.reminders.length, 1);
  assert.equal(ctx.store.reminders[0]?.upgradeId, after.upgradeId);
  assert.equal((await post(a.token, { upgradeId: after.upgradeId })).status, 201, "丢响应重试仍取回原记录");
  assert.equal(ctx.store.reminders.length, 1);

  // 已作废或未知的升级 ID 认领返回本地兜底。
  const used = await prepare();
  assert.deepEqual((await (await claim(a.token, used.upgradeId)).json()).data, { server: false });
  assert.deepEqual((await (await claim(a.token, used.upgradeId)).json()).data, { server: false });
});

test("HTTP 本地升级：升级提交在途时到站，按升级 ID 裁决只本地投递一次", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const headers = { Authorization: "Bearer " + token };
  const upgrades = upgradeApi(ctx.base, token);
  const payload = makePayload();
  const source: WebReminder = {
    ...payload, id: "local-A", ruleVersion: "v1", mode: "local", status: "active",
    createdAt: Date.now(), expiresAt: Date.now() + 60_000
  } as WebReminder;
  sharedLocalStorage(t, [source]);
  const local = createLocalReminderStore();
  let rows: WebReminder[] = [];
  const list = createServerReminderList((next) => { rows = next; }, local, upgrades);
  const url = ctx.base + "/api/reminders";
  const load = async () => {
    const data = (await (await fetch(url, { headers })).json()).data as {
      reminders: WebReminder[];
      ruleVersions?: Record<string, number>;
    };
    return {
      reminders: data.reminders.map((r) => ({
        ...r, mode: "push" as const, serverRuleVersion: r.ruleVersion
      })),
      ruleVersions: data.ruleVersions ?? {}
    };
  };
  await list.refresh(load);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const creating = list.create(source, load, (save) => save(async (expectedId, upgradeId) => {
    assert.ok(upgradeId);
    held.resolve();
    await release.promise; // 创建 POST 尚未进入服务端
    const res = await fetch(url, {
      method: "POST", headers, body: JSON.stringify({ ...payload, expectedId, upgradeId })
    });
    const json = await res.json();
    if (!res.ok) throw new ApiClientError(json.error, res.status);
    return {
      ...json.data.reminder, mode: "push" as const, serverRuleVersion: json.data.reminder.ruleVersion
    } as WebReminder;
  }));
  await held.promise;
  const pending = local.current("real")[0];
  assert.ok(pending?.pendingUpgrade, "升级已写入待确认 ID");

  // 到站时升级仍在提交：由服务端裁决作废授权，前台本地兜底投递一次。
  const notifications: string[] = [];
  await pollLocalReminders({
    current: () => local.current("real"),
    change: (edit) => local.change("real", edit),
    query: async () => [{ order: 5 }],
    confirm: (record) => list.confirmLocal(record, load),
    notify: async (alert, active) => { if (active()) notifications.push(alert.id); }
  });
  assert.deepEqual(notifications, [source.id]);
  const fired = local.current("real").find((r) => r.id === source.id);
  assert.equal(fired?.status, "fired");
  assert.equal(fired?.pendingUpgrade, undefined);

  // 放行 POST 后服务端已无升级授权，不会创建后台提醒。
  release.resolve();
  await assert.rejects(creating, (err: unknown) => err instanceof ApiClientError && err.status === 409);
  await ctx.store.load();
  assert.deepEqual(ctx.store.reminders, []);
  let sends = 0;
  await new ReminderEngine({
    store: ctx.store,
    check: async () => [{ order: 5 }],
    send: async () => { sends++; return { ok: true, status: 201 }; }
  }).tick();
  assert.equal(sends, 0);
  const restored = new ReminderStore(ctx.store.filePath);
  await restored.load();
  assert.deepEqual(restored.reminders, []);
});

test("HTTP 本地升级：服务端已创建时前台不再投递，创建失败时保留本地兜底", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const headers = { Authorization: "Bearer " + token };
  const upgrades = upgradeApi(ctx.base, token);
  const payload = makePayload();
  const url = ctx.base + "/api/reminders";
  const load = async () => {
    const data = (await (await fetch(url, { headers })).json()).data as {
      reminders: WebReminder[];
      ruleVersions?: Record<string, number>;
    };
    return {
      reminders: data.reminders.map((r) => ({
        ...r, mode: "push" as const, serverRuleVersion: r.ruleVersion
      })),
      ruleVersions: data.ruleVersions ?? {}
    };
  };

  // 情形一：服务端已经提交升级（例如 201 迟到），按升级 ID 裁决由服务端投递。
  const committedTicket = await upgrades.prepareUpgrade();
  const committedRes = await fetch(url, {
    method: "POST", headers,
    body: JSON.stringify({ ...payload, upgradeId: committedTicket.upgradeId })
  });
  assert.equal(committedRes.status, 201);
  const committed: WebReminder = {
    ...payload, id: "local-committed", ruleVersion: "v1", mode: "local", status: "active",
    createdAt: Date.now(), expiresAt: Date.now() + 60_000,
    pendingUpgrade: committedTicket
  } as WebReminder;
  sharedLocalStorage(t, [committed]);
  {
    const local = createLocalReminderStore();
    let rows: WebReminder[] = [];
    const list = createServerReminderList((next) => { rows = next; }, local, upgrades);
    const notifications: string[] = [];
    await pollLocalReminders({
      current: () => local.current("real"),
      change: (edit) => local.change("real", edit),
      query: async () => [{ order: 5 }],
      confirm: (record) => list.confirmLocal(record, load),
      notify: async (alert, active) => { if (active()) notifications.push(alert.id); }
    });
    assert.deepEqual(notifications, [], "服务端已创建时前台不重复通知");
    assert.deepEqual(local.current("real"), [], "本地副本按升级 ID 移除");
    assert.deepEqual(rows.map((r) => r.id), [ctx.store.reminders[0]?.id]);
  }
  let sends = 0;
  await new ReminderEngine({
    store: ctx.store,
    check: async () => [{ order: 5 }],
    send: async () => { sends++; return { ok: true, status: 201 }; }
  }).tick();
  assert.equal(sends, 1, "后台只发送一次");
  assert.equal(ctx.store.reminders[0]?.status, "fired");
});

test("HTTP 本地升级：升级请求确实失败时保留前台本地兜底", async (t) => {
  const ctx = await startApp({});
  t.after(ctx.close);
  const { token } = await register(ctx.base);
  const headers = { Authorization: "Bearer " + token };
  const upgrades = upgradeApi(ctx.base, token);
  const payload = makePayload();
  const url = ctx.base + "/api/reminders";
  const load = async () => {
    const data = (await (await fetch(url, { headers })).json()).data as {
      reminders: WebReminder[];
      ruleVersions?: Record<string, number>;
    };
    return {
      reminders: data.reminders.map((r) => ({
        ...r, mode: "push" as const, serverRuleVersion: r.ruleVersion
      })),
      ruleVersions: data.ruleVersions ?? {}
    };
  };
  const source: WebReminder = {
    ...payload, id: "local-failed", ruleVersion: "v2", mode: "local", status: "active",
    createdAt: Date.now(), expiresAt: Date.now() + 60_000
  } as WebReminder;
  sharedLocalStorage(t, [source]);
  const local = createLocalReminderStore();
  let rows: WebReminder[] = [];
  const list = createServerReminderList((next) => { rows = next; }, local, upgrades);
  await list.refresh(load);
  await assert.rejects(list.create(source, load, (save) => save(async () => {
    throw new TypeError("offline");
  })), /offline/);
  assert.ok(local.current("real")[0]?.pendingUpgrade);
  const notifications: string[] = [];
  await pollLocalReminders({
    current: () => local.current("real"),
    change: (edit) => local.change("real", edit),
    query: async () => [{ order: 5 }],
    confirm: (record) => list.confirmLocal(record, load),
    notify: async (alert, active) => { if (active()) notifications.push(alert.id); }
  });
  assert.deepEqual(notifications, [source.id]);
  assert.equal(rows.length, 0);
  assert.equal(local.current("real")[0]?.status, "fired");
  assert.equal(local.current("real")[0]?.pendingUpgrade, undefined);
  await ctx.store.load();
  assert.deepEqual(ctx.store.reminders, []);
  let sends = 0;
  await new ReminderEngine({
    store: ctx.store,
    check: async () => [{ order: 5 }],
    send: async () => { sends++; return { ok: true, status: 201 }; }
  }).tick();
  assert.equal(sends, 0);
});
