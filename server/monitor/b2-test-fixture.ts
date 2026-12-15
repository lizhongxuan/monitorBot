// Line B2 test helper: a disposable, RLS-scoped database with one project and member.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreScope } from "./store/types.ts";

export const b2DatabaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
export const hasB2Database = isDisposableTestDatabaseUrl(b2DatabaseUrl);

export interface B2Fixture {
  adminPool: Pool;
  pool: Pool;
  database: MonitorDatabase;
  scope: StoreScope;
  close(): Promise<void>;
}

/** The app role cannot bypass RLS, so every query runs under the same policies as production. */
export async function openB2Fixture(label: string, members: string[] = []): Promise<B2Fixture> {
  const adminPool = new Pool({ connectionString: b2DatabaseUrl, max: 2, application_name: `monitorbot-${label}-admin` });
  await applyMigrations(adminPool);
  const role = "monitorbot_b2_test_app";
  await adminPool.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
      CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
    END IF;
  END $$`);
  await adminPool.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await adminPool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await adminPool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  const scopedUrl = new URL(b2DatabaseUrl!);
  scopedUrl.searchParams.set("options", `-c role=${role}`);
  const pool = new Pool({ connectionString: scopedUrl.toString(), max: 6, application_name: `monitorbot-${label}` });
  const database = new MonitorDatabase(pool);
  const scope: StoreScope = { organizationId: randomUUID(), projectId: randomUUID(), userId: `${label}-owner` };
  await database.transaction(scope, async (tx) => {
    await tx.query("INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)", [scope.organizationId, label, `${label}-${scope.organizationId}`]);
    await tx.query("INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3)", [scope.projectId, scope.organizationId, label]);
    for (const user of [scope.userId, ...members]) {
      await tx.query("INSERT INTO project_memberships (organization_id, project_id, user_id, role) VALUES ($1, $2, $3, 'ADMIN')",
        [scope.organizationId, scope.projectId, user]);
    }
  });
  return {
    adminPool, pool, database, scope,
    async close() { await database.close(); await adminPool.end(); },
  };
}
