import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { nextPushVersion } from "../apps/web/src/pwaDb.ts";

function fakeIndexedDb(entries: Record<string, unknown>) {
  return {
    open() {
      const request: Record<string, unknown> = {};
      queueMicrotask(() => {
        request.result = {
          objectStoreNames: { contains: () => true },
          close() {},
          transaction() {
            const tx: Record<string, unknown> = {};
            let queue: Array<() => void> = [];
            let drainScheduled = false;
            let completed = false;

            const complete = () => {
              if (completed) return;
              completed = true;
              (tx.oncomplete as (() => void) | undefined)?.();
            };
            const fail = (err: unknown) => {
              if (completed) return;
              completed = true;
              tx.error = err;
              (tx.onerror as (() => void) | undefined)?.();
            };
            const drain = () => {
              drainScheduled = false;
              if (completed) return;
              if (queue.length === 0) {
                complete();
                return;
              }
              const task = queue.shift()!;
              try {
                task();
              } catch (err) {
                fail(err);
                return;
              }
              scheduleDrain();
            };
            const scheduleDrain = () => {
              if (drainScheduled || completed) return;
              drainScheduled = true;
              queueMicrotask(drain);
            };
            const requestOp = (run: (req: Record<string, unknown>) => void) => {
              const req: Record<string, unknown> = {};
              queue.push(() => {
                queueMicrotask(() => {
                  if (completed) return;
                  try {
                    run(req);
                    (req.onsuccess as (() => void) | undefined)?.();
                  } catch (err) {
                    fail(err);
                  }
                });
              });
              scheduleDrain();
              return req;
            };
            const store = {
              get(key: string) {
                return requestOp((req) => {
                  req.result = entries[key];
                });
              },
              put(value: unknown, key: string) {
                return requestOp(() => {
                  entries[key] = value;
                });
              },
              delete(key: string) {
                return requestOp(() => {
                  delete entries[key];
                });
              }
            };
            tx.objectStore = () => store;
            tx.abort = () => {
              if (completed) return;
              completed = true;
              (tx.onabort as (() => void) | undefined)?.();
            };
            return tx;
          }
        };
        (request.onsuccess as (() => void) | undefined)?.();
      });
      return request;
    }
  };
}

test("Service Worker：无页面时也能在 pushsubscriptionchange 自行重订阅并同步服务端", async (t) => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const oldSubscription = {
    endpoint: "https://fcm.googleapis.com/old",
    unsubscribe: async () => true
  };
  const newSubscription = {
    endpoint: "https://fcm.googleapis.com/new",
    toJSON: () => ({
      endpoint: "https://fcm.googleapis.com/new",
      keys: { p256dh: "new-p256dh", auth: "new-auth" }
    })
  };
  let subscribed = false;
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const messages: unknown[] = [];
  const windowClients = [
    {
      postMessage(message: unknown) {
        messages.push(message);
      }
    }
  ];
  // 固定时钟，确保同毫秒的页面和 SW 也按共享事务顺序取号。
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000_000_000 });
  const indexedDB = fakeIndexedDb({
    clientAuth: { clientId: "c-1", token: "signed.token" },
    vapidPublicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U"
  });
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: indexedDB });
  t.after(() => { Reflect.deleteProperty(globalThis, "indexedDB"); });
  const pageVersion = await nextPushVersion();
  const sandbox = {
    Date,
    console,
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    indexedDB,
    fetch: async (url: string, init: RequestInit) => {
      fetchCalls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      clients: { matchAll: async () => windowClients },
      registration: {
        pushManager: {
          getSubscription: async () => oldSubscription,
          subscribe: async () => {
            subscribed = true;
            return newSubscription;
          }
        }
      }
    }
  };
  sandbox.self.self = sandbox.self;
  vm.runInNewContext(source, sandbox);

  const handler = listeners.get("pushsubscriptionchange");
  assert.ok(handler, "必须注册 pushsubscriptionchange 监听");
  const waits: Promise<unknown>[] = [];
  handler({
    oldSubscription,
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    }
  });
  await Promise.all(waits);

  assert.equal(subscribed, true, "SW 应自行重新订阅");
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "/api/push/refresh-subscription");
  assert.equal(fetchCalls[0].init.method, "POST");
  assert.equal(
    (fetchCalls[0].init.headers as Record<string, string>).Authorization,
    "Bearer signed.token"
  );
  const body = JSON.parse(String(fetchCalls[0].init.body));
  assert.equal(body.subscription.version, pageVersion + 1);
  assert.equal(await nextPushVersion(), pageVersion + 2);
  assert.equal(body.oldEndpoint, "https://fcm.googleapis.com/old");
  assert.equal(body.subscription.endpoint, "https://fcm.googleapis.com/new");
  assert.deepEqual(body.subscription.keys, { p256dh: "new-p256dh", auth: "new-auth" });

  // 页面请求重试但没有待同步记录（返回 false）时，必须通知 synced:false。
  const messageHandler = listeners.get("message");
  assert.ok(messageHandler, "必须注册 message 监听");
  const retryWaits: Promise<unknown>[] = [];
  messageHandler({
    data: { type: "RETRY_PUSH_REFRESH" },
    waitUntil(promise: Promise<unknown>) {
      retryWaits.push(promise);
    }
  });
  await Promise.all(retryWaits);
  const lastMessage = messages[messages.length - 1] as { type?: string; synced?: boolean };
  assert.equal(lastMessage.type, "pushsubscriptionchange");
  assert.equal(lastMessage.synced, false);
});

test("Service Worker：应用壳完整缓存后自动 skipWaiting 接管，不依赖页面消息", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const cached: string[] = [];
  let skipWaitingCalls = 0;
  const sandbox = {
    console,
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    caches: {
      async open() {
        return {
          async addAll(items: string[]) {
            cached.push(...items);
          }
        };
      }
    },
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      async skipWaiting() {
        skipWaitingCalls += 1;
      },
      clients: { matchAll: async () => [] },
      registration: { pushManager: {} }
    }
  };
  sandbox.self.self = sandbox.self;
  vm.runInNewContext(source, sandbox);
  const install = listeners.get("install");
  assert.ok(install, "必须注册 install 监听");
  const waits: Promise<unknown>[] = [];
  install({
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    }
  });
  await Promise.all(waits);
  assert.ok(cached.includes("/index.html"));
  assert.equal(skipWaitingCalls, 1, "安装完成后自动接管，不等待页面发送 SKIP_WAITING");
});

test("Service Worker：订阅同步 401 时在 SW 内刷新 token 保留 clientId 并重试成功", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const entries: Record<string, unknown> = {
    clientAuth: { clientId: "c-1", token: "old.token" },
    vapidPublicKey: "AQIDBA"
  };
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const messages: unknown[] = [];
  const newSubscription = {
    endpoint: "https://fcm.googleapis.com/renewed",
    toJSON: () => ({
      endpoint: "https://fcm.googleapis.com/renewed",
      keys: { p256dh: "renewed-p256dh", auth: "renewed-auth" }
    })
  };
  const sandbox = {
    console,
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    indexedDB: fakeIndexedDb(entries),
    fetch: async (url: string, init: RequestInit) => {
      fetchCalls.push({ url, init });
      const auth = (init.headers as Record<string, string> | undefined)?.Authorization;
      if (url === "/api/push/refresh-subscription") {
        if (auth === "Bearer old.token") {
          return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
        }
        if (auth === "Bearer fresh.token") {
          return new Response(JSON.stringify({ ok: true, data: { updated: 1 } }), { status: 200 });
        }
      }
      if (url === "/api/client/refresh" && auth === "Bearer old.token") {
        return new Response(
          JSON.stringify({ ok: true, data: { clientId: "c-1", token: "fresh.token" } }),
          { status: 200 }
        );
      }
      throw new Error("unexpected fetch " + url + " " + auth);
    },
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      clients: {
        matchAll: async () => [
          {
            postMessage(message: unknown) {
              messages.push(message);
            }
          }
        ]
      },
      registration: {
        pushManager: {
          getSubscription: async () => null,
          subscribe: async () => newSubscription
        }
      }
    }
  };
  sandbox.self.self = sandbox.self;
  vm.runInNewContext(source, sandbox);

  const handler = listeners.get("pushsubscriptionchange");
  assert.ok(handler);
  const waits: Promise<unknown>[] = [];
  handler({
    oldSubscription: { endpoint: "https://fcm.googleapis.com/old" },
    newSubscription,
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    }
  });
  await Promise.all(waits);

  assert.equal(fetchCalls.length, 3);
  assert.equal(fetchCalls[0].url, "/api/push/refresh-subscription");
  assert.equal((fetchCalls[0].init.headers as Record<string, string>).Authorization, "Bearer old.token");
  assert.equal(fetchCalls[1].url, "/api/client/refresh");
  assert.equal(fetchCalls[1].init.method, "POST");
  assert.equal((fetchCalls[1].init.headers as Record<string, string>).Authorization, "Bearer old.token");
  assert.equal(fetchCalls[2].url, "/api/push/refresh-subscription");
  assert.equal((fetchCalls[2].init.headers as Record<string, string>).Authorization, "Bearer fresh.token", "重试应使用刷新后的 token");
  assert.deepEqual(
    JSON.parse(JSON.stringify(entries.clientAuth)),
    { clientId: "c-1", token: "fresh.token" }
  );
  assert.equal(entries.pendingPushRefresh, undefined);
  assert.deepEqual(
    JSON.parse(JSON.stringify(messages[messages.length - 1])),
    { type: "pushsubscriptionchange", synced: true }
  );
});

test("Service Worker：token 无法刷新时不反复重试，保留 pending 待页面恢复", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const entries: Record<string, unknown> = {
    clientAuth: { clientId: "c-1", token: "expired.token" },
    vapidPublicKey: "AQIDBA"
  };
  const fetchCalls: string[] = [];
  const messages: unknown[] = [];
  const newSubscription = {
    endpoint: "https://fcm.googleapis.com/pending",
    toJSON: () => ({
      endpoint: "https://fcm.googleapis.com/pending",
      keys: { p256dh: "pending-p256dh", auth: "pending-auth" }
    })
  };
  const sandbox = {
    console,
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    indexedDB: fakeIndexedDb(entries),
    fetch: async (url: string) => {
      fetchCalls.push(url);
      return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
    },
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      clients: {
        matchAll: async () => [
          {
            postMessage(message: unknown) {
              messages.push(message);
            }
          }
        ]
      },
      registration: {
        pushManager: {
          getSubscription: async () => null,
          subscribe: async () => newSubscription
        }
      }
    }
  };
  sandbox.self.self = sandbox.self;
  vm.runInNewContext(source, sandbox);

  const handler = listeners.get("pushsubscriptionchange");
  assert.ok(handler);
  const waits: Promise<unknown>[] = [];
  handler({
    oldSubscription: { endpoint: "https://fcm.googleapis.com/old" },
    newSubscription,
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    }
  });
  await Promise.all(waits);

  assert.deepEqual(fetchCalls, ["/api/push/refresh-subscription", "/api/client/refresh"], "认证失败不应退避重试三次");
  const pending = entries.pendingPushRefresh as {
    oldEndpoint?: string;
    subscription?: { endpoint?: string };
  };
  assert.equal(pending.oldEndpoint, "https://fcm.googleapis.com/old");
  assert.equal(pending.subscription?.endpoint, "https://fcm.googleapis.com/pending");
  assert.deepEqual(
    JSON.parse(JSON.stringify(entries.clientAuth)),
    { clientId: "c-1", token: "expired.token" }
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(messages[messages.length - 1])),
    { type: "pushsubscriptionchange", synced: false }
  );
});

test("Service Worker：PUSH_REFRESH_SYNCED 只清理端点和密钥都匹配的待同步订阅", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const entries: Record<string, unknown> = {
    pendingPushRefresh: {
      oldEndpoint: "https://fcm.googleapis.com/old",
      subscription: {
        endpoint: "https://fcm.googleapis.com/newer",
        keys: { p256dh: "newer-p256dh", auth: "newer-auth" }
      }
    }
  };
  const sandbox = {
    console,
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    indexedDB: fakeIndexedDb(entries),
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      clients: { matchAll: async () => [] }
    }
  };
  sandbox.self.self = sandbox.self;
  vm.runInNewContext(source, sandbox);

  const handler = listeners.get("message");
  assert.ok(handler);
  const dispatch = async (endpoint: string, keys?: { p256dh: string; auth: string }) => {
    const waits: Promise<unknown>[] = [];
    handler({
      data: { type: "PUSH_REFRESH_SYNCED", endpoint, subscription: keys && { endpoint, keys } },
      waitUntil(promise: Promise<unknown>) {
        waits.push(promise);
      }
    });
    await Promise.all(waits);
  };

  await dispatch("https://fcm.googleapis.com/stale");
  assert.ok(entries.pendingPushRefresh, "页面同步的是旧 endpoint，不能删除更新的 pending");
  const endpoint = "https://fcm.googleapis.com/newer";
  await dispatch(endpoint, { p256dh: "old", auth: "newer-auth" });
  assert.ok(entries.pendingPushRefresh, "旧公钥不能确认新订阅");
  await dispatch(endpoint, { p256dh: "newer-p256dh", auth: "old" });
  assert.ok(entries.pendingPushRefresh, "旧 auth 不能确认新订阅");
  await dispatch(endpoint);
  assert.ok(entries.pendingPushRefresh, "只有 endpoint 的旧消息无法确认密钥");
  await dispatch(endpoint, { p256dh: "newer-p256dh", auth: "newer-auth" });
  assert.equal(entries.pendingPushRefresh, undefined);
});

test("Service Worker：activate 不等待网络重试；缺少 index.html 也不失败并保留旧缓存", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const runActivate = async (hasShell: boolean) => {
    const listeners = new Map<string, (event: unknown) => void>();
    let claimed = 0;
    let fetchCalls = 0;
    const deleted: string[] = [];
    const sandbox = {
      console,
      Uint8Array,
      atob: globalThis.atob,
      Response,
      URL,
      caches: {
        async open() {
          return {
            async match() {
              return hasShell ? new Response("shell", { status: 200 }) : undefined;
            }
          };
        },
        async keys() {
          return ["chelaile-shell-v1", "chelaile-shell-v2", "unrelated-cache"];
        },
        async delete(key: string) {
          deleted.push(key);
          return true;
        }
      },
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("activate 不应发起网络请求");
      },
      self: {
        addEventListener(type: string, handler: (event: unknown) => void) {
          listeners.set(type, handler);
        },
        clients: {
          async claim() {
            claimed += 1;
          },
          matchAll: async () => []
        },
        skipWaiting: async () => undefined,
        registration: { pushManager: {} }
      }
    };
    sandbox.self.self = sandbox.self;
    vm.runInNewContext(source, sandbox);
    const activate = listeners.get("activate");
    assert.ok(activate, "必须注册 activate 监听");
    const waits: Promise<unknown>[] = [];
    activate({
      waitUntil(promise: Promise<unknown>) {
        waits.push(promise);
      }
    });
    await Promise.all(waits);
    return { claimed, fetchCalls, deleted };
  };

  const missingShell = await runActivate(false);
  assert.equal(missingShell.claimed, 1);
  assert.equal(missingShell.fetchCalls, 0);
  assert.deepEqual(missingShell.deleted, [], "缺少应用壳时不应删除其他缓存");

  const completeShell = await runActivate(true);
  assert.equal(completeShell.claimed, 1);
  assert.equal(completeShell.fetchCalls, 0);
  assert.deepEqual(completeShell.deleted, ["chelaile-shell-v1"], "只清理旧版本车来了缓存");
});

test("Service Worker：重试成功时原子比较快照清理，不删除期间新写入的新轮换 pending", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const pendingV1 = {
    oldEndpoint: "https://fcm.googleapis.com/old",
    subscription: {
      endpoint: "https://fcm.googleapis.com/v1",
      keys: { p256dh: "v1-p256dh", auth: "v1-auth" }
    }
  };
  const pendingV2 = {
    oldEndpoint: "https://fcm.googleapis.com/v1",
    subscription: {
      endpoint: "https://fcm.googleapis.com/v2",
      keys: { p256dh: "v2-p256dh", auth: "v2-auth" }
    }
  };
  const entries: Record<string, unknown> = {
    clientAuth: { clientId: "c-1", token: "signed.token" },
    pendingPushRefresh: pendingV1
  };
  const messages: unknown[] = [];
  const fetchUrls: string[] = [];
  const sandbox = {
    console,
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    indexedDB: fakeIndexedDb(entries),
    fetch: async (url: string) => {
      fetchUrls.push(url);
      if (url === "/api/push/refresh-subscription") {
        // 模拟发送期间另一处 pushsubscriptionchange 写入了更新的轮换快照。
        entries.pendingPushRefresh = pendingV2;
        return new Response(JSON.stringify({ ok: true, data: { updated: 1 } }), { status: 200 });
      }
      throw new Error("unexpected fetch " + url);
    },
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      clients: {
        matchAll: async () => [
          {
            postMessage(message: unknown) {
              messages.push(message);
            }
          }
        ]
      },
      registration: { pushManager: {} }
    }
  };
  sandbox.self.self = sandbox.self;
  vm.runInNewContext(source, sandbox);

  const handler = listeners.get("message");
  assert.ok(handler);
  const waits: Promise<unknown>[] = [];
  handler({
    data: { type: "RETRY_PUSH_REFRESH" },
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    }
  });
  await Promise.all(waits);

  assert.deepEqual(fetchUrls, ["/api/push/refresh-subscription"]);
  assert.deepEqual(JSON.parse(JSON.stringify(entries.pendingPushRefresh)), pendingV2, "新轮换快照不能被本次成功同步误删");
  assert.deepEqual(JSON.parse(JSON.stringify(messages[messages.length - 1])), {
    type: "pushsubscriptionchange",
    synced: true
  });
});

test("Service Worker：401 刷新后遇 5xx 退避重试沿用新 token，不拿旧 token 重复 401 刷新", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const entries: Record<string, unknown> = {
    clientAuth: { clientId: "c-1", token: "old.token" },
    pendingPushRefresh: {
      oldEndpoint: "https://fcm.googleapis.com/old",
      subscription: {
        endpoint: "https://fcm.googleapis.com/new",
        keys: { p256dh: "new-p256dh", auth: "new-auth" }
      }
    }
  };
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  let firstNewRequest = true;
  const sandbox = {
    console,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    indexedDB: fakeIndexedDb(entries),
    fetch: async (url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string> | undefined)?.Authorization;
      calls.push({ url, auth });
      if (url === "/api/push/refresh-subscription") {
        if (auth === "Bearer old.token") {
          return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
        }
        if (auth === "Bearer fresh.token") {
          if (firstNewRequest) {
            firstNewRequest = false;
            return new Response(JSON.stringify({ ok: false, error: "服务暂不可用" }), { status: 503 });
          }
          return new Response(JSON.stringify({ ok: true, data: { updated: 1 } }), { status: 200 });
        }
      }
      if (url === "/api/client/refresh" && auth === "Bearer old.token") {
        return new Response(JSON.stringify({ ok: true, data: { clientId: "c-1", token: "fresh.token" } }), {
          status: 200
        });
      }
      throw new Error("unexpected fetch " + url + " " + auth);
    },
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      clients: { matchAll: async () => [] },
      registration: { pushManager: {} }
    }
  };
  sandbox.self.self = sandbox.self;
  vm.runInNewContext(source, sandbox);

  const handler = listeners.get("message");
  assert.ok(handler);
  const waits: Promise<unknown>[] = [];
  handler({
    data: { type: "RETRY_PUSH_REFRESH" },
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    }
  });
  await Promise.all(waits);

  assert.deepEqual(
    calls.map((c) => [c.url, c.auth]),
    [
      ["/api/push/refresh-subscription", "Bearer old.token"],
      ["/api/client/refresh", "Bearer old.token"],
      ["/api/push/refresh-subscription", "Bearer fresh.token"],
      ["/api/push/refresh-subscription", "Bearer fresh.token"]
    ],
    "5xx 后下一次退避应继续使用刷新后的新 token"
  );
  assert.equal(entries.pendingPushRefresh, undefined);
});

test("Service Worker：401 时优先复用 IndexedDB 中已被其他上下文更新的 token，不重复请求刷新", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const entries: Record<string, unknown> = {
    clientAuth: { clientId: "c-1", token: "old.token" },
    pendingPushRefresh: {
      oldEndpoint: "https://fcm.googleapis.com/old",
      subscription: {
        endpoint: "https://fcm.googleapis.com/new",
        keys: { p256dh: "new-p256dh", auth: "new-auth" }
      }
    }
  };
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const sandbox = {
    console,
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    indexedDB: fakeIndexedDb(entries),
    fetch: async (url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string> | undefined)?.Authorization;
      calls.push({ url, auth });
      if (url === "/api/push/refresh-subscription") {
        if (auth === "Bearer old.token") {
          // 模拟页面/另一个任务已用旧 token 刷新并把新 token 写入 IDB。
          entries.clientAuth = { clientId: "c-1", token: "fresh.token" };
          return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
        }
        if (auth === "Bearer fresh.token") {
          return new Response(JSON.stringify({ ok: true, data: { updated: 1 } }), { status: 200 });
        }
      }
      throw new Error("unexpected fetch " + url + " " + auth);
    },
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      clients: { matchAll: async () => [] },
      registration: { pushManager: {} }
    }
  };
  sandbox.self.self = sandbox.self;
  vm.runInNewContext(source, sandbox);

  const handler = listeners.get("message");
  assert.ok(handler);
  const waits: Promise<unknown>[] = [];
  handler({
    data: { type: "RETRY_PUSH_REFRESH" },
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    }
  });
  await Promise.all(waits);

  assert.deepEqual(
    calls.map((c) => [c.url, c.auth]),
    [
      ["/api/push/refresh-subscription", "Bearer old.token"],
      ["/api/push/refresh-subscription", "Bearer fresh.token"]
    ],
    "IDB 已有新 token 时不应再调用 /api/client/refresh"
  );
  assert.equal(entries.pendingPushRefresh, undefined);
});

test("Service Worker：刷新成功但新 token 仍 401 时停止循环并保留 pending", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const entries: Record<string, unknown> = {
    clientAuth: { clientId: "c-1", token: "old.token" },
    pendingPushRefresh: {
      oldEndpoint: "https://fcm.googleapis.com/old",
      subscription: {
        endpoint: "https://fcm.googleapis.com/new",
        keys: { p256dh: "new-p256dh", auth: "new-auth" }
      }
    }
  };
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const messages: unknown[] = [];
  const sandbox = {
    console,
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    indexedDB: fakeIndexedDb(entries),
    fetch: async (url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string> | undefined)?.Authorization;
      calls.push({ url, auth });
      if (url === "/api/push/refresh-subscription") {
        return new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 });
      }
      if (url === "/api/client/refresh" && auth === "Bearer old.token") {
        return new Response(JSON.stringify({ ok: true, data: { clientId: "c-1", token: "fresh.token" } }), {
          status: 200
        });
      }
      throw new Error("unexpected fetch " + url + " " + auth);
    },
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      clients: {
        matchAll: async () => [
          {
            postMessage(message: unknown) {
              messages.push(message);
            }
          }
        ]
      },
      registration: { pushManager: {} }
    }
  };
  sandbox.self.self = sandbox.self;
  vm.runInNewContext(source, sandbox);

  const handler = listeners.get("message");
  assert.ok(handler);
  const waits: Promise<unknown>[] = [];
  handler({
    data: { type: "RETRY_PUSH_REFRESH" },
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    }
  });
  await Promise.all(waits);

  assert.deepEqual(
    calls.map((c) => [c.url, c.auth]),
    [
      ["/api/push/refresh-subscription", "Bearer old.token"],
      ["/api/client/refresh", "Bearer old.token"],
      ["/api/push/refresh-subscription", "Bearer fresh.token"]
    ],
    "新 token 仍 401 应立即停止，不应继续刷新或退避"
  );
  assert.ok(entries.pendingPushRefresh, "失败时保留 pending 等页面恢复");
  assert.deepEqual(JSON.parse(JSON.stringify(messages[messages.length - 1])), {
    type: "pushsubscriptionchange",
    synced: false
  });
});

test("Service Worker：旧页面未提供订阅快照时保留待同步记录", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../apps/web/public/sw.js", import.meta.url)),
    "utf8"
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const entries: Record<string, unknown> = {
    pendingPushRefresh: {
      oldEndpoint: "https://fcm.googleapis.com/old",
      subscription: {
        endpoint: "https://fcm.googleapis.com/current",
        keys: { p256dh: "current-p256dh", auth: "current-auth" }
      }
    }
  };
  const sandbox = {
    console,
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    indexedDB: fakeIndexedDb(entries),
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      clients: { matchAll: async () => [] },
      registration: {
        pushManager: {
          getSubscription: async () => ({ endpoint: "https://fcm.googleapis.com/current" })
        }
      }
    }
  };
  sandbox.self.self = sandbox.self;
  vm.runInNewContext(source, sandbox);

  const handler = listeners.get("message");
  assert.ok(handler);
  const waits: Promise<unknown>[] = [];
  handler({
    data: { type: "PUSH_REFRESH_SYNCED" },
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    }
  });
  await Promise.all(waits);
  assert.ok(entries.pendingPushRefresh);
});

for (const applied of [false, true]) {
  test(`Service Worker：A→B ${applied ? "响应丢失" : "未送达"}后 B→C 覆盖旧端点，重试不回退`, async () => {
    const source = await readFile(new URL("../apps/web/public/sw.js", import.meta.url), "utf8");
    const listeners = new Map<string, (event: unknown) => void>();
    const entries: Record<string, unknown> = {
      clientAuth: { clientId: "c-1", token: "token" }, vapidPublicKey: "key"
    };
    let server = "A";
    let online = false;
    const sent: string[] = [];
    const sandbox = {
      indexedDB: fakeIndexedDb(entries),
      setTimeout: (fn: () => void) => queueMicrotask(fn),
      fetch: async (_url: string, init: RequestInit) => {
        const { oldEndpoint, subscription } = JSON.parse(String(init.body));
        sent.push(subscription.endpoint);
        const matches = !oldEndpoint || oldEndpoint === server;
        if ((applied || online) && matches) server = subscription.endpoint;
        if (!online) throw new Error("offline");
        return Response.json({ ok: true, data: { updated: Number(matches) } });
      },
      self: {
        addEventListener: (name: string, fn: (event: unknown) => void) => listeners.set(name, fn),
        clients: { matchAll: async () => [] }
      }
    };
    vm.runInNewContext(source, sandbox);
    const dispatch = async (name: string, event: object) => {
      const waits: Promise<unknown>[] = [];
      listeners.get(name)!({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
      await Promise.all(waits);
    };
    const rotate = (from: string, endpoint: string) => dispatch("pushsubscriptionchange", {
      oldSubscription: { endpoint: from },
      newSubscription: { endpoint, toJSON: () => ({ endpoint, keys: { auth: "auth", p256dh: "key" } }) }
    });
    await rotate("A", "B");
    assert.ok(entries.pendingPushRefresh);
    online = true;
    sent.length = 0;
    await rotate("B", "C");
    await dispatch("message", { data: { type: "RETRY_PUSH_REFRESH" } });
    assert.equal(server, "C");
    assert.ok(sent.every((target) => target === "C"));
    assert.equal(entries.pendingPushRefresh, undefined);
  });
}

test("SW 重订阅失败保存旧端点，重试不发送空任务，后续轮换合并所有来源", async () => {
  const source = await readFile(new URL("../apps/web/public/sw.js", import.meta.url), "utf8");
  const listeners = new Map<string, (event: unknown) => void>();
  const entries: Record<string, unknown> = {
    clientAuth: { clientId: "client", token: "token" }, vapidPublicKey: "AQ",
    pendingPushRefresh: { oldEndpoint: "A", waitingVersion: 10 }, pushVersion: 10
  };
  const sent: string[] = [];
  const sandbox = {
    indexedDB: fakeIndexedDb(entries), atob, Uint8Array,
    fetch: async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push(body.oldEndpoint + "→" + body.subscription.endpoint);
      return Response.json({ ok: true, data: { updated: 1 } });
    },
    self: {
      addEventListener: (name: string, fn: (event: unknown) => void) => listeners.set(name, fn),
      clients: { matchAll: async () => [] },
      registration: {
        pushManager: {
          getSubscription: async () => null,
          subscribe: async () => { throw new DOMException("暂时失败", "AbortError"); }
        }
      }
    }
  };
  vm.runInNewContext(source, sandbox);
  async function dispatch(name: string, event: object) {
    const waits: Promise<unknown>[] = [];
    listeners.get(name)!({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  }
  await dispatch("pushsubscriptionchange", { oldSubscription: { endpoint: "B" } });
  await dispatch("message", { data: { type: "RETRY_PUSH_REFRESH" } });
  assert.deepEqual(sent, []);
  const waiting = entries.pendingPushRefresh as { oldEndpoints: string[]; waitingVersion: number };
  assert.deepEqual([...waiting.oldEndpoints], ["A", "B"]);
  assert.ok(waiting.waitingVersion > 10);
  await dispatch("pushsubscriptionchange", {
    oldSubscription: { endpoint: "B" },
    newSubscription: { endpoint: "C", toJSON: () => ({ keys: { auth: "auth", p256dh: "key" } }) }
  });
  assert.deepEqual(sent, ["A→C", "B→C"]);
  assert.equal(entries.pendingPushRefresh, undefined);
});

async function verifyReplacement(t: import("node:test").TestContext, failure: string) {
  const { ensurePushSubscription } = await import("../apps/web/src/push.ts?failure=" + failure);
  const { api } = await import("../apps/web/src/api.ts");
  const { ReminderStore, ReminderEngine } = await import("../packages/server/src/reminders.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "chelaile-vapid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ReminderStore(join(dir, "reminders.json"));
  const entries: Record<string, unknown> = {};
  const messages: unknown[] = [];
  let key = "AQ";
  let unsubscribed = 0;
  const subscription = (endpoint: string, byte: number) => ({
    endpoint,
    options: { applicationServerKey: new Uint8Array([byte]).buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: endpoint + "-key", auth: endpoint + "-auth" } }),
    unsubscribe: async () => {
      const task = entries.pendingPushRefresh as { oldEndpoint: string; subscription?: unknown };
      assert.equal(task.oldEndpoint, endpoint);
      assert.equal(task.subscription, undefined);
      unsubscribed++;
      current = null;
      return true;
    }
  });
  let current: ReturnType<typeof subscription> | null = subscription("A", 1);
  let subscribeCalls = 0;
  const reg = Object.assign(new EventTarget(), {
    active: { postMessage: (message: unknown) => messages.push(message) },
    pushManager: {
      getSubscription: async () => current,
      subscribe: async () => {
        assert.equal(current, null);
        if (++subscribeCalls === 1 && failure.includes("subscribe")) {
          throw new DOMException("首次订阅失败", "AbortError");
        }
        return current = subscription("B", 2);
      }
    }
  });
  const install = (target: object, name: string, value: unknown) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else Reflect.deleteProperty(target, name);
    });
  };
  install(globalThis, "indexedDB", fakeIndexedDb(entries));
  install(globalThis, "localStorage", { getItem: () => JSON.stringify({ clientId: "device", token: "token" }) });
  install(globalThis, "Notification", { permission: "granted" });
  install(globalThis, "window", { isSecureContext: true, PushManager: {}, Notification });
  install(navigator, "serviceWorker", { register: async () => reg, ready: Promise.resolve(reg) });
  t.mock.method(api, "pushVapidPublicKey", async () => ({ publicKey: key }));
  let attempts = 0;
  t.mock.method(api, "refreshSubscription", async (payload: Parameters<typeof api.refreshSubscription>[0]) => {
    assert.equal(payload.oldEndpoint, "A");
    assert.equal(payload.subscription.endpoint, "B");
    if (++attempts === 1 && failure.includes("refresh")) throw new Error("offline");
    const updated = await store.commit((draft) => draft.updateSubscription("device", payload.subscription, payload.oldEndpoint));
    return { updated };
  });
  const rule = {
    clientId: "device", cityId: "241", lineId: "1", lineName: "1路", direction: 0,
    stationName: "A站", kind: "board" as const, advance: 0
  };
  store.add({ ...rule, stationOrder: 5, subscription: await ensurePushSubscription() });
  await store.save();
  assert.equal(attempts, 0);
  key = "Ag";
  if (failure.includes("subscribe")) {
    await assert.rejects(ensurePushSubscription(), { name: "AbortError" });
    const waiting = entries.pendingPushRefresh as { oldEndpoint: string; subscription?: unknown };
    assert.equal(waiting.oldEndpoint, "A");
    assert.equal(waiting.subscription, undefined);
    assert.equal(attempts, 0);
    assert.deepEqual(messages, []);
  }
  if (failure.includes("refresh")) {
    await assert.rejects(ensurePushSubscription(), /offline/);
    assert.ok(entries.pendingPushRefresh);
    assert.deepEqual(messages, [{ type: "RETRY_PUSH_REFRESH" }]);
  }
  const next = await ensurePushSubscription();
  assert.equal(subscribeCalls, failure.includes("subscribe") ? 2 : 1);
  assert.equal(attempts, failure.includes("refresh") ? 2 : 1);
  assert.equal(unsubscribed, 1);
  assert.equal(entries.pendingPushRefresh, undefined);
  store.add({ ...rule, stationOrder: 6, subscription: next });
  await store.save();
  await store.load();
  const sent: string[] = [];
  await new ReminderEngine({
    store, check: async (record) => [{ order: record.stationOrder }],
    send: async (sub) => { sent.push(sub.endpoint); return { ok: true, status: 201 }; }
  }).tick();
  assert.deepEqual(sent, ["B", "B"]);
  assert.deepEqual(store.reminders.map((r) => r.status), ["fired", "fired"]);
}

for (const failure of ["subscribe", "refresh", "subscribe + refresh"]) {
  test(`页面更换 VAPID：${failure} 首次失败，不依赖 SW 事件，重试后两条规则都投向新订阅`, (t) =>
    verifyReplacement(t, failure));
}

async function verifyLostSubscription(t: import("node:test").TestContext, knownOld: boolean, refreshFailure: boolean) {
  const { ensurePushSubscription } = await import(
    `../apps/web/src/push.ts?lost=${knownOld}:${refreshFailure}`
  );
  const { api } = await import("../apps/web/src/api.ts");
  const { ReminderStore, ReminderEngine } = await import("../packages/server/src/reminders.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "chelaile-lost-sub-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ReminderStore(join(dir, "reminders.json"));
  const entries: Record<string, unknown> = {};
  const messages: unknown[] = [];
  let subscribeCalls = 0;
  // 同一 VAPID 公钥 "AQ"；丢失后重订阅仍得到同一公钥下的新端点 B。
  const subscription = (endpoint: string) => ({
    endpoint,
    options: { applicationServerKey: new Uint8Array([1]).buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: endpoint + "-key", auth: endpoint + "-auth" } })
  });
  let current: ReturnType<typeof subscription> | null = subscription("A");
  const reg = Object.assign(new EventTarget(), {
    active: { postMessage: (message: unknown) => messages.push(message) },
    pushManager: {
      getSubscription: async () => current,
      subscribe: async () => {
        assert.equal(current, null);
        subscribeCalls++;
        return current = subscription("B");
      }
    }
  });
  const install = (target: object, name: string, value: unknown) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else Reflect.deleteProperty(target, name);
    });
  };
  install(globalThis, "indexedDB", fakeIndexedDb(entries));
  install(globalThis, "localStorage", { getItem: () => JSON.stringify({ clientId: "device", token: "token" }) });
  install(globalThis, "Notification", { permission: "granted" });
  install(globalThis, "window", { isSecureContext: true, PushManager: {}, Notification });
  install(navigator, "serviceWorker", { register: async () => reg, ready: Promise.resolve(reg) });
  t.mock.method(api, "pushVapidPublicKey", async () => ({ publicKey: "AQ" }));
  let attempts = 0;
  t.mock.method(api, "refreshSubscription", async (payload: Parameters<typeof api.refreshSubscription>[0]) => {
    if (knownOld) assert.equal(payload.oldEndpoint, "A");
    else assert.equal(payload.oldEndpoint, undefined);
    assert.equal(payload.subscription.endpoint, "B");
    if (++attempts === 1 && refreshFailure) throw new Error("offline");
    const updated = await store.commit((draft) =>
      draft.updateSubscription("device", payload.subscription, payload.oldEndpoint)
    );
    return { updated };
  });
  const rule = {
    clientId: "device", cityId: "241", lineId: "1", lineName: "1路", direction: 0,
    stationName: "A站", kind: "board" as const, advance: 0
  };
  store.add({ ...rule, stationOrder: 5, subscription: await ensurePushSubscription() });
  await store.save();
  assert.equal(attempts, 0);
  if (!knownOld) delete entries.lastPushSubscription;
  // 浏览器订阅在页面打开期间丢失，没有额外的 pushsubscriptionchange 事件。
  current = null;
  if (refreshFailure) {
    await assert.rejects(ensurePushSubscription(), /offline/);
    assert.ok(entries.pendingPushRefresh, "迁移失败时保留待同步任务供页面/SW 重试");
    assert.deepEqual(messages, [{ type: "RETRY_PUSH_REFRESH" }]);
  }
  const next = await ensurePushSubscription();
  assert.equal(next.endpoint, "B");
  assert.equal(subscribeCalls, 1);
  assert.equal(attempts, refreshFailure ? 2 : 1);
  assert.equal(entries.pendingPushRefresh, undefined);
  store.add({ ...rule, stationOrder: 6, subscription: next });
  await store.save();
  await store.load();
  const sent: string[] = [];
  await new ReminderEngine({
    store, check: async (record) => [{ order: record.stationOrder }],
    send: async (sub) => { sent.push(sub.endpoint); return { ok: true, status: 201 }; }
  }).tick();
  assert.deepEqual(sent, ["B", "B"]);
  assert.deepEqual(store.reminders.map((r) => r.status), ["fired", "fired"]);
}

for (const knownOld of [true, false]) {
  for (const refreshFailure of [false, true]) {
    test(`页面保持打开时订阅丢失并重订阅：${knownOld ? "已知旧端点" : "未知旧端点"}${refreshFailure ? "且首次同步失败" : ""}，两条规则都投向新订阅`, (t) =>
      verifyLostSubscription(t, knownOld, refreshFailure));
  }
}

async function verifySilentRotation(t: import("node:test").TestContext, refreshFailure: boolean) {
  const { ensurePushSubscription } = await import(
    `../apps/web/src/push.ts?silent=${refreshFailure}`
  );
  const { api } = await import("../apps/web/src/api.ts");
  const { ReminderStore, ReminderEngine } = await import("../packages/server/src/reminders.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "chelaile-silent-sub-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ReminderStore(join(dir, "reminders.json"));
  const entries: Record<string, unknown> = {};
  const messages: unknown[] = [];
  const subscription = (endpoint: string) => ({
    endpoint,
    options: { applicationServerKey: new Uint8Array([1]).buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: endpoint + "-key", auth: endpoint + "-auth" } })
  });
  let current = subscription("A");
  const reg = Object.assign(new EventTarget(), {
    active: { postMessage: (message: unknown) => messages.push(message) },
    pushManager: {
      getSubscription: async () => current,
      subscribe: async () => { throw new Error("同一公钥下不应重新订阅"); }
    }
  });
  const install = (target: object, name: string, value: unknown) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else Reflect.deleteProperty(target, name);
    });
  };
  install(globalThis, "indexedDB", fakeIndexedDb(entries));
  install(globalThis, "localStorage", { getItem: () => JSON.stringify({ clientId: "device", token: "token" }) });
  install(globalThis, "Notification", { permission: "granted" });
  install(globalThis, "window", { isSecureContext: true, PushManager: {}, Notification });
  install(navigator, "serviceWorker", { register: async () => reg, ready: Promise.resolve(reg) });
  t.mock.method(api, "pushVapidPublicKey", async () => ({ publicKey: "AQ" }));
  let attempts = 0;
  t.mock.method(api, "refreshSubscription", async (payload: Parameters<typeof api.refreshSubscription>[0]) => {
    assert.equal(payload.oldEndpoint, "A");
    assert.equal(payload.subscription.endpoint, "B");
    if (++attempts === 1 && refreshFailure) throw new Error("offline");
    const updated = await store.commit((draft) =>
      draft.updateSubscription("device", payload.subscription, payload.oldEndpoint)
    );
    return { updated };
  });
  const rule = {
    clientId: "device", cityId: "241", lineId: "1", lineName: "1路", direction: 0,
    stationName: "A站", kind: "board" as const, advance: 0
  };
  const first = await ensurePushSubscription();
  assert.equal(first.endpoint, "A");
  store.add({ ...rule, stationOrder: 5, subscription: first });
  await store.save();
  assert.equal(attempts, 0);
  // 浏览器已自行换到同一 VAPID 公钥下的新订阅 B，但未派发 pushsubscriptionchange，页面也没有重开。
  current = subscription("B");
  if (refreshFailure) {
    await assert.rejects(ensurePushSubscription(), /offline/);
    assert.ok(entries.pendingPushRefresh, "迁移失败时保留待同步任务供重试");
    assert.deepEqual(messages, [{ type: "RETRY_PUSH_REFRESH" }]);
  }
  const next = await ensurePushSubscription();
  assert.equal(next.endpoint, "B");
  assert.equal(attempts, refreshFailure ? 2 : 1);
  assert.equal(entries.pendingPushRefresh, undefined);
  store.add({ ...rule, stationOrder: 6, subscription: next });
  await store.save();
  await store.load();
  const sent: string[] = [];
  await new ReminderEngine({
    store,
    check: async (record) => [{ order: record.stationOrder }],
    send: async (sub) => {
      assert.equal(sub.endpoint, "B", "旧端点 A 不应再被使用");
      sent.push(sub.endpoint);
      return { ok: true, status: 201 };
    }
  }).tick();
  assert.deepEqual(sent, ["B", "B"]);
  assert.deepEqual(store.reminders.map((r) => r.status), ["fired", "fired"]);
}

for (const refund of [false, true]) {
  test(`页面保持打开时浏览器静默换到同一公钥的新订阅${refund ? "且首次同步失败" : ""}，两条规则都投向新订阅`, (t) =>
    verifySilentRotation(t, refund));
}
