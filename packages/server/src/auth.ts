/**
 * 轻量客户端凭证：无需账号系统，服务端为浏览器签发随机 clientId + HMAC 签名 token。
 *
 * - token 放在 Authorization: Bearer 请求头，避免出现在访问日志 / URL 里
 * - token 由服务端密钥签名，重启后仍然有效；知道 clientId 也无法伪造他人 token
 * - 不落地每用户数据库，仅签名校验
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { publishFileExclusive } from "./atomic.ts";

export interface ClientCredentials {
  clientId: string;
  token: string;
}

const B64URL = "base64url";

export function newClientId(): string {
  return "c-" + randomBytes(16).toString("hex");
}

export const DEFAULT_TOKEN_TTL_SECONDS = 30 * 24 * 3600;

export interface TokenOptions {
  nowMs?: number;
  ttlSeconds?: number;
}

export function signClientToken(
  clientId: string,
  secret: string,
  options: TokenOptions = {}
): string {
  const now = options.nowMs ?? Date.now();
  const ttl = options.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
  const payload = Buffer.from(
    JSON.stringify({
      sub: clientId,
      iat: Math.floor(now / 1000),
      exp: Math.floor(now / 1000) + Math.max(1, Math.floor(ttl))
    }),
    "utf8"
  ).toString(B64URL);
  const signature = createHmac("sha256", secret).update(payload).digest(B64URL);
  return `${payload}.${signature}`;
}

export interface VerifyTokenOptions {
  /** 仅用于刷新 token：允许短时间窗口内已过期的合法 token。 */
  allowExpired?: boolean;
  /** allowExpired 时允许的最大过期时间，默认 180 天。 */
  maxExpiredSeconds?: number;
}

export function verifyClientToken(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
  options: VerifyTokenOptions = {}
): string | null {
  if (!token || token.length > 512) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = createHmac("sha256", secret).update(payload).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, B64URL);
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, B64URL).toString("utf8")) as {
      sub?: unknown;
      iat?: unknown;
      exp?: unknown;
    };
    if (typeof parsed.sub !== "string" || !parsed.sub || parsed.sub.length > 100) return null;
    if (typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp)) return null;
    const nowSeconds = Math.floor(nowMs / 1000);
    if (parsed.exp <= nowSeconds) {
      if (!options.allowExpired) return null;
      const maxExpired = Math.max(0, options.maxExpiredSeconds ?? 180 * 24 * 3600);
      if (parsed.exp <= nowSeconds - maxExpired) return null;
    }
    if (parsed.iat !== undefined && (typeof parsed.iat !== "number" || parsed.iat > nowSeconds + 300)) {
      return null;
    }
    return parsed.sub;
  } catch {
    return null;
  }
}

export function createClientCredentials(secret: string, options: TokenOptions = {}): ClientCredentials {
  const clientId = newClientId();
  return { clientId, token: signClientToken(clientId, secret, options) };
}

/** 读取或生成服务端签名密钥（环境变量优先，其次持久化文件）。 */
export async function loadOrCreateAuthSecret(
  filePath: string,
  env: Record<string, string | undefined> = process.env
): Promise<string> {
  const envSecret = env.CHELAILE_AUTH_SECRET?.trim();
  if (envSecret) {
    if (envSecret.length < 16) throw new Error("CHELAILE_AUTH_SECRET 至少需要 16 个字符");
    return envSecret;
  }
  try {
    const fromFile = (await readFile(filePath, "utf8")).trim();
    if (fromFile.length >= 16) {
      await chmod(filePath, 0o600).catch(() => undefined);
      return fromFile;
    }
    throw new Error("auth-secret 文件内容过短或损坏");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const generated = randomBytes(32).toString("hex");
  await mkdir(dirname(filePath), { recursive: true });
  const published = await publishFileExclusive(filePath, generated + "\n", 0o600);
  if (published) return generated;
  const fromFile = (await readFile(filePath, "utf8")).trim();
  if (fromFile.length < 16) throw new Error("auth-secret 文件内容过短或损坏");
  await chmod(filePath, 0o600).catch(() => undefined);
  return fromFile;
}
