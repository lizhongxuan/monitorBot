import { Pool } from "pg";

import { loadConfig } from "./config.ts";
import { APP_ROLE, connectionRole, grantAppRole } from "./monitor/store/app-role.ts";

// Tool final audit P1-8: create (or update) the app's own database role and grant it the tables.
// Run as the owner or an admin with CREATEROLE: MONITOR_MIGRATION_DATABASE_URL (else DATABASE_URL).
// The password comes from MONITOR_APP_DB_PASSWORD and is never printed. Only adds a role and grants:
// no row is read, changed or deleted.
//   MONITOR_APP_DB_PASSWORD=... npm run db:app-role
// then set DATABASE_URL=postgres://monitor_app:<password>@host:port/db and MONITOR_MIGRATION_DATABASE_URL=<owner url>.

const config = loadConfig();
const password = process.env.MONITOR_APP_DB_PASSWORD ?? "";
const pool = new Pool({ connectionString: config.migrationDatabaseUrl ?? config.databaseUrl, max: 1, application_name: "monitorbot-app-role" });
try {
  if (password.length < 16 || /[\0\r\n]/.test(password)) throw new Error("MONITOR_APP_DB_PASSWORD must be at least 16 characters");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
        CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
      END IF;
    END $$`);
    // Whatever it was before, it is now this: never a superuser, never past RLS.
    await client.query(`ALTER ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION`);
    const quoted = (await client.query<{ q: string }>("SELECT quote_literal($1) AS q", [password])).rows[0]!.q;
    await client.query(`ALTER ROLE ${APP_ROLE} PASSWORD ${quoted}`);
    const db = (await client.query<{ d: string }>("SELECT quote_ident(current_database()) AS d")).rows[0]!.d;
    await client.query(`GRANT CONNECT ON DATABASE ${db} TO ${APP_ROLE}`);
    await grantAppRole(client);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally { client.release(); }
  const owner = await connectionRole(pool);
  process.stdout.write(JSON.stringify({ role: APP_ROLE, superuser: false, bypassRls: false, grantedBy: owner.role }) + "\n");
} catch (error) {
  process.stderr.write(`app role failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
