import type { Pool, PoolClient } from "pg";

// Tool final audit P1-8: every member table has FORCE ROW LEVEL SECURITY, but a superuser (or a role with
// BYPASSRLS) skips it, and the app connected as one. The app now connects as its own role, which is neither:
// migrations run as the owner (MONITOR_MIGRATION_DATABASE_URL), which grants this role what the app needs on
// every table it creates (grantAppRole at the end of applyMigrations), and the app checks its role at start.

export const APP_ROLE = "monitor_app";
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

type Queryable = Pick<Pool | PoolClient, "query">;

/**
 * What the app role may do in the current schema: read and write rows (RLS decides which), use sequences and
 * functions, read the migration list. Nothing else (no DDL, no TRUNCATE, no other schema). A no-op (false) when the
 * role does not exist yet (`npm run db:app-role` creates it). Run by the owner of the tables.
 */
export async function grantAppRole(db: Queryable, role = APP_ROLE): Promise<boolean> {
  if (!NAME.test(role)) throw new Error("invalid role name");
  if (!(await db.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rowCount) return false;
  const schema = (await db.query<{ s: string }>("SELECT current_schema() AS s")).rows[0]!.s;
  const q = (s: string) => '"' + s.replaceAll('"', '""') + '"';
  await db.query(`GRANT USAGE ON SCHEMA ${q(schema)} TO ${role}`);
  await db.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${q(schema)} TO ${role}`);
  await db.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA ${q(schema)} TO ${role}`);
  await db.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${q(schema)} TO ${role}`);
  if ((await db.query("SELECT to_regclass('schema_migrations') AS t")).rows[0]?.t)
    await db.query(`REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM ${role}`);
  // Retest P2-② (audit_log): the app only ever appends to the audit trail (appendAudit INSERTs). Take away its
  // UPDATE and DELETE so a compromised app role cannot rewrite or erase the record. Re-applied after every migration.
  if ((await db.query("SELECT to_regclass('audit_log') AS t")).rows[0]?.t)
    await db.query(`REVOKE UPDATE, DELETE ON audit_log FROM ${role}`);
  return true;
}

export interface RoleCheck { role: string; superuser: boolean; bypassRls: boolean }
export async function connectionRole(db: Queryable): Promise<RoleCheck> {
  const r = (await db.query<{ role: string; superuser: boolean; bypass: boolean }>(`SELECT current_user AS role, rolsuper AS superuser,
    rolbypassrls AS bypass FROM pg_roles WHERE rolname=current_user`)).rows[0]!;
  return { role: r.role, superuser: r.superuser, bypassRls: r.bypass };
}

/**
 * At start (server and worker): a connection that skips RLS is refused in production or with
 * MONITOR_REQUIRE_APP_ROLE=1; otherwise it is said loudly in the log. Returns the warning, if any.
 */
export async function checkAppRole(db: Queryable, env: { nodeEnv: string; require?: boolean }): Promise<string | undefined> {
  const r = await connectionRole(db);
  if (!r.superuser && !r.bypassRls) return undefined;
  const why = `数据库连接角色 ${r.role} 是${r.superuser ? "超级用户" : "带 BYPASSRLS 的角色"}，按成员隔离（RLS）不生效。` +
    `用 npm run db:app-role 建应用角色 ${APP_ROLE}，再把 DATABASE_URL 换成它（迁移用 MONITOR_MIGRATION_DATABASE_URL）。`;
  if (env.nodeEnv === "production" || env.require) throw new Error(why);
  return why;
}
