/**
 * 提醒协议 + 服务端 Store/Engine + Web Push 加密单元测试（离线，零网络）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ECDH, createECDH, createDecipheriv, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { evaluateReminder } from "../packages/protocol/src/index.ts";
import type { BusInfo } from "../packages/protocol/src/index.ts";
import {
  ReminderEngine,
  ReminderStore,
  ReminderValidationError,
  loadOrCreateVapid,
  validateReminderInput,
  validateSubscription
} from "../packages/server/src/reminders.ts";
import type { ReminderInput, ReminderRecord } from "../packages/server/src/reminders.ts";
import {
  buildVapidHeaders,
  encryptPushPayload,
  fromBase64Url,
  generateVapidKeys,
  isAllowedPushEndpoint,
  sendPush,
  toBase64Url
} from "../packages/server/src/webpush.ts";
import type { PushMessage } from "../packages/server/src/webpush.ts";

function fakeBus(partial: Partial<BusInfo>): BusInfo {
  return partial;
}

function makeUaKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const p256dh = toBase64Url(ecdh.getPublicKey());
  const auth = randomBytes(16).toString("base64url");
  return { ecdh, p256dh, auth, uaPublic: ecdh.getPublicKey() };
}

function makeSubscription() {
  const { p256dh, auth } = makeUaKeys();
  return {
    endpoint: "https://fcm.googleapis.com/send/device-1",
    keys: { p256dh, auth }
  };
}

function makeRawInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientId: "client-a",
    subscription: makeSubscription(),
    lineId: "line-38",
    lineName: "38路",
    cityId: "shaoguan",
    direction: 0,
    stationName: "韶关站",
    nextStationName: "下一站",
    stationOrder: 10,
    advance: 1,
    kind: "alight",
    ttlMinutes: 60,
    ...overrides
  };
}

function makeInput(overrides: Partial<ReminderInput> = {}): ReminderInput {
  return {
    clientId: "client-a",
    subscription: makeSubscription(),
    lineId: "line-38",
    lineName: "38路",
    cityId: "shaoguan",
    direction: 0,
    stationName: "韶关站",
    nextStationName: "下一站",
    stationOrder: 10,
    advance: 1,
    kind: "alight",
    ttlMinutes: 60,
    ...overrides
  };
}

/** 按 RFC 8291/8188 解密 encryptPushPayload 生成的请求体，验证字节级兼容性。 */
function decryptPushBody(body: Buffer, p256dh: string, auth: string, uaPrivate: ECDH) {
  assert.ok(body.length > 86, "推送体至少包含 86 字节头部");
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body.readUInt8(20);
  assert.equal(rs, 4096);
  assert.equal(idlen, 65);
  const asPublic = body.subarray(21, 86);
  const uaPublic = fromBase64Url(p256dh);
  assert.equal(asPublic.length, 65);
  assert.equal(asPublic[0], 0x04);
  assert.equal(uaPublic.length, 65);

  const sharedSecret = uaPrivate.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", sharedSecret, fromBase64Url(auth), keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));
  const ciphertext = body.subarray(86);
  assert.ok(ciphertext.length > 16);
  const encrypted = ciphertext.subarray(0, ciphertext.length - 16);
  const tag = ciphertext.subarray(ciphertext.length - 16);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  assert.equal(plaintext[plaintext.length - 1], 0x02, "明文应以 0x02 分隔符结尾");
  return plaintext.subarray(0, plaintext.length - 1).toString("utf8");
}

test("evaluateReminder：无车/车已过站/尚未接近均不触发", () => {
  const rule = { lineName: "38路", stationName: "韶关站", stationOrder: 10, advance: 1, kind: "alight" as const };
  assert.equal(evaluateReminder([], rule).fire, false);
  assert.equal(evaluateReminder([fakeBus({ order: 11 })], rule).fire, false);
  assert.equal(evaluateReminder([fakeBus({ order: 0 })], rule).fire, false);
  assert.equal(evaluateReminder([fakeBus({ order: 8 })], rule).fire, false);
  assert.equal(evaluateReminder([fakeBus({ order: Number.NaN })], rule).fire, false);
  assert.equal(evaluateReminder([fakeBus({ order: 5 })], { ...rule, stationOrder: 0 }).fire, false);
});

test("evaluateReminder：取离目标站最近的未过站车辆，并正确处理 advance", () => {
  const rule = { lineName: "38路", stationName: "韶关站", stationOrder: 10, advance: 1, kind: "alight" as const };
  const near = evaluateReminder([fakeBus({ order: 7 }), fakeBus({ order: 9 }), fakeBus({ order: 12 })], rule);
  assert.equal(near.fire, true);
  assert.equal(near.left, 1);
  assert.equal(near.title, "38路 下车提醒");
  assert.equal(near.body, "还有 1 站到「韶关站」，请准备下车");

  const withDistance = evaluateReminder([fakeBus({ order: 9, distanceToSc: 123.6 })], rule);
  assert.equal(withDistance.fire, true);
  assert.equal(withDistance.distanceMeters, 123.6);
  assert.equal(withDistance.body, "还有 1 站到「韶关站」，请准备下车，约 124 米");

  const boardRule = { lineName: "38路", stationName: "韶关站", stationOrder: 10, advance: 0, kind: "board" as const };
  const arrived = evaluateReminder([fakeBus({ order: 10 })], boardRule);
  assert.equal(arrived.fire, true);
  assert.equal(arrived.left, 0);
  assert.equal(arrived.title, "38路 到站提醒");
  assert.equal(arrived.body, "车辆即将到站「韶关站」，请准备上车");
  assert.equal(evaluateReminder([fakeBus({ order: 9 })], boardRule).fire, false);

  const alightArrived = evaluateReminder([fakeBus({ order: 10 })], rule);
  assert.equal(alightArrived.fire, true);
  assert.equal(alightArrived.body, "即将到达「韶关站」，请准备下车");
});

test("evaluateReminder：负数 advance 视为 0，distance 兜底字段与缺省站名", () => {
  const rule = { lineName: "", stationName: "X站", stationOrder: 3, advance: -2, kind: "board" as const };
  const res = evaluateReminder([fakeBus({ order: 3, distance: 50 })], rule);
  assert.equal(res.fire, true);
  assert.equal(res.title, "线路 到站提醒");
  assert.equal(res.distanceMeters, 50);
  const nanDistance = evaluateReminder([fakeBus({ order: 3, distance: Number.NaN })], rule);
  assert.equal(nanDistance.distanceMeters, undefined);
});

test("validateSubscription / validateReminderInput：合法与非法输入", () => {
  const raw = makeRawInput();
  const sub = validateSubscription(raw.subscription);
  assert.equal(sub.endpoint, "https://fcm.googleapis.com/send/device-1");

  const parsed = validateReminderInput(raw);
  assert.equal(parsed.direction, 0);
  assert.equal(parsed.kind, "alight");
  assert.equal(parsed.ttlMinutes, 60);
  assert.equal(validateReminderInput(makeRawInput({ kind: "board", advance: 0 })).advance, 0);
  assert.throws(() => validateReminderInput(makeRawInput({ advance: 0 })), ReminderValidationError);
  assert.equal(validateReminderInput(makeRawInput({ ttlMinutes: null })).ttlMinutes, 60);
  assert.equal(validateReminderInput(makeRawInput({ ttlMinutes: false })).ttlMinutes, 60);

  assert.equal(validateReminderInput(makeRawInput({ ttlMinutes: 999 })).ttlMinutes, 240);
  assert.equal(validateReminderInput(makeRawInput({ ttlMinutes: -3 })).ttlMinutes, 1);
  assert.equal(validateReminderInput(makeRawInput({ ttlMinutes: 12.6 })).ttlMinutes, 13);
  assert.equal(validateReminderInput(makeRawInput({ ttlMinutes: "abc" })).ttlMinutes, 60);
  assert.equal(validateReminderInput(makeRawInput({ ttlMinutes: undefined })).ttlMinutes, 60);
  assert.equal(validateReminderInput(makeRawInput({ direction: undefined })).direction, 0);
  assert.equal(validateReminderInput(makeRawInput({ kind: "board" })).kind, "board");
  assert.equal(validateReminderInput(makeRawInput({ nextStationName: 123, nextStationName2: "x" })).nextStationName, "");

  assert.throws(() => validateReminderInput(null), ReminderValidationError);
  assert.throws(() => validateReminderInput(makeRawInput({ kind: "other" })), ReminderValidationError);
  assert.throws(() => validateReminderInput(makeRawInput({ clientId: "   " })), ReminderValidationError);
  assert.throws(() => validateReminderInput(makeRawInput({ stationOrder: 0 })), ReminderValidationError);
  assert.throws(() => validateReminderInput(makeRawInput({ stationOrder: 1000 })), ReminderValidationError);
  assert.throws(() => validateReminderInput(makeRawInput({ stationOrder: "3.5" })), ReminderValidationError);
  assert.throws(() => validateReminderInput(makeRawInput({ advance: 21 })), ReminderValidationError);
  assert.throws(() => validateReminderInput(makeRawInput({ direction: 2 })), ReminderValidationError);
  assert.throws(() => validateSubscription({ ...sub, endpoint: "http://example.com/x" }), ReminderValidationError);
  assert.throws(() => validateSubscription({ ...sub, endpoint: "not a url" }), ReminderValidationError);
  assert.throws(() => validateSubscription({ ...sub, keys: { p256dh: "abc", auth: sub.keys.auth } }), ReminderValidationError);
  assert.throws(() => validateSubscription({ ...sub, keys: { p256dh: sub.keys.p256dh, auth: toBase64Url(randomBytes(15)) } }), ReminderValidationError);
});

test("ReminderStore：去重更新、数量上限、删除鉴权、列表排序、订阅轮换、持久化", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-reminders-"));
  const file = join(dir, "reminders.json");
  try {
    const store = new ReminderStore(file);
    await store.load();
    assert.deepEqual(store.reminders, []);

    const t0 = Date.now();
    const first = store.add(makeInput(), t0);
    const again = store.add(makeInput({ lineName: "38路（改）", nextStationName: "改", ttlMinutes: 30, clientId: "client-a" }), t0 + 5_000);
    assert.equal(again.id, first.id);
    assert.equal(store.reminders.length, 1);
    assert.equal(again.lineName, "38路（改）");
    assert.equal(again.expiresAt, t0 + 5_000 + 30 * 60_000);
    assert.equal(again.status, "active");

    // 不同规则（advance 不同）则新建
    const second = store.add(makeInput({ advance: 2 }), t0 + 6_000);
    assert.notEqual(second.id, first.id);

    // 已触发/过期的不参与去重
    first.status = "fired";
    const afterFired = store.add(makeInput(), t0 + 7_000);
    assert.notEqual(afterFired.id, first.id);

    // 删除必须匹配 clientId
    assert.equal(store.remove(afterFired.id, "client-b"), false);
    assert.equal(store.remove(afterFired.id, "client-a"), true);
    assert.equal(store.reminders.some((r) => r.id === afterFired.id), false);

    // 列表按创建时间倒序，仅当前 client
    const otherClient = store.add(makeInput({ clientId: "client-b", stationOrder: 5 }), t0 + 10_000);
    const listed = store.listForClient("client-a");
    assert.ok(listed.length >= 2);
    assert.ok(listed.every((r) => r.clientId === "client-a"));
    for (let i = 1; i < listed.length; i++) assert.ok(listed[i - 1].createdAt >= listed[i].createdAt);
    assert.equal(store.listForClient("client-b").length, 1);

    // 订阅轮换：只更新 active 且未过期记录，不复活 error/fired/expired
    const oldEndpoint = second.subscription.endpoint;
    second.status = "error";
    second.lastError = "旧错误";
    const replacement = { endpoint: "https://fcm.googleapis.com/send/new-device", keys: makeSubscription().keys };
    assert.equal(store.updateSubscription("client-b", replacement, oldEndpoint, t0 + 20_000), 1);
    assert.equal(otherClient.subscription.endpoint, replacement.endpoint);
    const activeClientA = store.reminders.filter((r) => r.clientId === "client-a" && r.status === "active").length;
    assert.equal(store.updateSubscription("client-a", replacement, undefined, t0 + 20_000), activeClientA);
    assert.equal(second.status, "error");
    assert.equal(second.lastError, "旧错误");
    assert.equal(second.subscription.endpoint, oldEndpoint);
    const noMatch = { endpoint: "https://fcm.googleapis.com/send/none", keys: replacement.keys };
    assert.equal(store.updateSubscription("client-a", noMatch, "https://fcm.googleapis.com/send/not-match", t0 + 20_000), 0);

    // 上限 10 条 active / client
    const capStore = new ReminderStore(join(dir, "cap.json"));
    await capStore.load();
    for (let i = 0; i < 10; i++) capStore.add(makeInput({ stationOrder: i + 1 }), t0 + i);
    assert.equal(capStore.reminders.length, 10);
    assert.throws(() => capStore.add(makeInput({ stationOrder: 99 }), t0 + 100), ReminderValidationError);
    assert.equal(capStore.reminders.length, 10);

    // 持久化 + 重新加载
    await store.save();
    const reloaded = new ReminderStore(file);
    await reloaded.load();
    assert.equal(reloaded.reminders.length, store.reminders.length);
    assert.equal(reloaded.listForClient("client-b").find((r) => r.id === otherClient.id)!.subscription.endpoint, replacement.endpoint);
    assert.equal(reloaded.listForClient("client-a").some((r) => r.id === first.id && r.status === "fired"), true);

    // 损坏文件回退为空
    const badFile = join(dir, "bad.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(badFile, "{}", "utf8");
    const bad = new ReminderStore(badFile);
    await bad.load();
    assert.deepEqual(bad.reminders, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ReminderStore.prune：过期 active 标记 expired，超 24h 清理", () => {
  const now = 1_700_000_000_000;
  const store = new ReminderStore("/unused.json");
  const staleSoon = store.add(makeInput({ stationOrder: 2 }), now - 61 * 60_000); // expires now-1m
  const staleLong = store.add(makeInput({ stationOrder: 3 }), now - 26 * 3600_000); // expires now-25h
  const fresh = store.add(makeInput({ stationOrder: 4 }), now);
  const firedOld = store.add(makeInput({ stationOrder: 5 }), now - 25 * 3600_000); // expires now-24h
  firedOld.status = "fired";
  const firedFresh = store.add(makeInput({ stationOrder: 6 }), now);
  firedFresh.status = "fired";
  assert.equal(store.prune(now), true);
  assert.deepEqual(store.reminders.map((r) => r.id).sort(), [staleSoon.id, fresh.id, firedFresh.id].sort());
  assert.equal(staleSoon.status, "expired");
  assert.equal(staleSoon.lastError, "提醒已过期");
  assert.equal(store.prune(now), false);
});

test("ReminderEngine：触发成功→fired、只推送一次、失败重试、410 失效、检查异常不丢错误", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-engine-"));
  const store = new ReminderStore(join(dir, "reminders.json"));
  let now = 1_700_000_000_000;
  let checkCalls = 0;
  let sendCalls = 0;
  const sent: Array<{ record: ReminderRecord; message: PushMessage }> = [];
  let busResult: BusInfo[] = [fakeBus({ order: 9 })];
  let checkError: Error | null = null;
  let sendBehavior: "ok" | "fail-once" | "gone" = "ok";
  let sendAttempts = 0;

  const engine = new ReminderEngine({
    store,
    retryMs: 10_000,
    now: () => now,
    check: async () => {
      checkCalls += 1;
      if (checkError) throw checkError;
      return busResult;
    },
    send: async (subscription, message) => {
      sendCalls += 1;
      sendAttempts += 1;
      const record = store.reminders.find((r) => r.subscription.endpoint === subscription.endpoint);
      if (record) sent.push({ record, message });
      if (sendBehavior === "gone") return { ok: false, status: 410, gone: true, error: "Gone" };
      if (sendBehavior === "fail-once" && sendAttempts === 1) {
        return { ok: false, status: 500, error: "上游推送失败" };
      }
      return { ok: true, status: 201 };
    }
  });

  const record = store.add(makeInput({ endpoint: undefined } as Partial<ReminderInput>), now);
  record.subscription.endpoint = "https://fcm.googleapis.com/send/one";
  engine.start(60_000);
  engine.stop();

  // 正常触发
  await engine.tick();
  assert.equal(record.status, "fired");
  assert.equal(record.firedAt, now);
  assert.equal(record.lastError, undefined);
  assert.equal(checkCalls, 1);
  assert.equal(sendCalls, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.title, "38路 下车提醒");
  assert.ok(sent[0].message.body?.includes("还有 1 站到「韶关站」"));
  assert.ok(sent[0].message.url?.startsWith("/#/line/"));
  assert.ok(sent[0].message.url?.includes("name=38"));
  assert.equal(sent[0].message.tag, `chelaile-reminder-${record.id}`);

  // fired 后不再检查/推送
  now += 20_000;
  await engine.tick();
  assert.equal(checkCalls, 1);
  assert.equal(sendCalls, 1);
  assert.equal(record.status, "fired");

  // 失败重试：首次失败保留 active + lastError，重试间隔内不重复检查
  const retryRecord = store.add(makeInput({ stationOrder: 11, advance: 2 }), now);
  retryRecord.subscription.endpoint = "https://fcm.googleapis.com/send/two";
  sendBehavior = "fail-once";
  sendAttempts = 0;
  busResult = [fakeBus({ order: 10 })];
  checkCalls = 0;
  sendCalls = 0;
  await engine.tick();
  assert.equal(retryRecord.status, "active");
  assert.equal(retryRecord.lastError, "推送服务请求失败，稍后重试");
  assert.equal(retryRecord.lastAttemptAt, now);
  assert.equal(retryRecord.firedAt, undefined);
  assert.equal(checkCalls, 1);
  assert.equal(sendCalls, 1);

  now += 5_000;
  await engine.tick();
  assert.equal(checkCalls, 1, "重试间隔内不应再调 check");
  assert.equal(sendCalls, 1);

  now += 5_000;
  await engine.tick();
  assert.equal(retryRecord.status, "fired");
  assert.equal(retryRecord.lastError, undefined);
  assert.equal(retryRecord.firedAt, now);
  assert.equal(checkCalls, 1, "重试复用原到站事件");
  assert.equal(sendCalls, 2);

  // 410 gone → expired
  const goneRecord = store.add(makeInput({ stationOrder: 12, advance: 1 }), now);
  goneRecord.subscription.endpoint = "https://fcm.googleapis.com/send/three";
  sendBehavior = "gone";
  busResult = [fakeBus({ order: 11 })];
  checkCalls = 0;
  await engine.tick();
  assert.equal(goneRecord.status, "expired");
  assert.equal(goneRecord.lastError, "订阅已失效");
  assert.equal(checkCalls, 1);

  // 检查异常：保留 active、记录 lastError、不调用发送、不进入发送重试冷却
  const errorRecord = store.add(makeInput({ stationOrder: 13, advance: 1 }), now);
  errorRecord.subscription.endpoint = "https://fcm.googleapis.com/send/four";
  checkError = new Error("上游接口超时");
  busResult = [fakeBus({ order: 12 })];
  sendBehavior = "ok";
  checkCalls = 0;
  sendCalls = 0;
  await engine.tick();
  assert.equal(errorRecord.status, "active");
  assert.equal(errorRecord.lastError, "线路实时数据检查失败");
  assert.equal(errorRecord.lastAttemptAt, undefined);
  assert.equal(checkCalls, 1);
  assert.equal(sendCalls, 0);

  // 恢复后下一轮即可触发（无需等 retryMs）
  now += 1_000;
  checkError = null;
  await engine.tick();
  assert.equal(errorRecord.status, "fired");
  assert.equal(errorRecord.lastError, undefined);
  assert.equal(checkCalls, 2);
  assert.equal(sendCalls, 1);

  // 过期 active 被打成 expired 保留 24h；超 24h 的旧记录被清理
  const expiring = store.add(makeInput({ stationOrder: 14, advance: 1, ttlMinutes: 1 }), now - 2 * 60_000);
  expiring.subscription.endpoint = "https://fcm.googleapis.com/send/five";
  const stale = store.add(makeInput({ stationOrder: 15, advance: 1, ttlMinutes: 1 }), now - 26 * 3600_000);
  stale.subscription.endpoint = "https://fcm.googleapis.com/send/six";
  const beforePruneLength = store.reminders.length;
  await engine.tick();
  assert.equal(store.reminders.some((r) => r.id === expiring.id), true);
  assert.equal(expiring.status, "expired");
  assert.equal(store.reminders.some((r) => r.id === stale.id), false);
  assert.ok(store.reminders.length < beforePruneLength);
  await rm(dir, { recursive: true, force: true });
});

test("WebPush：VAPID 生成时补齐被省略的前导零，始终输出 32 字节", (t) => {
  const short = Buffer.alloc(31, 1);
  t.mock.method(ECDH.prototype, "getPrivateKey", () => short);
  const raw = fromBase64Url(generateVapidKeys().privateKey);
  assert.deepEqual(raw, Buffer.concat([Buffer.alloc(1), short]));
});

test("WebPush：VAPID 密钥生成、JWT 头与 ES256 验签", () => {
  const keys = generateVapidKeys();
  assert.equal(fromBase64Url(keys.publicKey).length, 65);
  assert.equal(fromBase64Url(keys.publicKey)[0], 0x04);
  assert.equal(fromBase64Url(keys.privateKey).length, 32);

  const endpoint = "https://fcm.googleapis.com/send/abc";
  const nowMs = 1_700_000_000_000;
  const vapid = { ...keys, subject: "mailto:admin@example.com" };
  const headers = buildVapidHeaders(vapid, endpoint, nowMs, 1234);
  assert.equal(headers.TTL, "1234");
  const match = /^vapid t=([^,]+), k=(.+)$/.exec(headers.Authorization);
  assert.ok(match, "Authorization 头格式应为 vapid t=JWT, k=公钥");
  assert.equal(match![2], keys.publicKey);
  const parts = match![1].split(".");
  assert.equal(parts.length, 3);
  const decodedHeader = JSON.parse(fromBase64Url(parts[0]).toString("utf8"));
  assert.deepEqual(decodedHeader, { typ: "JWT", alg: "ES256" });
  const claims = JSON.parse(fromBase64Url(parts[1]).toString("utf8"));
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.equal(claims.sub, "mailto:admin@example.com");
  assert.equal(claims.exp, Math.floor(nowMs / 1000) + 12 * 3600);
  const pub = fromBase64Url(keys.publicKey);
  const publicKey = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: pub.subarray(1, 33).toString("base64url"),
      y: pub.subarray(33, 65).toString("base64url")
    },
    format: "jwk"
  });
  const ok = verify(
    "sha256",
    Buffer.from(parts[0] + "." + parts[1]),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    fromBase64Url(parts[2])
  );
  assert.equal(ok, true, "JWT 签名必须能被 VAPID 公钥验签");
});

test("WebPush：RFC 8291 aes128gcm 加密可被模拟浏览器端解密", () => {
  const ua = makeUaKeys();
  const salt = randomBytes(16);
  const payload = JSON.stringify({ title: "38路 到站提醒", body: "车辆即将到站", url: "/#/line/38" });
  const encrypted = encryptPushPayload(payload, ua.p256dh, ua.auth, { salt });
  assert.equal(encrypted.salt.equals(salt), true);
  assert.equal(encrypted.body.length, 21 + 65 + Buffer.byteLength(payload) + 1 + 16);
  assert.equal(encrypted.body.readUInt32BE(16), 4096);
  assert.equal(encrypted.body.readUInt8(20), 65);
  assert.equal(encrypted.serverPublicKey.length, 65);
  assert.equal(encrypted.serverPublicKey.equals(encrypted.body.subarray(21, 86)), true);
  const decrypted = decryptPushBody(encrypted.body, ua.p256dh, ua.auth, ua.ecdh);
  assert.deepEqual(JSON.parse(decrypted), JSON.parse(payload));

  // Uint8Array 负载同样可用
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const enc2 = encryptPushPayload(bytes, ua.p256dh, ua.auth);
  const dec2 = decryptPushBody(enc2.body, ua.p256dh, ua.auth, ua.ecdh);
  assert.deepEqual([...Buffer.from(dec2, "utf8")], [1, 2, 3, 4]);

  assert.throws(() => encryptPushPayload("x", "bad", ua.auth), /p256dh|无效|base64url/i);
  assert.throws(() => encryptPushPayload("x", ua.p256dh, toBase64Url(randomBytes(15))), /auth/);
  assert.throws(() => encryptPushPayload("x".repeat(5000), ua.p256dh, ua.auth), /负载过大/);
});

test("sendPush：构建请求头、加密经解密、状态码映射与异常处理", async () => {
  const vapid = { ...generateVapidKeys(), subject: "https://example.com" };
  const ua = makeUaKeys();
  const subscription = {
    endpoint: "https://fcm.googleapis.com/send/xyz",
    keys: { p256dh: ua.p256dh, auth: ua.auth }
  };
  const message: PushMessage = { title: "t", body: "b", url: "/#/line/x", tag: "tag-1" };
  let captured: { url: string; init: RequestInit | undefined } | undefined;
  const okFetch: typeof fetch = async (input: string | URL | Request, init?: RequestInit) => {
    captured = { url: String(input), init };
    return new Response("", { status: 201 });
  };
  const result = await sendPush(subscription, message, vapid, { nowMs: 1_700_000_000_000, fetchImpl: okFetch });
  assert.deepEqual(result, { ok: true, status: 201 });
  assert.equal(captured!.url, subscription.endpoint);
  assert.equal(captured!.init?.method, "POST");
  assert.equal(captured!.init?.redirect, "manual");
  const headers = captured!.init?.headers as Record<string, string>;
  assert.equal(headers["Content-Encoding"], "aes128gcm");
  assert.equal(headers["Content-Type"], "application/octet-stream");
  assert.equal(headers.Urgency, "high");
  assert.equal(headers.TTL, "600");
  assert.match(headers.Authorization, /^vapid t=/);
  const body = Buffer.from(captured!.init?.body as Uint8Array);
  const plaintext = decryptPushBody(body, ua.p256dh, ua.auth, ua.ecdh);
  assert.deepEqual(JSON.parse(plaintext), message);

  for (const [status, expectedGone] of [[404, true], [410, true], [500, false], [429, false]] as const) {
    const res = await sendPush(subscription, message, vapid, {
      fetchImpl: async () => new Response(status >= 500 ? "server exploded" : "", { status })
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, status);
    assert.equal(res.gone, expectedGone);
    assert.match(res.error ?? "", new RegExp(String(status)));
  }

  const badProtocol = await sendPush({ ...subscription, endpoint: "http://fcm.googleapis.com/x" }, message, vapid, { fetchImpl: okFetch });
  assert.equal(badProtocol.ok, false);
  assert.equal(badProtocol.status, 0);
  const badUrl = await sendPush({ ...subscription, endpoint: "not-a-url" }, message, vapid, { fetchImpl: okFetch });
  assert.equal(badUrl.ok, false);
  assert.match(badUrl.error ?? "", /格式/);

  const thrown = await sendPush(subscription, message, vapid, {
    fetchImpl: async () => { throw new Error("ECONNRESET"); }
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.status, 0);
  assert.match(thrown.error ?? "", /ECONNRESET/);
});

test("loadOrCreateVapid：首次生成并持久化，二次读取复用，环境变量优先", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-vapid-"));
  try {
    const file = join(dir, "vapid.json");
    const first = await loadOrCreateVapid(file, {});
    assert.equal(fromBase64Url(first.publicKey).length, 65);
    assert.equal(fromBase64Url(first.privateKey).length, 32);
    assert.ok(first.subject.startsWith("https://"));
    const info = await stat(file);
    assert.equal(info.mode & 0o777, 0o600);
    const second = await loadOrCreateVapid(file, {});
    assert.equal(second.publicKey, first.publicKey);
    assert.equal(second.privateKey, first.privateKey);

    const generated = generateVapidKeys();
    const fromEnv = await loadOrCreateVapid(file, {
      VAPID_PUBLIC_KEY: generated.publicKey,
      VAPID_PRIVATE_KEY: generated.privateKey,
      VAPID_SUBJECT: "mailto:ops@example.com"
    });
    assert.equal(fromEnv.publicKey, generated.publicKey);
    assert.equal(fromEnv.subject, "mailto:ops@example.com");

    await assert.rejects(() => loadOrCreateVapid(join(dir, "invalid.json"), {
      VAPID_PUBLIC_KEY: "abc",
      VAPID_PRIVATE_KEY: generated.privateKey
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Push 安全：端点白名单拒绝任意主机、带凭证/非 443 端口与重定向", async () => {
  for (const endpoint of [
    "https://evil.example.com/push",
    "https://fcm.googleapis.com.evil.com/push",
    "https://user:pass@fcm.googleapis.com/push",
    "https://fcm.googleapis.com:8443/push",
    "http://fcm.googleapis.com/push"
  ]) {
    assert.equal(isAllowedPushEndpoint(endpoint), false, endpoint);
  }
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/abc",
    "https://wns2-sg2p.notify.windows.com/w/abc"
  ]) {
    assert.equal(isAllowedPushEndpoint(endpoint), true, endpoint);
  }

  const vapid = { ...generateVapidKeys(), subject: "https://example.com" };
  const ua = makeUaKeys();
  const subscription = {
    endpoint: "https://fcm.googleapis.com/send/redirect",
    keys: { p256dh: ua.p256dh, auth: ua.auth }
  };
  const message: PushMessage = { title: "t", body: "b", url: "/#/settings", tag: "t" };
  let called = false;
  const redirectResult = await sendPush(subscription, message, vapid, {
    fetchImpl: async () => {
      called = true;
      return new Response("", { status: 307, headers: { Location: "http://127.0.0.1/admin" } });
    }
  });
  assert.equal(called, true, "白名单端点允许发起请求");
  assert.equal(redirectResult.ok, false);
  assert.equal(redirectResult.status, 307);
  assert.match(redirectResult.error ?? "", /重定向/);

  let fetchCalled = false;
  const blocked = await sendPush(
    { ...subscription, endpoint: "https://evil.example.com/push" },
    message,
    vapid,
    { fetchImpl: async () => { fetchCalled = true; return new Response("", { status: 200 }); } }
  );
  assert.equal(fetchCalled, false, "非白名单端点不得发起请求");
  assert.equal(blocked.ok, false);
  assert.match(blocked.error ?? "", /白名单/);

  // 明文上限 3993 字节
  const ua2 = makeUaKeys();
  assert.doesNotThrow(() => encryptPushPayload("x".repeat(3993), ua2.p256dh, ua2.auth));
  assert.throws(() => encryptPushPayload("x".repeat(3994), ua2.p256dh, ua2.auth), /3993/);
});

test("ReminderStore：全局上限与 prune 仅状态变化也报告 dirty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-reminders-global-"));
  const file = join(dir, "reminders.json");
  try {
    const store = new ReminderStore(file, { maxActiveTotal: 2 });
    await store.load();
    const t0 = 1_700_000_000_000;
    store.add(makeInput({ clientId: "client-a", stationOrder: 1 }), t0);
    store.add(makeInput({ clientId: "client-b", stationOrder: 2 }), t0);
    assert.throws(
      () => store.add(makeInput({ clientId: "client-c", stationOrder: 3 }), t0),
      /上限/
    );

    // 状态 flipped active->expired 且仍在 24h 保留期：数组长度不变，但必须返回 true
    const now = t0 + 61 * 60_000;
    assert.equal(store.reminders.length, 2);
    assert.equal(store.prune(now), true);
    assert.ok(store.reminders.every((r) => r.status === "expired"));
    assert.equal(store.prune(now), false);

    // 过期后新增不再占用 active 名额
    const replacement = store.add(makeInput({ clientId: "client-c", stationOrder: 3 }), now);
    assert.equal(replacement.status, "active");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadOrCreateVapid：只配置一半环境变量时明确报错", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chelaile-vapid-half-"));
  try {
    const keys = generateVapidKeys();
    await assert.rejects(
      () => loadOrCreateVapid(join(dir, "a.json"), { VAPID_PUBLIC_KEY: keys.publicKey }),
      /同时配置/
    );
    await assert.rejects(
      () => loadOrCreateVapid(join(dir, "b.json"), { VAPID_PRIVATE_KEY: keys.privateKey }),
      /同时配置/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
