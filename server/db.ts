import { Pool } from "pg";
import type { AppConfig } from "./config.ts";

export function createPool(config: AppConfig): Pool {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: Number(process.env.DATABASE_POOL_MAX ?? 20),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: "enterprise-monitor-bot",
  });
  pool.on("error", () => {
    // Do not log connection text: it may contain host names or credentials.
    console.error("database idle client error");
  });
  return pool;
}

export async function verifyPostgres18(pool: Pool): Promise<void> {
  const result = await pool.query<{ server_version_num: string }>("SHOW server_version_num");
  const version = Number(result.rows[0]?.server_version_num ?? 0);
  if (version < 180_000) throw new Error("PostgreSQL 18 or later is required");
}
