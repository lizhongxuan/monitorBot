import { Pool } from "pg";
import type { AppConfig } from "./config.ts";
import { checkAppRole } from "./monitor/store/app-role.ts";
import { verifyMigrations } from "./monitor/store/migrations.ts";

export function createPool(config: AppConfig): Pool {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: Number(process.env.DATABASE_POOL_MAX ?? 20),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: "monitorbot",
  });
  pool.on("error", () => {
    // Do not log connection text: it may contain host names or credentials.
    console.error("database idle client error");
  });
  return pool;
}

/** Tool final audit P1-8: the app's connection must not skip RLS (refused in production or with MONITOR_REQUIRE_APP_ROLE=1, else logged). */
export async function verifyAppRole(pool: Pool, config: Pick<AppConfig, "nodeEnv">): Promise<void> {
  const warning = await checkAppRole(pool, { nodeEnv: config.nodeEnv, require: process.env.MONITOR_REQUIRE_APP_ROLE === "1" });
  if (warning) process.stderr.write(warning + "\n");
}

export async function verifyPostgres18(pool: Pool): Promise<void> {
  const result = await pool.query<{ server_version_num: string }>("SHOW server_version_num");
  const version = Number(result.rows[0]?.server_version_num ?? 0);
  if (version < 180_000) throw new Error("PostgreSQL 18 or later is required");
}

/** Check before accepting requests or claiming jobs, even outside the desktop launcher. */
export async function verifyRuntimeDatabase(pool: Pool, config: Pick<AppConfig, "nodeEnv">): Promise<void> {
  await verifyPostgres18(pool);
  await verifyAppRole(pool, config);
  await verifyMigrations(pool);
}
