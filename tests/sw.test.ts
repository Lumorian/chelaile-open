import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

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
            const operations: Array<() => void> = [];
            tx.objectStore = () => ({
              get(key: string) {
                const getRequest: Record<string, unknown> = {};
                operations.push(() => {
                  getRequest.result = entries[key];
                  queueMicrotask(() => {
                    (getRequest.onsuccess as (() => void) | undefined)?.();
                    queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
                  });
                });
                return getRequest;
              },
              put(value: unknown, key: string) {
                operations.push(() => {
                  entries[key] = value;
                  queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
                });
                return {};
              },
              delete(key: string) {
                operations.push(() => {
                  delete entries[key];
                  queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
                });
                return {};
              }
            });
            queueMicrotask(() => {
              try {
                for (const operation of operations) operation();
              } catch (err) {
                tx.error = err;
                (tx.onerror as (() => void) | undefined)?.();
              }
            });
            return tx;
          }
        };
        (request.onsuccess as (() => void) | undefined)?.();
      });
      return request;
    }
  };
}

test("Service Worker：无页面时也能在 pushsubscriptionchange 自行重订阅并同步服务端", async () => {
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
  const sandbox = {
    console,
    Uint8Array,
    atob: globalThis.atob,
    Response,
    URL,
    indexedDB: fakeIndexedDb({
      clientAuth: { clientId: "c-1", token: "signed.token" },
      vapidPublicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U"
    }),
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

test("Service Worker：PUSH_REFRESH_SYNCED 仅清理 endpoint 匹配的 pending，避免覆盖期间的新轮换", async () => {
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
  const dispatch = async (endpoint: string) => {
    const waits: Promise<unknown>[] = [];
    handler({
      data: { type: "PUSH_REFRESH_SYNCED", endpoint },
      waitUntil(promise: Promise<unknown>) {
        waits.push(promise);
      }
    });
    await Promise.all(waits);
  };

  await dispatch("https://fcm.googleapis.com/stale");
  assert.ok(entries.pendingPushRefresh, "页面同步的是旧 endpoint，不能删除更新的 pending");
  await dispatch("https://fcm.googleapis.com/newer");
  assert.equal(entries.pendingPushRefresh, undefined, "endpoint 匹配时必须清理 pending");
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
