import type { BotInspectResult, BotSubmitResult, OpenMausBotAdapterOptions } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

type JsonObject = Record<string, unknown>;
type RequestResult =
  | { kind: "response"; status: number; data: JsonObject }
  | { kind: "limited"; retryAfterSeconds?: number }
  | { kind: "http"; status: number }
  | { kind: "unknown"; reason: "timeout" | "connection" | "invalid_response" };

/** A deliberately small client for OpenMausBot's restricted Bot API.
 *
 * It never retries POST. A timeout or connection loss can happen after the
 * bot accepted a turn, so callers must persist SUBMITTING before calling and
 * treat `unknown` as requiring reconciliation rather than resubmission.
 */
export class OpenMausBotAdapter {
  private readonly endpoint: URL;
  private readonly keyProvider: OpenMausBotAdapterOptions["keyProvider"];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenMausBotAdapterOptions) {
    this.endpoint = endpointFor(options.baseUrl, options.botId);
    this.keyProvider = options.keyProvider;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 300_000) {
      throw new Error("OpenMausBot timeoutMs must be between 1 and 300000");
    }
  }

  async submit(input: { message: string; thread?: string }): Promise<BotSubmitResult> {
    if (typeof input.message !== "string" || input.message.length === 0) {
      return { status: "failed", code: "bad_request" };
    }
    if (input.message.length > MAX_MESSAGE_CHARS) return { status: "failed", code: "too_large" };
    if (input.thread !== undefined && !validThreadId(input.thread)) return { status: "failed", code: "bad_request" };

    const body: { message: string; thread?: string; wait: number } = { message: input.message, wait: 0 };
    if (input.thread !== undefined) body.thread = input.thread;
    const response = await this.request("POST", this.endpoint, body);
    if (response.kind === "unknown") return { status: "unknown", reason: response.reason };
    if (response.kind === "limited") return { status: "rate_limited", ...response.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: response.retryAfterSeconds } };
    if (response.kind === "http") return mapHttpFailure(response.status) as BotSubmitResult;

    const data = response.data;
    const thread = asNonEmptyString(data.thread);
    if (!thread || !validThreadId(thread)) return { status: "unknown", reason: "invalid_response" };
    if (response.status === 200) {
      const reply = asString(data.reply);
      return reply === undefined ? { status: "unknown", reason: "invalid_response", thread } : { status: "completed", thread, reply };
    }
    if (response.status === 202) {
      if (data.status === "working") return { status: "working", thread };
      if (data.status === "needs_approval") return { status: "needs_approval", thread };
      return { status: "unknown", reason: "invalid_response", thread };
    }
    return { status: "unknown", reason: "invalid_response", thread };
  }

  async inspect(threadId: string): Promise<BotInspectResult> {
    if (!validThreadId(threadId)) return { status: "failed", code: "bad_request" };
    const url = new URL(this.endpoint);
    url.searchParams.set("thread", threadId);
    const response = await this.request("GET", url);
    if (response.kind === "unknown") return { status: "unknown", reason: response.reason };
    if (response.kind === "limited") return { status: "rate_limited", ...response.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: response.retryAfterSeconds } };
    if (response.kind === "http") {
      if (response.status === 404) return { status: "not_found" };
      return mapHttpFailure(response.status) as BotInspectResult;
    }

    const data = response.data;
    const returnedThread = asNonEmptyString(data.thread);
    if (returnedThread !== threadId) return { status: "unknown", reason: "invalid_response" };
    if (response.status === 200) {
      const reply = asString(data.reply);
      return reply === undefined ? { status: "unknown", reason: "invalid_response" } : { status: "completed", thread: threadId, reply };
    }
    if (response.status === 202) {
      if (data.status === "working") return { status: "working", thread: threadId };
      if (data.status === "needs_approval") return { status: "needs_approval", thread: threadId };
    }
    return { status: "unknown", reason: "invalid_response" };
  }

  private async request(method: "GET" | "POST", url: URL, body?: JsonObject): Promise<RequestResult> {
    let key: string;
    try {
      key = await this.keyProvider();
    } catch {
      return { kind: "http", status: 401 };
    }
    if (typeof key !== "string" || key.length === 0 || /[\r\n]/.test(key)) return { kind: "http", status: 401 };

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${key}`,
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
        // The key must never follow a redirect to another host.
        redirect: "error",
        cache: "no-store",
      });
    } catch (error) {
      return { kind: "unknown", reason: isTimeout(error) ? "timeout" : "connection" };
    }

    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"));
      return { kind: "limited", ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) };
    }
    if (response.status < 200 || response.status >= 300) return { kind: "http", status: response.status };

    const data = await readJsonObject(response);
    return data === undefined
      ? { kind: "unknown", reason: "invalid_response" }
      : { kind: "response", status: response.status, data };
  }
}

function endpointFor(baseUrl: string, botId: string): URL {
  if (!botId || botId.length > 200 || /[\r\n]/.test(botId)) throw new Error("OpenMausBot botId is invalid");
  let origin: URL;
  try {
    origin = new URL(baseUrl);
  } catch {
    throw new Error("OpenMausBot baseUrl must be an absolute HTTP(S) origin");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname.toLowerCase());
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && loopback)) {
    throw new Error("OpenMausBot requires HTTPS except for a loopback fixture");
  }
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/") {
    throw new Error("OpenMausBot baseUrl must contain only an origin; do not include credentials or a path");
  }
  origin.pathname = `/hooks/api/bots/${encodeURIComponent(botId)}/messages`;
  return origin;
}

function validThreadId(value: string): boolean {
  return value.length <= 128 && /^[\w-]+$/.test(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : undefined;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

function mapHttpFailure(status: number): BotSubmitResult | BotInspectResult {
  if (status === 400) return { status: "failed", code: "bad_request" };
  if (status === 401) return { status: "failed", code: "unauthorized" };
  if (status === 403) return { status: "failed", code: "forbidden" };
  if (status === 404) return { status: "failed", code: "not_found" };
  if (status === 409) return { status: "busy" };
  if (status === 413) return { status: "failed", code: "too_large" };
  if (status === 415) return { status: "failed", code: "unsupported_media" };
  if (status === 502) return { status: "failed", code: "bot_failed" };
  // For all other server errors, the caller cannot prove whether the turn was
  // accepted. The submit path turns this into unknown; it must not retry.
  if (status >= 500) return { status: "unknown", reason: "invalid_response" };
  return { status: "failed", code: "http_error" };
}

async function readJsonObject(response: Response): Promise<JsonObject | undefined> {
  const length = response.headers.get("content-length");
  if (length && Number(length) > MAX_RESPONSE_BYTES) return undefined;
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  try {
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonObject : undefined;
  } catch {
    return undefined;
  }
}
