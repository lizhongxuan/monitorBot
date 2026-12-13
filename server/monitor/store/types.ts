import type { PoolClient, QueryResult, QueryResultRow } from "pg";

export interface StoreScope {
  organizationId: string;
  projectId: string;
  userId: string;
}

export interface StoreTransaction {
  readonly client: PoolClient;
  readonly scope: Readonly<StoreScope>;
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

export type OperationStatus =
  | "QUEUED"
  | "RUNNING"
  | "SUBMITTING"
  | "WAITING_APPROVAL"
  | "SUBMIT_UNKNOWN"
  | "DONE"
  | "FAILED";

export type ExternalSubmissionOperationStatus = Extract<
  OperationStatus,
  "RUNNING" | "WAITING_APPROVAL" | "DONE" | "FAILED"
>;

export interface BotApiAttemptReservation {
  reserved: boolean;
  retryAfterMs: number;
}

export interface StoredJob {
  id: string;
  organization_id: string;
  project_id: string;
  operation_id: string | null;
  kind: string;
  aggregate_type: string;
  aggregate_id: string | null;
  dedupe_key: string | null;
  payload: Record<string, unknown>;
  status: OperationStatus;
  priority: number;
  available_at: Date | string;
  lease_owner: string | null;
  lease_token: string | null;
  lease_until: Date | string | null;
  attempts: number;
  max_attempts: number;
  version: number;
  last_error: Record<string, unknown> | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface IdempotencyIdentity {
  operationType: string;
  requestId: string;
  requestSha256: string;
}

export type IdempotencyReservation =
  | { kind: "NEW" }
  | { kind: "REPLAY"; responseStatus: number; responseBody: unknown; resourceType: string | null; resourceId: string | null }
  | { kind: "IN_PROGRESS" }
  | { kind: "CONFLICT" };

export interface EnqueueJobInput {
  id: string;
  operationId?: string | null;
  kind: string;
  aggregateType: string;
  aggregateId?: string | null;
  dedupeKey?: string | null;
  payload?: Record<string, unknown>;
  priority?: number;
  availableAt?: Date;
  maxAttempts?: number;
  lastError?: unknown;
}

export interface ClaimJobsOptions {
  workerId: string;
  limit: number;
  leaseMs: number;
  kinds?: string[];
}
