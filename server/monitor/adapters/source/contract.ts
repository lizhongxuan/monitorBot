export type JsonRecord = Record<string, unknown>;

export type SourceVerificationStatus =
  | "READY"
  | "UNKNOWN"
  | "UNAVAILABLE"
  | "SCOPE_MISMATCH"
  | "STALE";

export interface SourceVerificationInput {
  sourceId: string;
  scope: JsonRecord;
  now?: Date;
}

export interface SourceReadFailure {
  kind: "rate_limit" | "access_denied" | "connection" | "http";
  status?: number;
  retryAt?: number;
}

export interface SourceVerification {
  failure?: SourceReadFailure;
  status: SourceVerificationStatus;
  sourceId: string;
  authorizedScope: JsonRecord;
  observedAt: string | null;
  freshnessSeconds: number | null;
  reason: string | null;
}

export interface SourceObjectReadInput extends SourceVerificationInput {
  objectType: string;
  objectRef: string;
  fields: string[];
}

export type SourceObjectReadStatus = "READY" | "NOT_FOUND" | "UNKNOWN";

export interface SourceObjectReadResult extends Omit<SourceVerification, "status"> {
  status: SourceObjectReadStatus;
  /** Original authorization/freshness result; a non-READY result maps to read status UNKNOWN. */
  verificationStatus: SourceVerificationStatus;
  /** Nested projection of requested values only; omitted paths are listed separately. */
  fields: JsonRecord;
  missingFields: string[];
}

export interface SourceEventRecord {
  sourceEventId: string;
  objectType: string | null;
  objectRef: string | null;
  happenedAt: string | null;
  payload: JsonRecord;
}

export interface SourcePageInput extends SourceVerificationInput {
  cursor: string | null;
  limit: number;
}

export interface SourcePage {
  sourceId: string;
  records: SourceEventRecord[];
  nextCursor: string | null;
  observedAt: string | null;
}

export const SOURCE_MAX_RECORDS = 1_000;

export interface SourceAdapter {
  readonly incomplete?: string;
  readonly sourcePages?: number;
  verify(input: SourceVerificationInput): Promise<SourceVerification>;
  readPage(input: SourcePageInput): Promise<SourcePage>;
  readObject?(input: SourceObjectReadInput): Promise<SourceObjectReadResult>;
}

export type SourceAdapterErrorCode =
  | "SOURCE_CONFIGURATION_INVALID"
  | "SOURCE_RECORD_INVALID"
  | "SOURCE_UNAVAILABLE"
  | "SOURCE_CREDENTIAL_INVALID"
  | "SOURCE_SCOPE_MISMATCH"
  | "SOURCE_STALE"
  | "SOURCE_NOT_READY"
  | "SOURCE_CURSOR_INVALID"
  | "SOURCE_PAGE_SIZE_INVALID"
  | "SOURCE_OBJECT_QUERY_INVALID"
  | "SOURCE_FIELD_LIMIT_INVALID"
  | "SOURCE_FIELD_PATH_INVALID";

export class SourceAdapterError extends Error {
  readonly code: SourceAdapterErrorCode;
  readonly failure?: SourceReadFailure;

  constructor(code: SourceAdapterErrorCode, message: string, failure?: SourceReadFailure) {
    super(message);
    this.name = "SourceAdapterError";
    this.code = code;
    if (failure !== undefined) this.failure = failure;
  }
}

/**
 * PA-13: a source time counts only with an explicit zone. "2026-12-15T23:30"
 * could fall on either side of midnight, so it stays unknown.
 */
export function normalizeSourceTime(value: string | null | undefined): Date | null {
  if (!value || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : null;
}
