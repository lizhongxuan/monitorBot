import { Pool } from "pg";

import { loadConfig } from "./config.ts";
import { verifyPostgres18 } from "./db.ts";
import { seedLocalFixture } from "./monitor/seed.ts";
import { applyMigrations } from "./monitor/store/migrations.ts";

const config = loadConfig();
const pool = new Pool({ connectionString: config.migrationDatabaseUrl ?? config.databaseUrl, max: 2, application_name: "monitorbot-migrate" });
try {
  await verifyPostgres18(pool);
  const result = await applyMigrations(pool);
  if (config.localFixtureAuth && config.nodeEnv !== "production") await seedLocalFixture(pool);
  process.stdout.write(JSON.stringify({ migrationsApplied: result.applied.length, alreadyApplied: result.alreadyApplied.length, fixtureSeeded: config.localFixtureAuth }) + "\n");
} catch (error) {
  process.stderr.write(`migration failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
