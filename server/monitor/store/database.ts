import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import type { StoreScope, StoreTransaction } from "./types.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class ScopedTransaction implements StoreTransaction {
  readonly scope: Readonly<StoreScope>;
  readonly client: PoolClient;

  constructor(client: PoolClient, scope: StoreScope) {
    this.client = client;
    this.scope = Object.freeze({ ...scope });
  }

  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<Row>> {
    return this.client.query<Row>(text, values ? [...values] : undefined);
  }
}

export class MonitorDatabase {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async transaction<T>(scope: StoreScope, work: (tx: StoreTransaction) => Promise<T>): Promise<T> {
    validateScope(scope);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `SELECT set_config('app.org', $1, true),
                set_config('app.project', $2, true),
                set_config('app.user', $3, true)`,
        [scope.organizationId, scope.projectId, scope.userId],
      );
      const result = await work(new ScopedTransaction(client, scope));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Keep the original transaction failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async health(): Promise<{ connected: boolean; databaseTime: string | null }> {
    try {
      const result = await this.pool.query<{ [column: string]: unknown; database_time: string }>("SELECT now()::text AS database_time");
      return { connected: true, databaseTime: result.rows[0]?.database_time ?? null };
    } catch {
      return { connected: false, databaseTime: null };
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export function validateScope(scope: StoreScope): void {
  if (!UUID_PATTERN.test(scope.organizationId)) throw new Error("organizationId must be a UUID");
  if (!UUID_PATTERN.test(scope.projectId)) throw new Error("projectId must be a UUID");
  if (!scope.userId || scope.userId.length > 512) throw new Error("userId is required and must be at most 512 characters");
}

/**
 * Roles review P0-1: one member's part of work that runs in another scope's transaction (the worker telling every
 * member, a member's quiet hours read while another's line is written). app.user is switched for `work` and put back
 * after it; the caller passes only a member it found in project_memberships.
 */
export async function asMember<T>(tx: StoreTransaction, userId: string, work: (tx: StoreTransaction) => Promise<T>): Promise<T> {
  if (userId === tx.scope.userId) return work(tx);
  validateScope({ ...tx.scope, userId });
  await tx.client.query("SELECT set_config('app.user', $1, true)", [userId]);
  const back = () => tx.client.query("SELECT set_config('app.user', $1, true)", [tx.scope.userId]);
  let result: T;
  try { result = await work(new ScopedTransaction(tx.client, { ...tx.scope, userId })); }
  catch (error) {
    // Rereview P2-N8: after a failed statement the transaction is aborted and putting app.user back fails too
    // ("current transaction is aborted"); that must not hide the real error. The transaction rolls back anyway.
    await back().catch(() => undefined);
    throw error;
  }
  await back();
  return result;
}
