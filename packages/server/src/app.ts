import { createServer, type IncomingMessage, type Server } from "node:http";
import { isIP } from "node:net";
import type { ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { ApiError, type ChelaileClient } from "../../protocol/src/index.ts";
import { HttpError } from "../../protocol/src/http.ts";
import { TtlCache } from "./cache.ts";
import * as routes from "./routes.ts";
import {
  ReminderConflictError,
  ReminderStore,
  ReminderValidationError,
  validateReminderInput,
  validateSubscription,
  type ReminderRecord
} from "./reminders.ts";
import { sendPush, type VapidKeys } from "./webpush.ts";
import { createClientCredentials, signClientToken, verifyClientToken } from "./auth.ts";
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
  /** true 等价于 1 跳可信代理；数字 N 表示右侧 N 层代理追加的头可信。 */
  trustProxy?: boolean | number;
  allowedOrigins?: string[];
  tokenTtlSeconds?: number;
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
  const { subscription: _subscription, clientId: _clientId, nextStationName, id, lineId, lineName, cityId, direction, stationName, stationOrder, advance, kind, createdAt, expiresAt, status, lastCheckedAt, lastAttemptAt, lastError, firedAt, ruleVersion } = r;
  // 仅暴露面向用户的固定错误文案，避免把上游错误/内部细节带回前端。
  const PUBLIC_ERRORS = new Set([
    "线路实时数据检查失败",
    "推送服务请求失败，稍后重试",
    "提醒投递失败，已超过重试时限",
    "提醒投递失败，推送服务拒绝请求",
    "订阅已失效",
    "提醒已过期"
  ]);
  const safeError = lastError && PUBLIC_ERRORS.has(lastError) ? lastError : lastError ? "提醒状态异常" : undefined;
  return { id, upgradeId: r.upgradeId, ruleVersion, lineId, lineName, cityId, direction, stationName, nextStationName, stationOrder, advance, kind, createdAt, expiresAt, status, lastCheckedAt, lastAttemptAt, lastError: safeError, firedAt };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new BadRequest("请求路径编码无效");
  }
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
  now: () => number;
  tokenTtlSeconds?: number;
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
          time: new Date().toISOString(),
          pushConfigured: Boolean(deps.vapid.publicKey)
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
    return {
      status: 201,
      body: {
        ok: true,
        data: createClientCredentials(deps.authSecret, {
          nowMs: deps.now(),
          ttlSeconds: deps.tokenTtlSeconds
        })
      }
    };
  }

  if (path === "/api/client/refresh") {
    if (method !== "POST") return methodNotAllowed();
    const token = bearerToken(req);
    const clientId = token
      ? verifyClientToken(token, deps.authSecret, deps.now(), { allowExpired: true })
      : null;
    if (!clientId) return unauthorized();
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          clientId,
          token: signClientToken(clientId, deps.authSecret, {
            nowMs: deps.now(),
            ttlSeconds: deps.tokenTtlSeconds
          })
        }
      }
    };
  }

  if (path === "/api/push/test") {
    if (method !== "POST") return methodNotAllowed();
    const token = bearerToken(req);
    const clientId = token ? verifyClientToken(token, deps.authSecret, deps.now()) : null;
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
    const clientId = token ? verifyClientToken(token, deps.authSecret, deps.now()) : null;
    if (!clientId) return unauthorized();
    const raw = await readJsonBody(req);
    if (!raw || typeof raw !== "object") throw new BadRequest("请求体必须是对象");
    const body = raw as Record<string, unknown>;
    const subscription = validateSubscription(body.subscription);
    const oldEndpoint = typeof body.oldEndpoint === "string" && body.oldEndpoint ? body.oldEndpoint.slice(0, 2048) : undefined;
    const updated = await deps.store.commit((draft) =>
      draft.updateSubscription(clientId, subscription, oldEndpoint, deps.now())
    );
    return { status: 200, body: { ok: true, data: { updated } } };
  }

  if (path === "/api/reminder-upgrades") {
    if (method !== "POST") return methodNotAllowed();
    const token = bearerToken(req);
    const clientId = token ? verifyClientToken(token, deps.authSecret, deps.now()) : null;
    if (!clientId) return unauthorized();
    const upgradeId = deps.store.prepareUpgrade(clientId, deps.now());
    return { status: 201, body: { ok: true, data: { clientId, upgradeId } } };
  }

  const upgradePath = path.match(/^\/api\/reminder-upgrades\/([0-9a-f]{32})$/);
  if (upgradePath) {
    if (method !== "DELETE") return methodNotAllowed();
    const token = bearerToken(req);
    const clientId = token ? verifyClientToken(token, deps.authSecret, deps.now()) : null;
    if (!clientId) return unauthorized();
    const result = await deps.store.cancelUpgrade(upgradePath[1], clientId);
    return {
      status: 200,
      body: {
        ok: true,
        data: { clientId, removedId: result.removedId, ruleVersion: result.ruleVersion }
      }
    };
  }

  const claimPath = path.match(/^\/api\/reminder-upgrades\/([0-9a-f]{32})\/claim$/);
  if (claimPath) {
    if (method !== "POST") return methodNotAllowed();
    const token = bearerToken(req);
    const clientId = token ? verifyClientToken(token, deps.authSecret, deps.now()) : null;
    if (!clientId) return unauthorized();
    const server = await deps.store.claimUpgrade(claimPath[1], clientId);
    return { status: 200, body: { ok: true, data: { server } } };
  }

  if (path === "/api/reminders") {
    if (isGet) {
      const token = bearerToken(req);
      const clientId = token ? verifyClientToken(token, deps.authSecret, deps.now()) : null;
      if (!clientId) return unauthorized();
      const reminders = deps.store.listForClient(clientId).map(publicReminder);
      return {
        status: 200,
        body: { ok: true, data: { reminders, ruleVersions: deps.store.ruleVersionsForClient(clientId) } }
      };
    }
    if (method === "POST") {
      const token = bearerToken(req);
      const clientId = token ? verifyClientToken(token, deps.authSecret, deps.now()) : null;
      if (!clientId) return unauthorized();
      const raw = await readJsonBody(req);
      const input = validateReminderInput(raw, { clientId });
      const record = await deps.store.commit((draft) => draft.add(input, deps.now()));
      return { status: 201, body: { ok: true, data: { reminder: publicReminder(record) } } };
    }
    return methodNotAllowed();
  }

  const reminderPath = path.match(/^\/api\/reminders\/([^/]+)$/);
  if (reminderPath) {
    if (method !== "DELETE") return methodNotAllowed();
    const token = bearerToken(req);
    const clientId = token ? verifyClientToken(token, deps.authSecret, deps.now()) : null;
    if (!clientId) return unauthorized();
    const id = safeDecode(reminderPath[1]);
    let target: ReminderRecord | undefined;
    const removed = await deps.store.commit((draft) => {
      target = draft.reminders.find((r) => r.id === id && r.clientId === clientId);
      return target ? draft.remove(id, clientId) : false;
    });
    if (!removed) {
      return { status: 404, body: { ok: false, error: "提醒不存在" } };
    }
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          removed: true,
          ruleVersion: target ? deps.store.ruleVersionFor(clientId, target) : undefined
        }
      }
    };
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
    return { status: 200, body: { ok: true, ...(await routes.lineRoute(deps.ctx, safeDecode(lineRoute[1]), cityId)) } };
  }
  const lineDetail = path.match(/^\/api\/line\/([^/]+)\/detail$/);
  if (lineDetail) {
    const cityId = str(url, "cityId", "241");
    const minStartedAt = url.searchParams.has("maxAgeMs")
      ? deps.now() - Math.max(0, Math.min(routes.TTL.detail, num(url, "maxAgeMs")))
      : undefined;
    const hasLat = url.searchParams.has("lat");
    const hasLng = url.searchParams.has("lng");
    let geo: { lat: number; lng: number } | undefined;
    if (hasLat || hasLng) {
      const lat = num(url, "lat");
      const lng = num(url, "lng");
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw new BadRequest("经纬度超出有效范围");
      geo = { lat, lng };
    }
    return {
      status: 200,
      body: {
        ok: true,
        ...(await routes.lineDetail(deps.ctx, cityId, {
          lineId: safeDecode(lineDetail[1]),
          lineName: str(url, "lineName", ""),
          direction: str(url, "direction", "0"),
          stationName: str(url, "stationName", ""),
          nextStationName: str(url, "nextStationName", ""),
          lineNo: str(url, "lineNo", ""),
          targetOrder: str(url, "targetOrder", "0"),
          geo
        }, minStartedAt))
      }
    };
  }
  const station = path.match(/^\/api\/station\/([^/]+)$/);
  if (station) {
    const cityId = str(url, "cityId", "241");
    const name = str(url, "name", "");
    return { status: 200, body: { ok: true, ...(await routes.stationDetail(deps.ctx, cityId, safeDecode(station[1]), name)) } };
  }
  return null;
}

function isKnownApiPath(path: string): boolean {
  if (
    path === "/api/health" ||
    path === "/api/push/vapid-public-key" ||
    path === "/api/client/register" ||
    path === "/api/client/refresh" ||
    path === "/api/push/test" ||
    path === "/api/push/refresh-subscription" ||
    path === "/api/reminders" ||
    path === "/api/reminder-upgrades" ||
    path === "/api/cities" ||
    path === "/api/locate" ||
    path === "/api/lines" ||
    path === "/api/nearby/lines" ||
    path === "/api/nearby/stations"
  ) {
    return true;
  }
  return (
    /^\/api\/reminders\/[^/]+$/.test(path) ||
    /^\/api\/reminder-upgrades\/[0-9a-f]{32}$/.test(path) ||
    /^\/api\/reminder-upgrades\/[0-9a-f]{32}\/claim$/.test(path) ||
    /^\/api\/line\/[^/]+\/(route|detail)$/.test(path) ||
    /^\/api\/station\/[^/]+$/.test(path)
  );
}

function rateLimitBucket(method: string, path: string): RateLimitBucket {
  if (path === "/api/client/register") return "register";
  if (path === "/api/client/refresh") return "refresh";
  if (path === "/api/push/test") return "pushTest";
  if (path === "/api/push/refresh-subscription") return "refresh";
  return method === "GET" || method === "HEAD" ? "read" : "write";
}

function normalizeIp(raw: string): string | null {
  let ip = raw.trim();
  if (!ip) return null;
  if (ip.startsWith("[")) {
    const end = ip.indexOf("]");
    if (end > 0) ip = ip.slice(1, end);
  } else {
    const colons = ip.split(":").length - 1;
    if (colons === 1) ip = ip.split(":")[0] ?? ip;
  }
  return isIP(ip) ? ip : null;
}

function requestProtocol(req: IncomingMessage, trustProxy: boolean | number): string {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-proto"];
    const raw = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
    if (raw) {
      const parts = raw.split(",");
      const rightmost = (parts[parts.length - 1] ?? "").trim().toLowerCase();
      if (rightmost === "http" || rightmost === "https") return rightmost + ":";
    }
  }
  const encrypted = (req.socket as { encrypted?: boolean }).encrypted;
  return encrypted ? "https:" : "http:";
}

function clientIp(req: IncomingMessage, trustProxy: boolean | number): string {
  const hops =
    trustProxy === true
      ? 1
      : typeof trustProxy === "number" && Number.isFinite(trustProxy) && trustProxy > 0
        ? Math.floor(trustProxy)
        : 0;
  if (hops > 0) {
    const forwarded = req.headers["x-forwarded-for"];
    // 右侧 hops 项由可信代理追加；从右往左数第 hops 项是真实客户端，
    // 左侧其余项可被客户端伪造。
    const raw = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
    if (raw) {
      const parts = raw.split(",");
      const index = parts.length - hops;
      if (index >= 0) {
        const client = normalizeIp(parts[index] ?? "");
        if (client) return client;
      }
    }
  }
  return req.socket.remoteAddress ?? "unknown";
}

async function serveStatic(webDist: string, path: string, res: ServerResponse): Promise<boolean> {
  const webRoot = resolve(webDist);
  if (!existsSync(webRoot)) return false;
  const rel = path === "/" ? "/index.html" : path;
  let file = resolve(webRoot, "." + rel);
  if (file !== webRoot && !file.startsWith(webRoot + sep)) return false;
  if (!existsSync(file)) {
    // 只有前端路由（无扩展名路径）才回退到 index.html；缺失的 js/css/图片等资源返回 404。
    if (extname(path) || path === "/api" || path.startsWith("/api/")) return false;
    file = join(webRoot, "index.html");
    if (!existsSync(file)) return false;
  }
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
  const now = options.now ?? Date.now;
  const limiter = new RateLimiter(rules, now);
  const allowedOrigins = new Set<string>([
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    ...(options.allowedOrigins ?? [])
  ]);
  const deps: ApiDeps = {
    store: options.store,
    vapid: options.vapid,
    authSecret: options.authSecret,
    ctx,
    send,
    logger,
    now,
    tokenTtlSeconds: options.tokenTtlSeconds
  };

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = now();
    const method = (req.method ?? "GET").toUpperCase();
    const host = req.headers.host ?? "localhost";
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://" + host);
    } catch {
      sendJson(res, 400, { ok: false, error: "请求地址无效" });
      return;
    }
    const path = url.pathname;
    // 允许的 Origin 是动态值，所有响应都必须声明按 Origin 变化，避免缓存串用。
    res.setHeader("Vary", "Origin");

    const originHeader = req.headers.origin;
    const originAllowed = (() => {
      if (!originHeader) return false;
      try {
        const parsed = new URL(originHeader);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        if (allowedOrigins.has(parsed.origin)) return true;
        return parsed.protocol === requestProtocol(req, trustProxy) && parsed.host === host;
      } catch {
        return false;
      }
    })();
    if (originAllowed && originHeader) {
      res.setHeader("Access-Control-Allow-Origin", originHeader);
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }
    if (method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    if (path === "/api" || path.startsWith("/api/")) {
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
          status = isKnownApiPath(path) ? 405 : 404;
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
          err instanceof BadRequest || err instanceof ReminderValidationError || err instanceof URIError
            ? 400
            : err instanceof ReminderConflictError
              ? 409
              : err instanceof UpstreamError
                ? err.statusCode
                : err instanceof ApiError || err instanceof HttpError
                  ? 502
                  : 500;
        const body = {
          ok: false,
          error:
            status === 400
              ? err instanceof Error
                ? err.message
                : "请求参数无效"
              : status === 502
                ? "上游服务请求失败"
                : status === 500
                  ? "服务器内部错误"
                  : err instanceof Error
                    ? err.message
                    : "请求失败",
          code: err instanceof ApiError ? err.status : undefined
        };
        if (logEnabled && status >= 500 && !(err instanceof ApiError)) {
          const detail = err instanceof HttpError ? err.summary : err instanceof Error ? err.message : String(err);
          logger(`API 异常 ${path}: ${detail.replace(/[\r\n]+/g, " ").slice(0, 300)}`);
        }
        sendJson(res, status, body);
      } finally {
        if (logEnabled) {
          const ms = now() - started;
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
