import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ChelaileClient, ApiError } from "../../protocol/src/index.ts";
import { TtlCache } from "./cache.ts";
import * as routes from "./routes.ts";
import {
  ReminderEngine,
  ReminderStore,
  ReminderValidationError,
  loadOrCreateVapid,
  validateReminderInput,
  validateSubscription,
  type ReminderRecord
} from "./reminders.ts";
import { sendPush, type PushSubscriptionRecord, type VapidKeys } from "./webpush.ts";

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
const ctx: routes.RequestContext = { client, cache };

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".map": "application/json; charset=utf-8"
};

const MAX_BODY_BYTES = 64 * 1024;

class BadRequest extends Error {}
class HttpErrorLike extends Error {
  status?: number;
}

class UpstreamError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 502) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store"
  });
  res.end(payload);
}

function num(url: URL, key: string, fallback?: number): number {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === "") {
    if (fallback !== undefined) return fallback;
    throw new BadRequest("缺少参数 " + key);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new BadRequest("参数 " + key + " 不是数字");
  return value;
}

function str(url: URL, key: string, fallback?: string): string {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === "") {
    if (fallback !== undefined) return fallback;
    throw new BadRequest("缺少参数 " + key);
  }
  return raw;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const pieces: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new BadRequest("请求体过大");
    pieces.push(buf);
  }
  const text = Buffer.concat(pieces).toString("utf8").trim();
  if (!text) throw new BadRequest("请求体不能为空");
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest("请求体不是合法 JSON");
  }
}

interface ApiResponse {
  status: number;
  body: unknown;
}

/** 去掉推送订阅密钥、clientId 等敏感字段后的提醒视图。 */
function publicReminder(r: ReminderRecord) {
  const { subscription: _subscription, clientId: _clientId, nextStationName, id, lineId, lineName, cityId, direction, stationName, stationOrder, advance, kind, createdAt, expiresAt, status, lastCheckedAt, lastAttemptAt, lastError, firedAt } = r;
  return { id, lineId, lineName, cityId, direction, stationName, nextStationName, stationOrder, advance, kind, createdAt, expiresAt, status, lastCheckedAt, lastAttemptAt, lastError, firedAt };
}

interface ApiDeps {
  store: ReminderStore;
  vapid: VapidKeys;
}

/** API 路由表：返回 {status, body}。 */
async function handleApi(
  path: string,
  url: URL,
  req: IncomingMessage,
  method: string,
  deps: ApiDeps
): Promise<ApiResponse | null> {
  const isGet = method === "GET" || method === "HEAD";

  if (path === "/api/health" && isGet) {
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          status: "ok",
          upstream: client.baseUrl,
          upstreamApi: client.apiBaseUrl,
          time: new Date().toISOString(),
          pushConfigured: Boolean(deps.vapid.publicKey),
          reminders: deps.store.reminders.filter((r) => r.status === "active").length
        }
      }
    };
  }

  if (path === "/api/push/vapid-public-key") {
    if (!isGet) return methodNotAllowed();
    return {
      status: 200,
      body: { ok: true, data: { publicKey: deps.vapid.publicKey, subject: deps.vapid.subject } }
    };
  }

  if (path === "/api/push/test") {
    if (method !== "POST") return methodNotAllowed();
    const raw = await readJsonBody(req);
    const subscription = validateSubscription(raw);
    const sent = await sendPush(
      subscription,
      {
        title: "车来了 Open",
        body: "如果你看到这条通知，说明 Web Push 已可用。",
        url: "/#/settings",
        tag: "chelaile-test"
      },
      deps.vapid
    );
    if (!sent.ok) {
      return {
        status: sent.gone ? 410 : 502,
        body: { ok: false, error: sent.error ?? "推送失败", pushServiceStatus: sent.status, gone: sent.gone === true }
      };
    }
    return { status: 200, body: { ok: true, data: { delivered: true, pushServiceStatus: sent.status } } };
  }

  if (path === "/api/push/refresh-subscription") {
    if (method !== "POST") return methodNotAllowed();
    const raw = await readJsonBody(req);
    if (!raw || typeof raw !== "object") throw new BadRequest("请求体必须是对象");
    const body = raw as Record<string, unknown>;
    const clientId = typeof body.clientId === "string" && body.clientId.trim() ? body.clientId.trim().slice(0, 100) : "";
    if (!clientId) throw new BadRequest("缺少 clientId");
    const subscription = validateSubscription(body.subscription);
    const oldEndpoint = typeof body.oldEndpoint === "string" && body.oldEndpoint ? body.oldEndpoint : undefined;
    const updated = deps.store.updateSubscription(clientId, subscription, oldEndpoint);
    if (updated > 0) await deps.store.save();
    return { status: 200, body: { ok: true, data: { updated } } };
  }

  if (path === "/api/reminders") {
    if (isGet) {
      const clientId = str(url, "clientId");
      const reminders = deps.store.listForClient(clientId).map(publicReminder);
      return { status: 200, body: { ok: true, data: { reminders } } };
    }
    if (method === "POST") {
      const raw = await readJsonBody(req);
      const input = validateReminderInput(raw);
      const record = deps.store.add(input);
      await deps.store.save();
      return { status: 201, body: { ok: true, data: { reminder: publicReminder(record) } } };
    }
    return methodNotAllowed();
  }

  const reminderPath = path.match(/^\/api\/reminders\/([^/]+)$/);
  if (reminderPath) {
    if (method !== "DELETE") return methodNotAllowed();
    const id = decodeURIComponent(reminderPath[1]);
    const clientId = str(url, "clientId");
    if (!deps.store.remove(id, clientId)) {
      return { status: 404, body: { ok: false, error: "提醒不存在" } };
    }
    await deps.store.save();
    return { status: 200, body: { ok: true, data: { removed: true } } };
  }

  if (!isGet) return null;

  if (path === "/api/cities") {
    return { status: 200, body: { ok: true, ...(await routes.getCities(ctx)) } };
  }
  if (path === "/api/locate") {
    const lat = num(url, "lat");
    const lng = num(url, "lng");
    return { status: 200, body: { ok: true, ...(await routes.locateCity(ctx, lat, lng)) } };
  }
  if (path === "/api/lines") {
    const cityId = str(url, "cityId", "241");
    const q = str(url, "q", "");
    const limit = num(url, "limit", 40);
    return { status: 200, body: { ok: true, ...(await routes.searchLines(ctx, cityId, q, limit)) } };
  }
  if (path === "/api/nearby/lines") {
    const cityId = str(url, "cityId", "241");
    const lat = num(url, "lat");
    const lng = num(url, "lng");
    return { status: 200, body: { ok: true, ...(await routes.nearbyLines(ctx, cityId, lat, lng)) } };
  }
  if (path === "/api/nearby/stations") {
    const cityId = str(url, "cityId", "241");
    const lat = num(url, "lat");
    const lng = num(url, "lng");
    return { status: 200, body: { ok: true, ...(await routes.nearbyStations(ctx, cityId, lat, lng)) } };
  }
  const lineRoute = path.match(/^\/api\/line\/([^/]+)\/route$/);
  if (lineRoute) {
    const cityId = str(url, "cityId", "241");
    return { status: 200, body: { ok: true, ...(await routes.lineRoute(ctx, decodeURIComponent(lineRoute[1]), cityId)) } };
  }
  const lineDetail = path.match(/^\/api\/line\/([^/]+)\/detail$/);
  if (lineDetail) {
    const cityId = str(url, "cityId", "241");
    return {
      status: 200,
      body: {
        ok: true,
        ...(await routes.lineDetail(ctx, cityId, {
          lineId: decodeURIComponent(lineDetail[1]),
          lineName: str(url, "lineName", ""),
          direction: str(url, "direction", "0"),
          stationName: str(url, "stationName", ""),
          nextStationName: str(url, "nextStationName", ""),
          lineNo: str(url, "lineNo", ""),
          targetOrder: str(url, "targetOrder", "0")
        }))
      }
    };
  }
  const station = path.match(/^\/api\/station\/([^/]+)$/);
  if (station) {
    const cityId = str(url, "cityId", "241");
    const name = str(url, "name", "");
    return { status: 200, body: { ok: true, ...(await routes.stationDetail(ctx, cityId, decodeURIComponent(station[1]), name)) } };
  }
  return null;
}

function methodNotAllowed(): ApiResponse {
  return { status: 405, body: { ok: false, error: "不支持的请求方法" } };
}

async function serveStatic(path: string, res: ServerResponse): Promise<boolean> {
  if (!existsSync(WEB_DIST)) return false;
  const rel = path === "/" ? "/index.html" : path;
  let file = resolve(WEB_DIST, "." + rel);
  if (file !== WEB_DIST && !file.startsWith(WEB_DIST + sep)) return false;
  if (!existsSync(file) || !extname(file)) file = join(WEB_DIST, "index.html");
  try {
    const buf = await readFile(file);
    res.writeHead(200, {
      "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
      "Content-Length": buf.length,
      "Cache-Control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache"
    });
    res.end(buf);
    return true;
  } catch {
    return false;
  }
}

const store = new ReminderStore(join(DATA_DIR, "reminders.json"));
await store.load();
const vapid = await loadOrCreateVapid(join(DATA_DIR, "vapid.json"));

const engine = new ReminderEngine({
  store,
  check: async (record) => {
    const result = await routes.lineDetail(ctx, record.cityId, {
      lineId: record.lineId,
      lineName: record.lineName,
      direction: String(record.direction),
      stationName: record.stationName,
      nextStationName: record.nextStationName ?? "",
      targetOrder: String(record.stationOrder)
    });
    return result.data.buses ?? [];
  },
  send: (subscription, message) => sendPush(subscription, message, vapid),
  log: (message) => console.log(message)
});

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const started = Date.now();
  const url = new URL(req.url ?? "/", "http://" + (req.headers.host ?? "localhost"));
  const path = url.pathname;
  const method = (req.method ?? "GET").toUpperCase();

  // CORS：本地开发时 vite 跑在另一个端口，直接放开。
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin ?? "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Vary", "Origin");
  if (method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }

  if (path.startsWith("/api/")) {
    try {
      const result = await handleApi(path, url, req, method, { store, vapid });
      if (!result) {
        if (method !== "GET" && method !== "HEAD") {
          sendJson(res, 405, { ok: false, error: "不支持的请求方法" });
        } else {
          sendJson(res, 404, { ok: false, error: "未知接口: " + path });
        }
        return;
      }
      sendJson(res, result.status, result.body);
    } catch (err) {
      const status =
        err instanceof BadRequest || err instanceof ReminderValidationError
          ? 400
          : err instanceof UpstreamError
            ? err.statusCode
            : 502;
      const body = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: err instanceof ApiError ? err.status : err instanceof HttpErrorLike ? String(err.status) : undefined
      };
      sendJson(res, status, body);
    } finally {
      if (LOG_ENABLED) {
        const ms = Date.now() - started;
        console.log(`${method} ${url.pathname}${url.search} ${ms}ms`);
      }
    }
    return;
  }

  if (method !== "GET" && method !== "HEAD") {
    sendJson(res, 405, { ok: false, error: "只支持 GET" });
    return;
  }
  if (await serveStatic(path, res)) return;
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("404 Not Found\n提示：先执行 npm run build 生成前端静态文件。\n");
});

server.listen(PORT, HOST, () => {
  console.log(`车来了开放版服务已启动: http://${HOST}:${PORT}`);
  console.log(`上游接口: ${client.baseUrl} / ${client.apiBaseUrl}`);
  if (!existsSync(WEB_DIST)) console.log("（未找到 apps/web/dist，仅提供 /api）");
  if (LOG_ENABLED) console.log(`数据目录: ${DATA_DIR}（提醒与 VAPID 密钥保存在本地）`);
});

const reminderInterval = Number(process.env.CHELAILE_REMINDER_INTERVAL_MS ?? 15_000);
engine.start(Number.isFinite(reminderInterval) && reminderInterval >= 1000 ? reminderInterval : 15_000);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.log("\n正在关闭…");
    engine.stop();
    server.close(() => process.exit(0));
  });
}
