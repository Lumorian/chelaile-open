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

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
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
    data: { url: data.url || "/#/near" }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || "/#/near";
  const targetUrl = new URL(target, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin)) {
          if ("navigate" in client) {
            return client.navigate(targetUrl).then(() => client.focus()).catch(() => client.focus());
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

// ---------- 推送订阅轮换：无页面打开时也由 SW 自行恢复并更新服务端 ----------
const PWA_DB_NAME = "chelaile-pwa";
const PWA_DB_VERSION = 1;
const PWA_STORE = "kv";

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
  const response = await fetch("/api/push/refresh-subscription", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + clientAuth.token
    },
    body: JSON.stringify(payload)
  });
  if (!response.ok) throw new Error("更新服务端推送订阅失败（" + response.status + "）");
  await notifyClients({ type: "pushsubscriptionchange", synced: true });
}

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    handlePushSubscriptionChange(event).catch(() =>
      notifyClients({ type: "pushsubscriptionchange", synced: false })
    )
  );
});
