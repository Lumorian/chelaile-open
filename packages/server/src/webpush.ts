/**
 * 零依赖 Web Push 实现（VAPID + RFC 8291 aes128gcm 加密），只用 node:crypto。
 *
 * - VAPID：ES256 JWT（Authorization: vapid t=..., k=...）
 * - 负载加密：P-256 ECDH + HKDF-SHA256 + AES-128-GCM（单记录，plaintext ≤ 3993 字节）
 *
 * iOS 16.4+ 的 Safari 只对「添加到主屏幕」的 PWA 开放 Web Push，但协议与桌面/Android 相同。
 */
import { createCipheriv, createECDH, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign } from "node:crypto";

export interface VapidKeys {
  /** base64url 编码的未压缩 P-256 公钥（65 字节） */
  publicKey: string;
  /** base64url 编码的 P-256 私钥（32 字节） */
  privateKey: string;
  /** VAPID sub 声明，如 mailto:admin@example.com 或站点 URL */
  subject: string;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  version?: number;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface PushMessage {
  title: string;
  body: string;
  /** 点击通知后打开的站内路径，如 /#/line/xxx */
  url?: string;
  tag?: string;
}

export interface PushSendResult {
  ok: boolean;
  status: number;
  /** 订阅已失效（404/410），调用方应清理 */
  gone?: boolean;
  error?: string;
}

const B64URL = "base64url";

/**
 * 允许的 Web Push 推送服务主机白名单。
 * 浏览器只会把订阅端点分配到这些厂商域名；服务端主动向任意 URL 发起 POST
 * 会构成 SSRF，所以这里只接受已知推送服务。
 */
const ALLOWED_PUSH_HOSTS = new Set([
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "push.services.mozilla.com",
  "web.push.apple.com",
  "notify.windows.com"
]);

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
  if (ALLOWED_PUSH_HOSTS.has(host)) return true;
  const windowsSuffix = ".notify.windows.com";
  return host.endsWith(windowsSuffix) && host.length > windowsSuffix.length;
}

export function toBase64Url(input: Uint8Array | Buffer | string): string {
  return Buffer.from(input).toString(B64URL);
}

export function fromBase64Url(input: string): Buffer {
  if (typeof input !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(input)) {
    throw new Error("无效的 base64url 编码");
  }
  const raw = input.replace(/=+$/, "");
  if (raw.length % 4 === 1) throw new Error("无效的 base64url 编码");
  const decoded = Buffer.from(raw, B64URL);
  if (decoded.toString(B64URL).replace(/=+$/, "") !== raw) throw new Error("无效的 base64url 编码");
  return decoded;
}

export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  // OpenSSL 可能省略前导零，P-256 JWK 的 d 必须使用固定 32 字节表示。
  const raw = ecdh.getPrivateKey();
  const privateKey = Buffer.alloc(32);
  raw.copy(privateKey, privateKey.length - raw.length);
  return {
    publicKey: ecdh.getPublicKey().toString(B64URL),
    privateKey: privateKey.toString(B64URL)
  };
}

/** 使用 WebCrypto/JWK 校验未压缩 P-256 点是否有效（避免已弃用的 ECDH.setPublicKey）。 */
export function validateP256PublicKey(raw: Buffer): ReturnType<typeof createPublicKey> {
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error("P-256 公钥必须为 65 字节未压缩点");
  return createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: raw.subarray(1, 33).toString("base64url"),
      y: raw.subarray(33, 65).toString("base64url")
    },
    format: "jwk"
  });
}

function privateKeyObject(vapid: Pick<VapidKeys, "publicKey" | "privateKey">) {
  const pub = fromBase64Url(vapid.publicKey);
  try {
    validateP256PublicKey(pub);
  } catch {
    throw new Error("VAPID 公钥必须是 65 字节未压缩 P-256 点");
  }
  const privRaw = fromBase64Url(vapid.privateKey);
  if (privRaw.length !== 32) throw new Error("VAPID 私钥必须是 32 字节");
  let key: ReturnType<typeof createPrivateKey>;
  try {
    key = createPrivateKey({
      key: {
        kty: "EC",
        crv: "P-256",
        d: privRaw.toString("base64url"),
        x: pub.subarray(1, 33).toString("base64url"),
        y: pub.subarray(33, 65).toString("base64url")
      },
      format: "jwk"
    });
  } catch {
    throw new Error("VAPID 公钥或私钥无效");
  }
  try {
    const derived = createPublicKey(key).export({ format: "jwk" }) as { x?: string; y?: string };
    if (derived.x !== pub.subarray(1, 33).toString("base64url") || derived.y !== pub.subarray(33, 65).toString("base64url")) {
      throw new Error("VAPID 公钥与私钥不匹配");
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("不匹配")) throw err;
    throw new Error("VAPID 公钥或私钥无效");
  }
  return key;
}

/** 校验 VAPID 密钥对格式、P-256 点有效性与公私钥匹配。 */
export function validateVapidKeys(vapid: Pick<VapidKeys, "publicKey" | "privateKey">): void {
  privateKeyObject(vapid);
}

/** 生成 VAPID Authorization 头与 TTL。 */
export function buildVapidHeaders(
  vapid: Pick<VapidKeys, "publicKey" | "privateKey" | "subject">,
  endpoint: string,
  nowMs: number = Date.now(),
  ttlSeconds = 600
): Record<string, string> {
  const aud = new URL(endpoint).origin;
  const header = toBase64Url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = toBase64Url(
    JSON.stringify({
      aud,
      exp: Math.floor(nowMs / 1000) + 12 * 3600,
      sub: vapid.subject || "https://github.com/Lumorian/chelaile-open"
    })
  );
  const unsigned = header + "." + claims;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: privateKeyObject(vapid),
    dsaEncoding: "ieee-p1363"
  });
  const jwt = unsigned + "." + signature.toString(B64URL);
  return {
    Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
    TTL: String(ttlSeconds)
  };
}

/**
 * 按 RFC 8291 / RFC 8188 加密推送负载，返回请求体（含 86 字节头部）。
 * 明文限制在 3993 字节以内（单条记录），通知文本远不会触及。
 */
export function encryptPushPayload(
  payload: string | Uint8Array,
  p256dh: string,
  authSecret: string,
  options: { salt?: Buffer } = {}
): { body: Buffer; salt: Buffer; serverPublicKey: Buffer } {
  const uaPublic = fromBase64Url(p256dh);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error("push p256dh 必须是 65 字节未压缩 P-256 点");
  try {
    validateP256PublicKey(uaPublic);
  } catch {
    throw new Error("push p256dh 不是合法的 P-256 点");
  }
  const auth = fromBase64Url(authSecret);
  if (auth.length !== 16) throw new Error("push auth secret 必须是 16 字节");

  // 服务端临时密钥对（as_public / as_private）
  const sender = createECDH("prime256v1");
  sender.generateKeys();
  const asPublic = sender.getPublicKey();
  const sharedSecret = sender.computeSecret(uaPublic);
  const salt = options.salt ?? randomBytes(16);

  // IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info\0" || ua_public || as_public, 32)
  const info = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSha256(sharedSecret, auth, info, 32));

  // CEK / NONCE（RFC 8188）
  const cek = Buffer.from(hkdfSha256(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(hkdfSha256(ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));

  const payloadBytes = Buffer.from(payload);
  // Push API 请求体上限 4096 字节；去掉 86 字节头部与 16 字节 GCM tag 后
  // 明文（payload + 1 字节分隔符）最多 3994 字节，即 payload 最多 3993 字节。
  if (payloadBytes.length > 3993) throw new Error("推送负载过大（最多 3993 字节）");
  const plaintext = Buffer.concat([payloadBytes, Buffer.from([0x02])]);

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const rs = 4096;
  const header = Buffer.alloc(21 + 65);
  salt.copy(header, 0, 0, 16);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(65, 20);
  asPublic.copy(header, 21, 0, 65);

  return { body: Buffer.concat([header, ciphertext]), salt, serverPublicKey: Buffer.from(asPublic) };
}

function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, keylen: number): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", ikm, salt, info, keylen));
}

/** 发送一条加密推送。返回推送服务的 HTTP 状态。 */
export async function sendPush(
  subscription: PushSubscriptionRecord,
  message: PushMessage,
  vapid: Pick<VapidKeys, "publicKey" | "privateKey" | "subject">,
  options: { nowMs?: number; ttlSeconds?: number; fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<PushSendResult> {
  let endpoint: URL;
  try {
    endpoint = new URL(subscription.endpoint);
    if (endpoint.protocol !== "https:") return { ok: false, status: 0, error: "推送端点必须是 https" };
  } catch {
    return { ok: false, status: 0, error: "推送端点格式不正确" };
  }
  if (!isAllowedPushEndpoint(subscription.endpoint)) {
    return { ok: false, status: 0, error: "推送端点不在允许的推送服务白名单中" };
  }
  let body: Buffer;
  let headers: Record<string, string>;
  try {
    body = encryptPushPayload(JSON.stringify(message), subscription.keys.p256dh, subscription.keys.auth).body;
    const vapidHeaders = buildVapidHeaders(vapid, subscription.endpoint, options.nowMs);
    headers = {
      ...vapidHeaders,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      Urgency: "high",
      ...(options.ttlSeconds ? { TTL: String(options.ttlSeconds) } : {})
    };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 10_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(subscription.endpoint, {
      method: "POST",
      headers,
      body: new Uint8Array(body),
      // 不跟随重定向，避免被推送服务（或中间人）307 到内网/任意地址。
      redirect: "manual",
      signal: controller.signal
    });
    const status = res.status;
    if (status === 200 || status === 201 || status === 202) return { ok: true, status };
    if (status >= 300 && status < 400) {
      return { ok: false, status, error: `推送服务返回重定向（${status}）` };
    }
    const text = await res.text().catch(() => "");
    return {
      ok: false,
      status,
      gone: status === 404 || status === 410,
      error: `推送服务返回 ${status}${text ? "：" + text.slice(0, 200) : ""}`
    };
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    return { ok: false, status: 0, error: aborted ? `推送请求超时（${timeoutMs}ms）` : err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
