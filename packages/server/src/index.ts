import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ChelaileClient } from "../../protocol/src/index.ts";
import { TtlCache } from "./cache.ts";
import * as routes from "./routes.ts";
import { ReminderEngine, ReminderStore, loadOrCreateVapid, reminderDetailParams } from "./reminders.ts";
import { sendPush } from "./webpush.ts";
import { loadOrCreateAuthSecret } from "./auth.ts";
import { createApp } from "./app.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const WEB_DIST = join(REPO_ROOT, "apps/web/dist");
const DATA_DIR = resolve(process.env.CHELAILE_DATA_DIR ?? join(REPO_ROOT, "data"));

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1";
const LOG_ENABLED = process.env.CHELAILE_LOG !== "0";

const client = new ChelaileClient({
  baseUrl: process.env.CHELAILE_BASE_URL ?? undefined,
  apiBaseUrl: process.env.CHELAILE_API_BASE_URL ?? undefined,
  timeoutMs: 12000
});

const cache = new TtlCache(800);
const store = new ReminderStore(join(DATA_DIR, "reminders.json"), {
  maxActiveTotal: Number(process.env.CHELAILE_MAX_ACTIVE_TOTAL ?? 200),
  maxTotalRecords: Number(process.env.CHELAILE_MAX_TOTAL_REMINDERS ?? 2000)
});
await store.load();
const vapid = await loadOrCreateVapid(join(DATA_DIR, "vapid.json"));
const authSecret = await loadOrCreateAuthSecret(join(DATA_DIR, "auth-secret"));

const allowedOrigins = (process.env.CHELAILE_ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
function parseTrustProxy(raw: string | undefined): boolean | number {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value || value === "0" || value === "false") return false;
  if (value === "true") return true;
  const hops = Number(value);
  if (Number.isInteger(hops) && hops >= 1 && hops <= 16) return hops;
  return false;
}

const ttlDays = Number(process.env.CHELAILE_TOKEN_TTL_DAYS ?? 30);
const tokenTtlSeconds =
  Number.isFinite(ttlDays) && ttlDays >= 1 ? Math.floor(ttlDays * 24 * 3600) : 30 * 24 * 3600;

const app = createApp({
  store,
  vapid,
  authSecret,
  client,
  cache,
  webDist: WEB_DIST,
  logger: (message) => console.log(message),
  logEnabled: LOG_ENABLED,
  trustProxy: parseTrustProxy(process.env.CHELAILE_TRUST_PROXY),
  allowedOrigins,
  tokenTtlSeconds
});

const engine = new ReminderEngine({
  store,
  check: async (record, roundStart) => {
    const result = await routes.lineDetail(app.ctx, record.cityId, reminderDetailParams(record), roundStart);
    return result.data.buses ?? [];
  },
  send: (subscription, message, ttlSeconds) => sendPush(subscription, message, vapid, { ttlSeconds }),
  log: (message) => {
    if (LOG_ENABLED) console.log(message);
  }
});

app.server.listen(PORT, HOST, () => {
  console.log(`车来了开放版服务已启动: http://${HOST}:${PORT}`);
  if (LOG_ENABLED) {
    console.log(`上游接口: ${client.baseUrl} / ${client.apiBaseUrl}`);
    if (!existsSync(WEB_DIST)) console.log("（未找到 apps/web/dist，仅提供 /api）");
    console.log(`数据目录: ${DATA_DIR}（提醒、VAPID 与签名密钥保存在本地，切勿提交）`);
  }
});

const reminderInterval = Number(process.env.CHELAILE_REMINDER_INTERVAL_MS ?? 15_000);
engine.start(Number.isFinite(reminderInterval) && reminderInterval >= 1000 ? reminderInterval : 15_000);

let closing = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (closing) return;
    closing = true;
    console.log("\n正在关闭…");
    app.server.close();
    // 关闭监听后让 Node 等待剩余 HTTP 请求和文件写入自然结束。
    void engine.stop().then(() => store.save()).catch((err) => {
      console.error("退出时保存提醒失败", err);
      process.exitCode = 1;
    });
  });
}
