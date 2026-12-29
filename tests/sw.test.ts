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
            tx.objectStore = () => ({
              get(key: string) {
                const getRequest: Record<string, unknown> = {};
                queueMicrotask(() => {
                  getRequest.result = entries[key];
                  (getRequest.onsuccess as (() => void) | undefined)?.();
                  queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
                });
                return getRequest;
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
