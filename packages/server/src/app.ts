import { createServer, type IncomingMessage, type Server } from "node:http";
import type { ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { ApiError, type ChelaileClient } from "../../protocol/src/index.ts";
import { TtlCache } from "./cache.ts";
import * as routes from "./routes.ts";
import {
  ReminderStore,
  ReminderValidationError,
  validateReminderInput,
  validateSubscription,
  type ReminderRecord
} from "./reminders.ts";
import { sendPush, type VapidKeys } from "./webpush.ts";
import { createClientCredentials, verifyClientToken } from "./auth.ts";
import { DEFAULT_RATE_LIMITS, RateLimiter, type RateLimitBucket, type RateLimitRules } from "./ratelimit.ts";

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
class UpstreamError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 502) {
    super(message);
    this.statusCode = statusCode;
  }
}

interface ApiResponse {
  status: number;
  body: unknown;
}

export interface AppOptions {
  store: ReminderStore;
  vapid: VapidKeys;
  authSecret: string;
  client: ChelaileClient;
  cache?: TtlCache;
  webDist: string;
  logger?: (message: string) => void;
  logEnabled?: boolean;
  rateLimits?: Partial<RateLimitRules>;
  trustProxy?: boolean;
  now?: () => number;
  sendPush?: typeof sendPush;
}

export interface BuiltApp {
  server: Server;
  ctx: routes.RequestContext;
  handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(payload);
}

function methodNotAllowed(): ApiResponse {
  return { status: 405, body: { ok: false, error: "不支持的请求方法" } };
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

/** 去掉推送订阅密钥、clientId 等敏感字段后的提醒视图。 */
function publicReminder(r: ReminderRecord) {
  const { subscription: _subscription, clientId: _clientId, nextStationName, id, lineId, lineName, cityId, direction, stationName, stationOrder, advance, kind, createdAt, expiresAt, status, lastCheckedAt, lastAttemptAt, lastError, firedAt } = r;
  return { id, lineId, lineName, cityId, direction, stationName, nextStationName, stationOrder, advance, kind, createdAt, expiresAt, status, lastCheckedAt, lastAttemptAt, lastError, firedAt };
}

function bearerToken(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (!raw) return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token || null;
}

interface ApiDeps {
  store: ReminderStore;
  vapid: VapidKeys;
  authSecret: string;
  ctx: routes.RequestContext;
  send: typeof sendPush;
  logger: (message: string) => void;
}

function unauthorized(): ApiResponse {
  return { status: 401, body: { ok: false, error: "未授权：缺少或无效的客户端令牌" } };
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
          upstream: deps.ctx.client.baseUrl,
          upstreamApi: deps.ctx.client.apiBaseUrl,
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

  if (path === "/api/client/register") {
    if (method !== "POST") return methodNotAllowed();
    return { status: 201, body: { ok: true, data: createClientCredentials(deps.authSecret) } };
  }

  if (path === "/api/push/test") {
    if (method !== "POST") return methodNotAllowed();
    const token = bearerToken(req);
    const clientId = token ? verifyClientToken(token, deps.authSecret) : null;
    if (!clientId) return unauthorized();
    const raw = await readJsonBody(req);
    const subscription = validateSubscription(raw);
    const sent = await deps.send(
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
      deps.logger(`推送测试失败（client=${clientId.slice(0, 12)}…, status=${sent.status}）`);
      return {
        status: sent.gone ? 410 : 502,
        body: { ok: false, error: sent.gone ? "推送订阅已失效，请重新开启通知" : "推送服务请求失败，请稍后再试" }
      };
    }
    return { status: 200, body: { ok: true, data: { delivered: true } } };
  }

  if (path === "/api/push/refresh-subscription") {
    if (method !== "POST") return methodNotAllowed();
    const token = bearerToken(req);
    const clientId = token ? verifyClientToken(token, deps.authSecret) : null;
    if (!clientId) return unauthorized();
    const raw = await readJsonBody(req);
    if (!raw || typeof raw !== "object") throw new BadRequest("请求体必须是对象");
    const body = raw as Record<string, unknown>;
    const subscription = validateSubscription(body.subscription);
    const oldEndpoint = typeof body.oldEndpoint === "string" && body.oldEndpoint ? body.oldEndpoint.slice(0, 2048) : undefined;
    const updated = deps.store.updateSubscription(clientId, subscription, oldEndpoint);
    if (updated > 0) await deps.store.save();
    return { status: 200, body: { ok: true, data: { updated } } };
  }

  if (path === "/api/reminders") {
    if (isGet) {
      const token = bearerToken(req);
      const clientId = token ? verifyClientToken(token, deps.authSecret) : null;
      if (!clientId) return unauthorized();
      const reminders = deps.store.listForClient(clientId).map(publicReminder);
      return { status: 200, body: { ok: true, data: { reminders } } };
    }
    if (method === "POST") {
      const token = bearerToken(req);
      const clientId = token ? verifyClientToken(token, deps.authSecret) : null;
      if (!clientId) return unauthorized();
      const raw = await readJsonBody(req);
      const input = validateReminderInput(raw, { clientId });
      const record = deps.store.add(input);
      await deps.store.save();
      return { status: 201, body: { ok: true, data: { reminder: publicReminder(record) } } };
    }
    return methodNotAllowed();
  }

  const reminderPath = path.match(/^\/api\/reminders\/([^/]+)$/);
  if (reminderPath) {
    if (method !== "DELETE") return methodNotAllowed();
    const token = bearerToken(req);
    const clientId = token ? verifyClientToken(token, deps.authSecret) : null;
    if (!clientId) return unauthorized();
    const id = decodeURIComponent(reminderPath[1]);
    if (!deps.store.remove(id, clientId)) {
      return { status: 404, body: { ok: false, error: "提醒不存在" } };
    }
    await deps.store.save();
    return { status: 200, body: { ok: true, data: { removed: true } } };
  }

  if (!isGet) return null;

  if (path === "/api/cities") {
    return { status: 200, body: { ok: true, ...(await routes.getCities(deps.ctx)) } };
  }
  if (path === "/api/locate") {
    const lat = num(url, "lat");
    const lng = num(url, "lng");
    return { status: 200, body: { ok: true, ...(await routes.locateCity(deps.ctx, lat, lng)) } };
  }
  if (path === "/api/lines") {
    const cityId = str(url, "cityId", "241");
    const q = str(url, "q", "");
    const limit = num(url, "limit", 40);
    return { status: 200, body: { ok: true, ...(await routes.searchLines(deps.ctx, cityId, q, limit)) } };
  }
  if (path === "/api/nearby/lines") {
    const cityId = str(url, "cityId", "241");
    const lat = num(url, "lat");
    const lng = num(url, "lng");
    return { status: 200, body: { ok: true, ...(await routes.nearbyLines(deps.ctx, cityId, lat, lng)) } };
  }
  if (path === "/api/nearby/stations") {
    const cityId = str(url, "cityId", "241");
    const lat = num(url, "lat");
    const lng = num(url, "lng");
    return { status: 200, body: { ok: true, ...(await routes.nearbyStations(deps.ctx, cityId, lat, lng)) } };
  }
  const lineRoute = path.match(/^\/api\/line\/([^/]+)\/route$/);
  if (lineRoute) {
    const cityId = str(url, "cityId", "241");
    return { status: 200, body: { ok: true, ...(await routes.lineRoute(deps.ctx, decodeURIComponent(lineRoute[1]), cityId)) } };
  }
  const lineDetail = path.match(/^\/api\/line\/([^/]+)\/detail$/);
  if (lineDetail) {
    const cityId = str(url, "cityId", "241");
    return {
      status: 200,
      body: {
        ok: true,
        ...(await routes.lineDetail(deps.ctx, cityId, {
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
    return { status: 200, body: { ok: true, ...(await routes.stationDetail(deps.ctx, cityId, decodeURIComponent(station[1]), name)) } };
  }
  return null;
}

function rateLimitBucket(method: string, path: string): RateLimitBucket {
  if (path === "/api/client/register") return "register";
  if (path === "/api/push/test") return "pushTest";
  return method === "GET" || method === "HEAD" ? "read" : "write";
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (first) {
      const ip = first.split(",")[0]?.trim();
      if (ip) return ip;
    }
  }
  return req.socket.remoteAddress ?? "unknown";
}

async function serveStatic(webDist: string, path: string, res: ServerResponse): Promise<boolean> {
  if (!existsSync(webDist)) return false;
  const rel = path === "/" ? "/index.html" : path;
  let file = resolve(webDist, "." + rel);
  if (file !== webDist && !file.startsWith(webDist + sep)) return false;
  if (!existsSync(file) || !extname(file)) file = join(webDist, "index.html");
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

export function createApp(options: AppOptions): BuiltApp {
  const cache = options.cache ?? new TtlCache(800);
  const ctx: routes.RequestContext = { client: options.client, cache };
  const logger = options.logger ?? ((message: string) => console.log(message));
  const logEnabled = options.logEnabled ?? process.env.CHELAILE_LOG !== "0";
  const trustProxy = options.trustProxy ?? false;
  const send = options.sendPush ?? sendPush;
  const rules: RateLimitRules = { ...DEFAULT_RATE_LIMITS, ...(options.rateLimits ?? {}) };
  const limiter = new RateLimiter(rules, options.now);
  const deps: ApiDeps = {
    store: options.store,
    vapid: options.vapid,
    authSecret: options.authSecret,
    ctx,
    send,
    logger
  };

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://" + (req.headers.host ?? "localhost"));
    const path = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    res.setHeader("Access-Control-Allow-Origin", req.headers.origin ?? "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Vary", "Origin");
    if (method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    if (path.startsWith("/api/")) {
      let status = 500;
      try {
        const bucket = rateLimitBucket(method, path);
        const limited = limiter.check(bucket, clientIp(req, trustProxy));
        if (!limited.allowed) {
          status = 429;
          sendJson(
            res,
            429,
            { ok: false, error: "请求过于频繁，请稍后再试" },
            { "Retry-After": String(limited.retryAfterSeconds) }
          );
          return;
        }
        const result = await handleApi(path, url, req, method, deps);
        if (!result) {
          status = method !== "GET" && method !== "HEAD" ? 405 : 404;
          sendJson(res, status, {
            ok: false,
            error: status === 405 ? "不支持的请求方法" : "未知接口: " + path
          });
          return;
        }
        status = result.status;
        sendJson(res, status, result.body);
      } catch (err) {
        status =
          err instanceof BadRequest || err instanceof ReminderValidationError
            ? 400
            : err instanceof UpstreamError
              ? err.statusCode
              : err instanceof ApiError
                ? 502
                : 500;
        const body = {
          ok: false,
          error: status === 500 && !(err instanceof Error) ? "服务器内部错误" : err instanceof Error ? err.message : String(err),
          code: err instanceof ApiError ? err.status : undefined
        };
        sendJson(res, status, body);
      } finally {
        if (logEnabled) {
          const ms = Date.now() - started;
          // 只记录 pathname，禁止把 query（旧版 clientId）或 Authorization 写入日志。
          logger(`${method} ${path} ${status} ${ms}ms`);
        }
      }
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { ok: false, error: "只支持 GET" });
      return;
    }
    if (await serveStatic(options.webDist, path, res)) return;
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404 Not Found\n提示：先执行 npm run build 生成前端静态文件。\n");
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (logEnabled) logger(`请求处理异常: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: "服务器内部错误" });
      else res.end();
    });
  });

  return { server, ctx, handleRequest };
}
