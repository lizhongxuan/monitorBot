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

export interface SourceVerification {
  status: SourceVerificationStatus;
  sourceId: string;
  authorizedScope: JsonRecord;
  observedAt: string | null;
  freshnessSeconds: number | null;
  reason: string | null;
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

export interface SourceAdapter {
  verify(input: SourceVerificationInput): Promise<SourceVerification>;
  readPage(input: SourcePageInput): Promise<SourcePage>;
}

export type SourceAdapterErrorCode =
  | "SOURCE_CONFIGURATION_INVALID"
  | "SOURCE_RECORD_INVALID"
  | "SOURCE_UNAVAILABLE"
  | "SOURCE_SCOPE_MISMATCH"
  | "SOURCE_STALE"
  | "SOURCE_NOT_READY"
  | "SOURCE_CURSOR_INVALID"
  | "SOURCE_PAGE_SIZE_INVALID";

export class SourceAdapterError extends Error {
  readonly code: SourceAdapterErrorCode;

  constructor(code: SourceAdapterErrorCode, message: string) {
    super(message);
    this.name = "SourceAdapterError";
    this.code = code;
  }
}
