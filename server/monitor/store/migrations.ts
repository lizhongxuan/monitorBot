import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { grantAppRole } from "./app-role.ts";

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
}

const DEFAULT_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), "../../../migrations");

async function migrationFiles(directory: string) {
  return (await readdir(directory))
    .filter((name) => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
}

/** A direct API or worker start can skip the desktop upgrade. The app role only reads the ledger. */
export async function verifyMigrations(pool: Pool): Promise<void> {
  const files = await migrationFiles(DEFAULT_DIRECTORY);
  const applied = new Set<string>();
  try {
    const { rows } = await pool.query<{ version: string }>("SELECT version FROM schema_migrations");
    for (const row of rows) applied.add(row.version);
  } catch (error) {
    if ((error as { code?: string }).code !== "42P01") throw error; // no ledger yet
  }
  // Check every filename. An earlier migration can arrive after a later one.
  const missing = files.filter(file => !applied.has(file));
  if (missing.length) {
    throw new Error(`数据库缺少 ${missing.length} 项更新（首项 ${missing[0]}）。请先运行 npm run db:migrate，再启动服务。`);
  }
}

export async function applyMigrations(pool: Pool, directory = DEFAULT_DIRECTORY): Promise<MigrationResult> {
  const files = await migrationFiles(directory);
  const applied: string[] = [];
  const alreadyApplied: string[] = [];
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [918273, 1]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      checksum char(64) NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

    for (const file of files) {
      const sql = await readFile(resolve(directory, file), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const previous = await client.query<{ checksum: string }>(
        "SELECT checksum FROM schema_migrations WHERE version = $1",
        [file],
      );
      if (previous.rowCount) {
        if (previous.rows[0]?.checksum.trim() !== checksum) {
          // Roles review P2-10: name both checksums and the way out, so a database that ran an unreleased copy of a file
          // (a shared test database, a machine that ran a feature branch) is recognised at once (migrations/README.md).
          throw new Error(`Applied migration ${file} has changed; add a new migration instead (applied ${previous.rows[0]?.checksum.trim()}, `
            + `file ${checksum}: this database ran another copy of ${file}, e.g. from an unreleased branch; rebuild it, released files never change)`);
        }
        alreadyApplied.push(file);
        continue;
      }

      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)", [file, checksum]);
      applied.push(file);
    }

    // Tool final audit P1-8: the app's own role (not a superuser, no BYPASSRLS) gets what it needs on every table, new ones included.
    await grantAppRole(client);
    await client.query("COMMIT");
    return { applied, alreadyApplied };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the migration error.
    }
    throw error;
  } finally {
    client.release();
  }
}
