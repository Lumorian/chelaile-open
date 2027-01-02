/**
 * PWA 的 IndexedDB KV 存储（chelaile-pwa / kv）。
 * 页面与 Service Worker 共用同名数据库：token 与 VAPID 公钥在页面侧写入，
 * SW 在无页面打开时读取它们以恢复推送订阅。
 */
export const PWA_DB_NAME = "chelaile-pwa";
export const PWA_DB_VERSION = 1;
export const PWA_STORE = "kv";

export function openPwaDb(): Promise<IDBDatabase> {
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
    request.onerror = () => reject(request.error ?? new Error("IndexedDB 打开失败"));
  });
}

export function kvGet<T = unknown>(key: string): Promise<T | undefined> {
  return openPwaDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(PWA_STORE, "readonly");
        const request = tx.objectStore(PWA_STORE).get(key);
        let value: T | undefined;
        request.onsuccess = () => {
          value = request.result as T | undefined;
        };
        tx.oncomplete = () => {
          db.close();
          resolve(value);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? request.error ?? new Error("读取失败"));
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error("读取中止"));
        };
      })
  );
}

export function kvSet(key: string, value: unknown): Promise<void> {
  return openPwaDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(PWA_STORE, "readwrite");
        tx.objectStore(PWA_STORE).put(value, key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error("写入失败"));
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error("写入中止"));
        };
      })
  );
}

export function kvDelete(key: string): Promise<void> {
  return openPwaDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(PWA_STORE, "readwrite");
        tx.objectStore(PWA_STORE).delete(key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error("删除失败"));
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error("删除中止"));
        };
      })
  );
}

/** 在读取浏览器订阅前取号，和 SW 轮换共用读写事务顺序，不持锁等待网络。 */
export async function nextPushVersion(): Promise<number> {
  const db = await openPwaDb();
  try {
    return await new Promise<number>((resolve, reject) => {
      const tx = db.transaction(PWA_STORE, "readwrite");
      const store = tx.objectStore(PWA_STORE);
      const request = store.get("pushVersion");
      let version: number;
      request.onsuccess = () => {
        version = Math.max(Date.now(), (request.result ?? 0) + 1);
        store.put(version, "pushVersion");
      };
      tx.oncomplete = () => resolve(version);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("推送订阅版本写入失败"));
    });
  } finally {
    db.close();
  }
}

/** 与 SW 共用的待同步任务必须在同一读写事务里比较和更新，避免覆盖较新的轮换。 */
export async function kvUpdate<T>(key: string, edit: (current: T | undefined) => T | undefined): Promise<T | undefined> {
  const db = await openPwaDb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(PWA_STORE, "readwrite");
      const store = tx.objectStore(PWA_STORE);
      const request = store.get(key);
      let next: T | undefined;
      request.onsuccess = () => {
        next = edit(request.result);
        if (next === request.result) return;
        if (next) store.put(next, key);
        else store.delete(key);
      };
      tx.oncomplete = () => resolve(next);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("更新失败"));
    });
  } finally {
    db.close();
  }
}
