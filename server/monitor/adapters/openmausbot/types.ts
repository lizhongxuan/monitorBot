export type BotSubmitResult =
  | { status: "completed"; thread: string; reply: string }
  | { status: "working"; thread: string }
  | { status: "needs_approval"; thread: string }
  | { status: "busy" }
  | { status: "rate_limited"; retryAfterSeconds?: number }
  | { status: "unknown"; reason: "timeout" | "connection" | "invalid_response"; thread?: string }
  | { status: "failed"; code: "unauthorized" | "forbidden" | "not_found" | "bad_request" | "too_large" | "unsupported_media" | "bot_failed" | "http_error" };

export type BotInspectResult =
  | { status: "completed"; thread: string; reply: string }
  | { status: "working"; thread: string }
  | { status: "needs_approval"; thread: string }
  | { status: "busy" }
  | { status: "not_found" }
  | { status: "rate_limited"; retryAfterSeconds?: number }
  | { status: "unknown"; reason: "timeout" | "connection" | "invalid_response" }
  | { status: "failed"; code: "unauthorized" | "forbidden" | "bad_request" | "too_large" | "unsupported_media" | "bot_failed" | "http_error" };

export interface OpenMausBotAdapterOptions {
  /** OpenMausBot origin, such as https://bot.internal or http://127.0.0.1:19990. */
  baseUrl?: string;
  /** Optional private local HTTP socket. Exactly one of baseUrl/socketPath is required. */
  socketPath?: string;
  botId: string;
  /** Resolve the per-bot Bot API key at call time; never log or persist it here. */
  keyProvider: () => string | Promise<string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}
