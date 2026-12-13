import { request as httpRequest, type IncomingMessage } from "node:http";
import { isAbsolute } from "node:path";
import type { BotInspectResult, BotSubmitResult, OpenMausBotAdapterOptions } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

type JsonObject = Record<string, unknown>;
type BotEndpoint =
  | { kind: "http"; url: URL }
  | { kind: "unix"; socketPath: string; path: string };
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
  private readonly endpoint: BotEndpoint;
  private readonly keyProvider: OpenMausBotAdapterOptions["keyProvider"];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenMausBotAdapterOptions) {
    this.endpoint = endpointFor(options.baseUrl, options.socketPath, options.botId);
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
    const endpoint: BotEndpoint = this.endpoint.kind === "http"
      ? (() => {
        const url = new URL(this.endpoint.url);
        url.searchParams.set("thread", threadId);
        return { kind: "http", url };
      })()
      : { ...this.endpoint, path: `${this.endpoint.path}?thread=${encodeURIComponent(threadId)}` };
    const response = await this.request("GET", endpoint);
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

  private async request(method: "GET" | "POST", endpoint: BotEndpoint, body?: JsonObject): Promise<RequestResult> {
    let key: string;
    try {
      key = await this.keyProvider();
    } catch {
      return { kind: "http", status: 401 };
    }
    if (typeof key !== "string" || key.length === 0 || /[\r\n]/.test(key)) return { kind: "http", status: 401 };

    if (endpoint.kind === "unix") {
      return requestUnixSocket(endpoint, method, body, key, this.timeoutMs);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint.url, {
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

function endpointFor(baseUrl: string | undefined, socketPath: string | undefined, botId: string): BotEndpoint {
  if (!botId || botId.length > 200 || /[\r\n]/.test(botId)) throw new Error("OpenMausBot botId is invalid");
  const apiPath = `/hooks/api/bots/${encodeURIComponent(botId)}/messages`;
  if (Boolean(baseUrl) === Boolean(socketPath)) {
    throw new Error("Configure exactly one OpenMausBot baseUrl or socketPath");
  }
  if (socketPath) {
    if (!isAbsolute(socketPath) || /[\u0000\r\n]/.test(socketPath) || Buffer.byteLength(socketPath) > 103) {
      throw new Error("OpenMausBot socketPath must be an absolute local socket path of at most 103 bytes");
    }
    return { kind: "unix", socketPath, path: apiPath };
  }
  let origin: URL;
  try {
    origin = new URL(baseUrl!);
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
  origin.pathname = apiPath;
  return { kind: "http", url: origin };
}

function requestUnixSocket(
  endpoint: Extract<BotEndpoint, { kind: "unix" }>,
  method: "GET" | "POST",
  body: JsonObject | undefined,
  key: string,
  timeoutMs: number,
): Promise<RequestResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RequestResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let request;
    try {
      request = httpRequest({
        socketPath: endpoint.socketPath,
        path: endpoint.path,
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        signal,
      }, (response) => {
        void readUnixResponse(response, finish);
      });
    } catch {
      finish({ kind: "unknown", reason: "connection" });
      return;
    }
    request.once("error", (error: Error) => {
      finish({ kind: "unknown", reason: signal.aborted || isTimeout(error) ? "timeout" : "connection" });
    });
    if (body === undefined) request.end();
    else request.end(JSON.stringify(body));
  });
}

async function readUnixResponse(response: IncomingMessage, finish: (result: RequestResult) => void): Promise<void> {
  const status = response.statusCode ?? 0;
  const contentLength = response.headers["content-length"];
  if (contentLength && Number(contentLength) > MAX_RESPONSE_BYTES) {
    response.destroy();
    finish({ kind: "unknown", reason: "invalid_response" });
    return;
  }
  if (status === 429) {
    response.resume();
    const header = response.headers["retry-after"];
    const retryAfterSeconds = parseRetryAfter(Array.isArray(header) ? header[0] ?? null : header ?? null);
    finish({ kind: "limited", ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) });
    return;
  }
  if (status >= 300 && status < 400) {
    response.resume();
    finish({ kind: "unknown", reason: "connection" });
    return;
  }
  if (status < 200 || status >= 300) {
    response.resume();
    finish({ kind: "http", status });
    return;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        response.destroy();
        finish({ kind: "unknown", reason: "invalid_response" });
        return;
      }
      chunks.push(bytes);
    }
  } catch {
    finish({ kind: "unknown", reason: "invalid_response" });
    return;
  }
  const data = parseJsonObject(Buffer.concat(chunks));
  finish(data === undefined
    ? { kind: "unknown", reason: "invalid_response" }
    : { kind: "response", status, data });
}

function parseJsonObject(bytes: Buffer): JsonObject | undefined {
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonObject : undefined;
  } catch {
    return undefined;
  }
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
