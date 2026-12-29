/* 车来了 · 开放版 Service Worker：应用壳缓存 + Web Push 通知 */
const CACHE_NAME = "chelaile-shell-v2";
const APP_SHELL = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/badge-96.png",
  "/icons/apple-touch-icon.png"
];

// 构建时由 vite.config.ts 替换为完整 precache 清单和内容 hash 版本；
// 只有新缓存完整写入后 install 才会成功，失败时旧缓存与旧 SW 继续提供服务。
self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(APP_SHELL);
      // 应用壳完整缓存后再接管：即使没有页面打开也立即激活新 SW，
      // 避免 pushsubscriptionchange 仍由旧版本 SW 处理而丢失。
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      let hasShell = false;
      try {
        hasShell = Boolean(await cache.match("/index.html"));
      } catch {
        hasShell = false;
      }
      // 缓存缺失（例如浏览器中途清掉缓存）不应让激活失败，否则新 SW 永远无法接管。
      // 只有确认新应用壳完整时才删除旧缓存，避免把仍可离线使用的旧壳一并删掉。
      if (hasShell) {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((key) => key.startsWith("chelaile-shell-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        );
      }
      await self.clients.claim();
      // 不在这里等待网络重试，避免网络慢时阻塞 SW 激活；待同步订阅会在
      // push 事件、页面消息或页面下次打开时重试。
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // API 请求永远走网络，不缓存实时公交数据。
  if (url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match(request)) || (await cache.match("/index.html")) || Response.error();
      })
    );
    return;
  }

  // Vite 构建产物带 hash，可长期缓存；开发期 /src 与 /@vite 不缓存。
  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/") || url.pathname === "/manifest.webmanifest") {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        });
      })
    );
  }
});

function safeTargetUrl(raw) {
  try {
    const target = new URL(typeof raw === "string" && raw ? raw : "/#/near", self.location.origin);
    if (target.origin !== self.location.origin) return "/#/near";
    return target.pathname + target.search + target.hash;
  } catch {
    return "/#/near";
  }
}

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "车来了 · 开放版";
  const options = {
    body: data.body || "",
    icon: "/icons/icon-192.png",
    badge: "/icons/badge-96.png",
    tag: data.tag || undefined,
    renotify: Boolean(data.tag),
    requireInteraction: true,
    vibrate: [180, 80, 180],
    data: { url: safeTargetUrl(data.url) }
  };
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, options),
      retryPendingRefresh().catch(() => false)
    ])
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = safeTargetUrl(event.notification.data && event.notification.data.url);
  const targetUrl = new URL(target, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        // 仅允许复用同源页面，避免把通知点击跳转到其他来源的窗口。
        let sameOrigin = false;
        try {
          sameOrigin = new URL(client.url).origin === self.location.origin;
        } catch {
          sameOrigin = false;
        }
        if (!sameOrigin) continue;
        if ("navigate" in client) {
          return client.navigate(targetUrl).then(() => client.focus()).catch(() => client.focus());
        }
        return client.focus();
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});

self.addEventListener("message", (event) => {
  const type = event.data && event.data.type;
  if (type === "SKIP_WAITING") {
    self.skipWaiting();
    return;
  }
  if (type === "PUSH_REFRESH_SYNCED") {
    const endpoint = typeof event.data.endpoint === "string" ? event.data.endpoint : "";
    event.waitUntil(
      (async () => {
        // 兼容旧页面发来的无 endpoint 消息：用浏览器当前订阅地址作为匹配依据。
        let matchEndpoint = endpoint;
        if (!matchEndpoint) {
          try {
            const current = await self.registration.pushManager.getSubscription();
            matchEndpoint = current && typeof current.endpoint === "string" ? current.endpoint : "";
          } catch {
            matchEndpoint = "";
          }
        }
        if (!matchEndpoint) return;
        // 在同一读写事务内重读并比较 endpoint 后再删除，避免 check-then-delete
        // 竞态误删期间新写入的订阅轮换记录。
        await deletePendingRefreshIf(
          (pending) => pendingEndpointOf(pending) === matchEndpoint
        ).catch(() => undefined);
      })()
    );
    return;
  }
  if (type === "RETRY_PUSH_REFRESH") {
    event.waitUntil(
      retryPendingRefresh()
        .then((synced) => notifyClients({ type: "pushsubscriptionchange", synced: Boolean(synced) }))
        .catch(() => notifyClients({ type: "pushsubscriptionchange", synced: false }))
    );
  }
});

// ---------- 推送订阅轮换：无页面打开时也由 SW 自行恢复并更新服务端 ----------
const PWA_DB_NAME = "chelaile-pwa";
const PWA_DB_VERSION = 1;
const PWA_STORE = "kv";
const PENDING_REFRESH_KEY = "pendingPushRefresh";
const REFRESH_ENDPOINT = "/api/push/refresh-subscription";

function openPwaDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB 不可用"));
      return;
    }
    const request = indexedDB.open(PWA_DB_NAME, PWA_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PWA_STORE)) db.createObjectStore(PWA_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB 打开失败"));
  });
}

function kvGet(key) {
  return openPwaDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(PWA_STORE, "readonly");
        const request = tx.objectStore(PWA_STORE).get(key);
        let value;
        request.onsuccess = () => {
          value = request.result;
        };
        tx.oncomplete = () => {
          db.close();
          resolve(value);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error || request.error || new Error("读取失败"));
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error || new Error("读取中止"));
        };
      })
  );
}

function kvSet(key, value) {
  return openPwaDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(PWA_STORE, "readwrite");
        tx.objectStore(PWA_STORE).put(value, key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error || new Error("写入失败"));
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error || new Error("写入中止"));
        };
      })
  );
}

function kvDelete(key) {
  return openPwaDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(PWA_STORE, "readwrite");
        tx.objectStore(PWA_STORE).delete(key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error || new Error("删除失败"));
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error || new Error("删除中止"));
        };
      })
  );
}

function pendingEndpointOf(pending) {
  return pending &&
    typeof pending === "object" &&
    pending.subscription &&
    typeof pending.subscription.endpoint === "string"
    ? pending.subscription.endpoint
    : "";
}

function sameSubscriptionPayload(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const as = a.subscription;
  const bs = b.subscription;
  if (!as || !bs || typeof as !== "object" || typeof bs !== "object") return false;
  const ak = as.keys;
  const bk = bs.keys;
  if (!ak || !bk || typeof ak !== "object" || typeof bk !== "object") return false;
  return (
    as.endpoint === bs.endpoint &&
    ak.p256dh === bk.p256dh &&
    ak.auth === bk.auth &&
    (a.oldEndpoint || "") === (b.oldEndpoint || "")
  );
}

/** 在同一 IndexedDB 读写事务中重读 pending，仅当仍匹配快照时才删除（原子 CAS）。 */
function deletePendingRefreshIf(predicate) {
  return openPwaDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(PWA_STORE, "readwrite");
        const store = tx.objectStore(PWA_STORE);
        let deleted = false;
        let request;
        try {
          request = store.get(PENDING_REFRESH_KEY);
        } catch (err) {
          db.close();
          reject(err);
          return;
        }
        request.onsuccess = () => {
          let matches = false;
          try {
            matches = Boolean(predicate(request.result));
          } catch {
            matches = false;
          }
          if (matches) {
            store.delete(PENDING_REFRESH_KEY);
            deleted = true;
          }
        };
        tx.oncomplete = () => {
          db.close();
          resolve(deleted);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error || request.error || new Error("删除失败"));
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error || new Error("删除中止"));
        };
      })
  );
}

function urlBase64ToUint8Array(value) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function notifyClients(message) {
  return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
    for (const client of clients) client.postMessage(message);
  });
}

async function refreshClientAuthInSw(failedToken) {
  const auth = await kvGet("clientAuth");
  if (!auth || typeof auth.token !== "string" || !auth.token) return null;
  // 其他上下文/上一次尝试可能已把新 token 写入 IDB：直接复用，避免重复刷新。
  if (failedToken && auth.token !== failedToken) return auth;
  const response = await fetch("/api/client/refresh", {
    method: "POST",
    headers: { Accept: "application/json", Authorization: "Bearer " + auth.token }
  });
  if (!response.ok) return null;
  let body;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  if (
    !body ||
    !body.ok ||
    !body.data ||
    typeof body.data.clientId !== "string" ||
    typeof body.data.token !== "string" ||
    !body.data.clientId ||
    !body.data.token
  ) {
    return null;
  }
  const next = { clientId: body.data.clientId, token: body.data.token };
  await kvSet("clientAuth", next);
  return next;
}

async function sendSubscriptionRefresh(payload, token, allowRefresh = true) {
  let currentToken = token;
  let response = await fetch(REFRESH_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + currentToken
    },
    body: JSON.stringify(payload)
  });
  if (response.status === 401 && allowRefresh) {
    const refreshed = await refreshClientAuthInSw(currentToken);
    if (!refreshed) {
      const error = new Error("客户端令牌已过期且刷新失败");
      error.authUnavailable = true;
      error.currentToken = currentToken;
      throw error;
    }
    currentToken = refreshed.token;
    response = await fetch(REFRESH_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + currentToken
      },
      body: JSON.stringify(payload)
    });
    if (response.status === 401) {
      // 已用刷新后的新 token 重试仍 401，继续刷新只会形成循环；保留 pending 等页面恢复。
      const error = new Error("刷新后的客户端令牌仍被拒绝，停止重试");
      error.authUnavailable = true;
      error.currentToken = currentToken;
      throw error;
    }
  }
  if (!response.ok) {
    const error = new Error("更新服务端推送订阅失败（" + response.status + "）");
    // 调用方随后重试时必须使用刷新后的 token，避免拿旧 token 再次 401 重复刷新。
    error.currentToken = currentToken;
    throw error;
  }
  return currentToken;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 带有限退避重试地同步新订阅；失败后由调用方持久化 pending 等待下次重试。 */
async function sendSubscriptionRefreshWithRetry(payload, token) {
  let currentToken = token;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await sendSubscriptionRefresh(payload, currentToken);
      return;
    } catch (err) {
      lastError = err;
      if (err && typeof err.currentToken === "string" && err.currentToken) {
        currentToken = err.currentToken;
      }
      // 令牌无法刷新时重试没有意义，保留 pending 等页面打开后恢复会话。
      if (err && err.authUnavailable) throw err;
      if (attempt < 2) await wait(300 * (attempt + 1));
    }
  }
  throw lastError;
}

/** 重试上次失败或中断的订阅同步；成功则清除 pending。 */
async function retryPendingRefresh() {
  const pending = await kvGet(PENDING_REFRESH_KEY);
  if (!pending || typeof pending !== "object" || !pending.subscription) return false;
  const clientAuth = await kvGet("clientAuth");
  if (!clientAuth || typeof clientAuth.token !== "string" || !clientAuth.token) return false;
  const payload = { subscription: pending.subscription };
  if (pending.oldEndpoint) payload.oldEndpoint = pending.oldEndpoint;
  try {
    await sendSubscriptionRefreshWithRetry(payload, clientAuth.token);
  } catch {
    return false;
  }
  // 只删除本次发送的快照；发送期间若又写入新的轮换 pending，必须保留。
  await deletePendingRefreshIf((current) => sameSubscriptionPayload(current, payload));
  await notifyClients({ type: "pushsubscriptionchange", synced: true });
  return true;
}

async function handlePushSubscriptionChange(event) {
  const oldEndpoint = event.oldSubscription && event.oldSubscription.endpoint;
  let newSubscription = event.newSubscription || null;
  const clientAuth = await kvGet("clientAuth");
  const vapidPublicKey = await kvGet("vapidPublicKey");
  if (
    !clientAuth ||
    typeof clientAuth.token !== "string" ||
    !clientAuth.token ||
    typeof vapidPublicKey !== "string" ||
    !vapidPublicKey
  ) {
    await notifyClients({ type: "pushsubscriptionchange", synced: false });
    return;
  }

  if (!newSubscription) {
    const reg = self.registration;
    const existing = await reg.pushManager.getSubscription();
    if (existing && (!oldEndpoint || existing.endpoint !== oldEndpoint)) {
      newSubscription = existing;
    } else {
      if (existing) {
        try {
          await existing.unsubscribe();
        } catch {
          // ignore
        }
      }
      newSubscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey)
      });
    }
  }

  const json = typeof newSubscription.toJSON === "function" ? newSubscription.toJSON() : {};
  const endpoint = json.endpoint || newSubscription.endpoint;
  const p256dh = json.keys && json.keys.p256dh;
  const authKey = json.keys && json.keys.auth;
  if (!endpoint || !p256dh || !authKey) throw new Error("新推送订阅缺少密钥");

  const payload = { subscription: { endpoint, keys: { p256dh, auth: authKey } } };
  if (oldEndpoint) payload.oldEndpoint = oldEndpoint;
  try {
    await sendSubscriptionRefreshWithRetry(payload, clientAuth.token);
  } catch (err) {
    // 持久化待同步订阅，新的 endpoint 不能丢；页面下次打开或 SW 再次激活/收到推送时重试。
    await kvSet(PENDING_REFRESH_KEY, payload).catch(() => undefined);
    await notifyClients({ type: "pushsubscriptionchange", synced: false });
    throw err;
  }
  // 只清理与本次成功同步内容完全一致的 pending，避免覆盖期间的并发轮换。
  await deletePendingRefreshIf((current) => sameSubscriptionPayload(current, payload)).catch(
    () => undefined
  );
  await notifyClients({ type: "pushsubscriptionchange", synced: true });
}

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    handlePushSubscriptionChange(event).catch(() =>
      notifyClients({ type: "pushsubscriptionchange", synced: false })
    )
  );
});
