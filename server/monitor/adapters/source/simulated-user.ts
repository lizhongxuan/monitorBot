import { createHash } from "node:crypto";

import {
  SourceAdapterError,
  type JsonRecord,
  type SourceAdapter,
  type SourceEventRecord,
  type SourceObjectReadInput,
  type SourceObjectReadResult,
  type SourcePage,
  type SourcePageInput,
  type SourceVerification,
  type SourceVerificationInput,
} from "./contract.ts";
import { FixtureSourceAdapter } from "./fixture.ts";

export const SIMULATED_USER_SOURCE_BASE = "fixture://simulated-user";
export const SIMULATED_USER_OBJECT_TYPE = "user_activity";

const USER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_PAGE_SIZE = 100;
const EVENT_COUNT = 5;

export interface SimulatedUserSourceAdapterOptions {
  sourceId: string;
  sourceRef: string;
  objectType: string;
  scope: JsonRecord;
  observedAt?: string | null;
  freshnessSeconds?: number | null;
  cadenceSeconds?: number;
}

export function parseSimulatedUserSourceRef(sourceRef: string): string | null {
  const prefix = `${SIMULATED_USER_SOURCE_BASE}/`;
  if (!sourceRef.startsWith(prefix)) return null;
  const userId = sourceRef.slice(prefix.length);
  return USER_ID_PATTERN.test(userId) ? userId : null;
}

export function isSimulatedUserSourceRef(sourceRef: string): boolean {
  return sourceRef === SIMULATED_USER_SOURCE_BASE || sourceRef.startsWith(`${SIMULATED_USER_SOURCE_BASE}/`);
}

function encodeCursor(window: number, offset: number): string {
  return Buffer.from(JSON.stringify(["sim-user-v1", window, offset]), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | null): { window: number; offset: number } | null {
  if (cursor === null) return null;
  if (typeof cursor !== "string" || cursor.length > 128 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new SourceAdapterError("SOURCE_CURSOR_INVALID", "Simulated user source cursor is malformed.");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new SourceAdapterError("SOURCE_CURSOR_INVALID", "Simulated user source cursor is malformed.");
  }
  if (!Array.isArray(decoded) || decoded.length !== 3 || decoded[0] !== "sim-user-v1"
    || !Number.isSafeInteger(decoded[1]) || Number(decoded[1]) < 0
    || !Number.isSafeInteger(decoded[2]) || Number(decoded[2]) < 0
    || encodeCursor(Number(decoded[1]), Number(decoded[2])) !== cursor) {
    throw new SourceAdapterError("SOURCE_CURSOR_INVALID", "Simulated user source cursor is malformed.");
  }
  return { window: Number(decoded[1]), offset: Number(decoded[2]) };
}

function seedFor(sourceId: string, userId: string, window: number): () => number {
  const digest = createHash("sha256").update(`${sourceId}\n${userId}\n${window}`).digest();
  let state = digest.readUInt32BE(0) || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

/** A bounded, in-process-only source that emits deterministic random data per polling window. */
export class SimulatedUserSourceAdapter implements SourceAdapter {
  readonly sourceId: string;
  readonly userId: string;
  readonly objectType: string;
  readonly scope: JsonRecord;
  readonly observedAt: string | null;
  readonly freshnessSeconds: number | null;
  readonly cadenceSeconds: number;
  readonly currentWindow: number;

  constructor(options: SimulatedUserSourceAdapterOptions) {
    const userId = parseSimulatedUserSourceRef(options.sourceRef);
    const freshnessSeconds = options.freshnessSeconds ?? null;
    const cadenceSeconds = options.cadenceSeconds ?? 60;
    if (!userId || (options.objectType !== SIMULATED_USER_OBJECT_TYPE && options.objectType !== "connection_attempt")
      || !options.scope || typeof options.scope !== "object" || Array.isArray(options.scope)
      || options.scope.userId !== userId
      || (freshnessSeconds !== null && (!Number.isInteger(freshnessSeconds) || freshnessSeconds < 0))
      || !Number.isInteger(cadenceSeconds) || cadenceSeconds < 10 || cadenceSeconds > 86_400
      || (options.observedAt != null && !Number.isFinite(Date.parse(options.observedAt)))) {
      throw new SourceAdapterError("SOURCE_CONFIGURATION_INVALID", "Simulated user source configuration is invalid.");
    }
    this.sourceId = options.sourceId;
    this.objectType = options.objectType;
    this.userId = userId;
    this.scope = { ...options.scope };
    this.observedAt = options.observedAt == null ? null : new Date(options.observedAt).toISOString();
    this.freshnessSeconds = freshnessSeconds;
    this.cadenceSeconds = cadenceSeconds;
    this.currentWindow = this.observedAt
      ? Math.floor(Date.parse(this.observedAt) / (this.cadenceSeconds * 1_000))
      : 0;
  }

  private recordsForWindow(window: number): SourceEventRecord[] {
    const random = seedFor(this.sourceId, this.userId, window);
    const eventTypes = ["login", "sensitive_view", "file_export", "permission_change", "failed_access"];
    const results = ["success", "blocked", "failed"];
    const maxAgeMs = Math.min(this.cadenceSeconds * 1_000, 5 * 60_000);
    const observedMs = window * this.cadenceSeconds * 1_000;
    return Array.from({ length: EVENT_COUNT }, (_, index) => {
      const eventKey = `${this.sourceId}\n${this.userId}\n${window}\n${index}`;
      const digest = createHash("sha256").update(eventKey).digest("hex").slice(0, 32);
      if (this.objectType === "connection_attempt") {
        // Each attempt has a stable identity across retries of this time bucket.
        const happenedAt = new Date(observedMs - (EVENT_COUNT - 1 - index) * Math.floor(maxAgeMs / EVENT_COUNT)).toISOString();
        return {
          sourceEventId: `connection-${digest}`,
          objectType: this.objectType,
          objectRef: `sim-user/${this.userId}/${window}/${index}`,
          happenedAt,
          payload: {
            synthetic: true, userId: this.userId, attemptId: digest, happenedAt,
            result: random() < 0.3 ? "failed" : "success", complete: true,
          },
        };
      }
      const happenedAt = new Date(observedMs - Math.floor(random() * maxAgeMs)).toISOString();
      return {
        sourceEventId: `sim-user-${digest}`,
        objectType: SIMULATED_USER_OBJECT_TYPE,
        objectRef: `sim-user/${this.userId}/${window}/${index}`,
        happenedAt,
        payload: {
          synthetic: true,
          userId: this.userId,
          displayName: `演示用户 ${this.userId}`,
          department: `演示部门-${1 + Math.floor(random() * 4)}`,
          eventType: eventTypes[Math.floor(random() * eventTypes.length)]!,
          result: results[Math.floor(random() * results.length)]!,
          riskScore: Math.floor(random() * 101),
        },
      };
    });
  }

  private fixture(window = this.currentWindow): FixtureSourceAdapter {
    return new FixtureSourceAdapter({
      sourceId: this.sourceId,
      scope: this.scope,
      records: this.recordsForWindow(window),
      observedAt: this.observedAt,
      freshnessSeconds: this.freshnessSeconds,
    });
  }

  async verify(input: SourceVerificationInput): Promise<SourceVerification> {
    return this.fixture().verify(input);
  }

  async readPage(input: SourcePageInput): Promise<SourcePage> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_PAGE_SIZE) {
      throw new SourceAdapterError("SOURCE_PAGE_SIZE_INVALID", `Page size must be an integer from 1 to ${MAX_PAGE_SIZE}.`);
    }
    const saved = decodeCursor(input.cursor);
    const window = saved?.window ?? this.currentWindow;
    const offset = saved?.offset ?? 0;
    const all = await this.fixture(window).readPage({ ...input, cursor: null, limit: MAX_PAGE_SIZE });
    if (offset > all.records.length) {
      throw new SourceAdapterError("SOURCE_CURSOR_INVALID", "Simulated user source cursor is outside the available result set.");
    }
    const records = all.records.slice(offset, offset + input.limit);
    const nextOffset = offset + records.length;
    return {
      ...all,
      records,
      nextCursor: nextOffset < all.records.length ? encodeCursor(window, nextOffset) : null,
    };
  }

  async readObject(input: SourceObjectReadInput): Promise<SourceObjectReadResult> {
    const prefix = `sim-user/${this.userId}/`;
    let window = this.currentWindow;
    if (input.objectRef.startsWith(prefix)) {
      const [windowText, indexText, extra] = input.objectRef.slice(prefix.length).split("/");
      const parsedWindow = Number(windowText);
      const parsedIndex = Number(indexText);
      if (extra !== undefined || !/^(0|[1-9][0-9]*)$/.test(windowText ?? "")
        || !/^(0|[1-9][0-9]*)$/.test(indexText ?? "") || !Number.isSafeInteger(parsedWindow)
        || parsedIndex < 0 || parsedIndex >= EVENT_COUNT) {
        return this.fixture().readObject(input);
      }
      window = parsedWindow;
    }
    return this.fixture(window).readObject(input);
  }
}
