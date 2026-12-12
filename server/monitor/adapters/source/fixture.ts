import { createHash } from "node:crypto";

import {
  SourceAdapterError,
  type JsonRecord,
  type SourceAdapter,
  type SourceEventRecord,
  type SourcePage,
  type SourcePageInput,
  type SourceVerification,
  type SourceVerificationInput,
} from "./contract.ts";

export interface FixtureSourceAdapterOptions {
  sourceId: string;
  scope: JsonRecord;
  records: readonly unknown[];
  /** The fixture's observed data timestamp. Missing timestamps remain UNKNOWN. */
  observedAt?: string | null;
  /** Required to classify observed data as fresh; absence remains UNKNOWN. */
  freshnessSeconds?: number | null;
  available?: boolean;
}

const MAX_PAGE_SIZE = 100;
const SOURCE_EVENT_ID_MAX = 80;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value)!;
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value)!;
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!isRecord(value)) throw new SourceAdapterError("SOURCE_RECORD_INVALID", "Synthetic source records must contain JSON values only.");
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function normalizeSourceEvent(value: unknown): SourceEventRecord {
  if (!isRecord(value)) throw new SourceAdapterError("SOURCE_RECORD_INVALID", "Each synthetic source event must be an object.");

  const explicitId = value.sourceEventId;
  let sourceEventId: string;
  if (explicitId === undefined || explicitId === null || explicitId === "") {
    const digest = createHash("sha256").update(canonicalJson(value)).digest("hex");
    sourceEventId = `fixture-sha256-${digest}`;
  } else if (typeof explicitId === "string" && explicitId.length <= SOURCE_EVENT_ID_MAX
    && explicitId.trim() === explicitId && !/[\u0000-\u001f\u007f]/.test(explicitId)) {
    sourceEventId = explicitId;
  } else {
    throw new SourceAdapterError("SOURCE_RECORD_INVALID", "sourceEventId must be a stable, non-empty string of at most 80 characters.");
  }

  const objectType = value.objectType === undefined || value.objectType === null
    ? null
    : typeof value.objectType === "string" && value.objectType.length <= 120 ? value.objectType : null;
  if (value.objectType !== undefined && value.objectType !== null && objectType === null) {
    throw new SourceAdapterError("SOURCE_RECORD_INVALID", "objectType must be a string of at most 120 characters.");
  }
  const objectRef = value.objectRef === undefined || value.objectRef === null
    ? null
    : typeof value.objectRef === "string" && value.objectRef.length <= 500 ? value.objectRef : null;
  if (value.objectRef !== undefined && value.objectRef !== null && objectRef === null) {
    throw new SourceAdapterError("SOURCE_RECORD_INVALID", "objectRef must be a string of at most 500 characters.");
  }

  let happenedAt: string | null = null;
  if (value.happenedAt !== undefined && value.happenedAt !== null) {
    if (typeof value.happenedAt !== "string" || !Number.isFinite(Date.parse(value.happenedAt))) {
      throw new SourceAdapterError("SOURCE_RECORD_INVALID", "happenedAt must be a valid timestamp when provided.");
    }
    happenedAt = new Date(value.happenedAt).toISOString();
  }

  let payload: JsonRecord;
  if (value.payload !== undefined) {
    if (!isRecord(value.payload)) throw new SourceAdapterError("SOURCE_RECORD_INVALID", "payload must be a JSON object when provided.");
    payload = cloneJson(value.payload);
  } else {
    const { sourceEventId: _sourceEventId, objectType: _objectType, objectRef: _objectRef, happenedAt: _happenedAt, ...data } = value;
    payload = cloneJson(data);
  }
  if (Object.keys(payload).length === 0) {
    throw new SourceAdapterError("SOURCE_RECORD_INVALID", "Synthetic source event payload cannot be empty.");
  }
  // Validate the full record now so later pages cannot fail on non-JSON values.
  canonicalJson({ sourceEventId, objectType, objectRef, happenedAt, payload });
  return { sourceEventId, objectType, objectRef, happenedAt, payload };
}

function safeSourceId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function scopeMatches(expected: JsonRecord, supplied: unknown): boolean {
  if (!isRecord(supplied)) return false;
  try {
    return canonicalJson(expected) === canonicalJson(supplied);
  } catch {
    return false;
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(`fixture-v1:${offset}`, "utf8").toString("base64url");
}

function decodeCursor(cursor: string | null, length: number): number {
  if (cursor === null) return 0;
  if (typeof cursor !== "string" || cursor.length > 128 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new SourceAdapterError("SOURCE_CURSOR_INVALID", "Fixture source cursor is malformed.");
  }
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const match = /^fixture-v1:(0|[1-9][0-9]*)$/.exec(decoded);
  if (!match || encodeCursor(Number(match[1])) !== cursor) {
    throw new SourceAdapterError("SOURCE_CURSOR_INVALID", "Fixture source cursor is malformed.");
  }
  const offset = Number(match[1]);
  if (!Number.isSafeInteger(offset) || offset > length) {
    throw new SourceAdapterError("SOURCE_CURSOR_INVALID", "Fixture source cursor is outside the available result set.");
  }
  return offset;
}

/** In-memory synthetic adapter for isolated tests; it never performs network access. */
export class FixtureSourceAdapter implements SourceAdapter {
  readonly sourceId: string;
  readonly scope: JsonRecord;
  readonly observedAt: string | null;
  readonly freshnessSeconds: number | null;
  readonly available: boolean;
  private readonly records: readonly SourceEventRecord[];

  constructor(options: FixtureSourceAdapterOptions) {
    if (!safeSourceId(options.sourceId) || !isRecord(options.scope)
      || (options.freshnessSeconds !== undefined && options.freshnessSeconds !== null
        && (!Number.isInteger(options.freshnessSeconds) || options.freshnessSeconds < 0))) {
      throw new SourceAdapterError("SOURCE_CONFIGURATION_INVALID", "Fixture source configuration is invalid.");
    }
    if (options.observedAt != null && !Number.isFinite(Date.parse(options.observedAt))) {
      throw new SourceAdapterError("SOURCE_CONFIGURATION_INVALID", "Fixture source observedAt must be a valid timestamp.");
    }
    this.sourceId = options.sourceId;
    this.scope = deepFreeze(cloneJson(options.scope));
    this.observedAt = options.observedAt == null ? null : new Date(options.observedAt).toISOString();
    this.freshnessSeconds = options.freshnessSeconds ?? null;
    this.available = options.available !== false;
    this.records = Object.freeze(options.records.map((record) => deepFreeze(normalizeSourceEvent(record))));
  }

  async verify(input: SourceVerificationInput): Promise<SourceVerification> {
    const base = {
      sourceId: this.sourceId,
      authorizedScope: cloneJson(this.scope),
      observedAt: this.observedAt,
      freshnessSeconds: this.freshnessSeconds,
    };
    if (!safeSourceId(input.sourceId) || input.sourceId !== this.sourceId || !this.available) {
      return { ...base, status: "UNAVAILABLE", reason: "Synthetic source is missing or unavailable." };
    }
    if (!scopeMatches(this.scope, input.scope)) {
      return { ...base, status: "SCOPE_MISMATCH", reason: "Requested scope does not exactly match the fixture authorization scope." };
    }
    if (!this.observedAt || this.freshnessSeconds === null) {
      return { ...base, status: "UNKNOWN", reason: "Observed timestamp or freshness threshold is not configured." };
    }
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const observedMs = Date.parse(this.observedAt);
    if (!Number.isFinite(nowMs) || observedMs > nowMs) {
      return { ...base, status: "UNKNOWN", reason: "Observed timestamp is invalid or in the future." };
    }
    if (nowMs - observedMs > this.freshnessSeconds * 1_000) {
      return { ...base, status: "STALE", reason: "Synthetic source data exceeded its configured freshness threshold." };
    }
    return { ...base, status: "READY", reason: null };
  }

  async readPage(input: SourcePageInput): Promise<SourcePage> {
    const verification = await this.verify(input);
    if (verification.status !== "READY") {
      const code = verification.status === "UNAVAILABLE" ? "SOURCE_UNAVAILABLE"
        : verification.status === "SCOPE_MISMATCH" ? "SOURCE_SCOPE_MISMATCH"
          : verification.status === "STALE" ? "SOURCE_STALE" : "SOURCE_NOT_READY";
      throw new SourceAdapterError(code, verification.reason ?? "Synthetic source is not ready.");
    }
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_PAGE_SIZE) {
      throw new SourceAdapterError("SOURCE_PAGE_SIZE_INVALID", `Page size must be an integer from 1 to ${MAX_PAGE_SIZE}.`);
    }

    const offset = decodeCursor(input.cursor, this.records.length);
    const records = this.records.slice(offset, offset + input.limit);
    const nextOffset = offset + records.length;
    return {
      sourceId: this.sourceId,
      records: records.map((record) => cloneJson(record)),
      nextCursor: nextOffset < this.records.length ? encodeCursor(nextOffset) : null,
      observedAt: this.observedAt,
    };
  }
}
