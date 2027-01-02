import { DEFAULT_UA } from "./config.ts";

export interface RequestOptions {
  baseUrl: string;
  timeoutMs?: number;
  retries?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

function httpSummary(status: number, url: string): string {
  try {
    return "HTTP " + status + " " + new URL(url, "https://upstream.invalid").pathname;
  } catch {
    return "HTTP " + status;
  }
}

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  /** URL 中可能带定位和用户标识，异常日志只能使用路径与状态码。 */
  get summary(): string {
    return httpSummary(this.status, this.url);
  }

  constructor(status: number, url: string, message?: string) {
    super(message ?? httpSummary(status, url));
    this.name = "HttpError";
    this.status = status;
    this.url = url;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 带超时、重试、统一 UA 的 GET。返回响应文本。 */
export async function getText(url: string, opts: RequestOptions): Promise<string> {
  const retries = opts.retries ?? 2;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 12000);
    const onAbort = () => controller.abort();
    opts.signal?.addEventListener("abort", onAbort);
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: {
          "User-Agent": DEFAULT_UA,
          "Accept": "application/json, text/plain, */*",
          "Referer": opts.baseUrl + "/",
          ...(opts.headers ?? {})
        },
        signal: controller.signal
      });
      if (!res.ok) throw new HttpError(res.status, url);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(400 * (attempt + 1));
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }
  throw lastErr;
}
