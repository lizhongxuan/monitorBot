import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { MonitorDatabase } from "./database.ts";
import { applyMigrations } from "./migrations.ts";

// R5 line S (review P1-2): the test database user is a superuser with
// BYPASSRLS, so a migration that changes rows of a FORCE ROW LEVEL SECURITY
// table without lifting FORCE first passes there and silently changes nothing
// (or fails on SET NOT NULL) for an owner that is not a superuser.
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const MIGRATIONS = resolve(import.meta.dirname, "../../../migrations");
const OWNER = "monitorbot_migration_owner_test";

/**
 * Static check for every migration from 028 on (earlier files are applied on
 * existing installs and can no longer change: 004, 013 and 023's subquery read
 * forced tables and are listed in the R5 line S report). A data change
 * (UPDATE / DELETE / INSERT, and the tables it reads with FROM or JOIN) on a
 * table whose RLS an earlier statement forced must come after
 * `ALTER TABLE <t> NO FORCE ROW LEVEL SECURITY`, and FORCE must be put back
 * later in the same file. Function bodies are skipped: they run in the app's
 * session, where app.org is set.
 */
function unliftedForcedWrites(files: { name: string; sql: string }[], from = "028"): string[] {
  const forced = new Set<string>();
  const problems: string[] = [];
  for (const { name, sql } of files) {
    const text = sql.replace(/--[^\n]*/g, "");
    const outside = text.replace(/\$\$[\s\S]*?\$\$/g, "$$$$");
    if (name >= from) {
      for (const statement of outside.split(";")) {
        const write = /\b(?:UPDATE|DELETE\s+FROM|INSERT\s+INTO)\s+([a-z_][a-z0-9_]*)/i.exec(statement);
        if (!write || /^\s*(CREATE|ALTER)\b/i.test(statement)) continue;
        const tables = new Set([write[1]!.toLowerCase(),
          ...[...statement.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_]*)/gi)].map(m => m[1]!.toLowerCase())]);
        const at = outside.indexOf(statement);
        for (const t of tables) {
          if (!forced.has(t)) continue;
          const lift = new RegExp(`ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY`, "i");
          const restore = new RegExp(`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY`, "i");
          const before = outside.slice(0, at), after = outside.slice(at);
          if (!lift.test(before) || !restore.test(after)) problems.push(`${name}: ${t} in "${statement.trim().split("\n")[0]}"`);
        }
      }
    }
    for (const m of outside.matchAll(/ALTER TABLE ([a-z_][a-z0-9_]*) FORCE ROW LEVEL SECURITY/gi)) forced.add(m[1]!.toLowerCase());
    // Loops such as 001/025: FOREACH t IN ARRAY ARRAY['a','b'] ... FORCE ROW LEVEL SECURITY.
    if (/FORCE ROW LEVEL SECURITY/i.test(text) && /FOREACH/i.test(text)) {
      for (const list of text.matchAll(/ARRAY\s*\[([^\]]*)\]/gi)) for (const t of list[1]!.matchAll(/'([a-z_][a-z0-9_]*)'/gi)) forced.add(t[1]!.toLowerCase());
    }
  }
  return problems;
}

async function migrationFiles() {
  const names = (await readdir(MIGRATIONS)).filter(n => /^\d{3,}_[a-z0-9_]+\.sql$/.test(n)).sort();
  return Promise.all(names.map(async name => ({ name, sql: await readFile(join(MIGRATIONS, name), "utf8") })));
}

describe("migrations that change rows of forced-RLS tables lift FORCE first", () => {
  it("every migration from 028 on passes the static check", async () => {
    expect(unliftedForcedWrites(await migrationFiles())).toEqual([]);
  });

  it("the check catches the pre-R5 028", () => {
    const files = [
      { name: "025_x.sql", sql: "CREATE TABLE monitor_managed_bot_versions (id int);\nALTER TABLE monitor_managed_bot_versions FORCE ROW LEVEL SECURITY;" },
      { name: "028_x.sql", sql: "UPDATE monitor_managed_bot_versions SET retired_at = now() WHERE status = 'RETIRED';" },
    ];
    expect(unliftedForcedWrites(files)).toHaveLength(1);
    files[1]!.sql = "ALTER TABLE monitor_managed_bot_versions NO FORCE ROW LEVEL SECURITY;\n" + files[1]!.sql +
      "\nALTER TABLE monitor_managed_bot_versions FORCE ROW LEVEL SECURITY;";
    expect(unliftedForcedWrites(files)).toEqual([]);
  });
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("all migrations from 001 as a NOBYPASSRLS owner", () => {
  const schema = "r5s_owner_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  let owner: Pool | undefined;

  afterAll(async () => {
    await owner?.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin.end(); }
  });

  it("applies 001..last with old managed-Bot data present before 028, and 028 backfills it", async () => {
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OWNER}') THEN
        CREATE ROLE ${OWNER} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
      END IF;
    END $$`);
    await admin.query(`ALTER ROLE ${OWNER} NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${OWNER}`);
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c role=${OWNER} -c search_path=${schema}`);
    owner = new Pool({ connectionString: url.toString(), max: 2 });
    const who = (await owner.query<{ super: boolean; bypass: boolean }>(
      "SELECT rolsuper AS super, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user")).rows[0];
    expect(who).toEqual({ super: false, bypass: false });

    const dir = await mkdtemp(join(tmpdir(), "r5s-owner-"));
    try {
      for (const f of (await readdir(MIGRATIONS)).filter(f => f < "028")) await cp(join(MIGRATIONS, f), join(dir, f));
      await applyMigrations(owner, dir);
    } finally { await rm(dir, { recursive: true, force: true }); }

    // Old data written by the app (app.org set), as an install from before 028 has it.
    const scope = { organizationId: randomUUID(), projectId: randomUUID(), userId: "me" };
    const bot = randomUUID();
    const db = new MonitorDatabase(owner);
    await db.transaction(scope, async tx => {
      const k = [scope.organizationId, scope.projectId, scope.userId];
      await tx.query("INSERT INTO organizations(id,name,slug) VALUES ($1,'o',$2)", [k[0], "o-" + k[0]]);
      await tx.query("INSERT INTO projects(id,organization_id,name) VALUES ($1,$2,'p')", [k[1], k[0]]);
      await tx.query("INSERT INTO project_memberships(organization_id,project_id,user_id,role) VALUES ($1,$2,$3,'MEMBER')", k);
      await tx.query(`INSERT INTO monitor_managed_bots(id,organization_id,project_id,user_id,capability,name,duty,status,idle_reclaim_minutes)
        VALUES ($4,$1,$2,$3,'order-export','订单导出','导出订单','ACTIVE',60)`, [...k, bot]);
      for (const [version, status] of [[1, "RETIRED"], [2, "ACTIVE"]] as const) {
        await tx.query(`INSERT INTO monitor_managed_bot_versions(organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status,promoted_at)
          VALUES ($1,$2,$3,$4,$5,$6,'{}','h',$7,now()-interval '1 hour')`, [...k, bot, version, "up-" + randomUUID(), status]);
      }
      await tx.query("UPDATE monitor_managed_bots SET active_version=2 WHERE id=$1", [bot]);
      await tx.query(`INSERT INTO monitor_managed_bot_samples(id,organization_id,project_id,user_id,managed_bot_id,kind,prompt,checks)
        VALUES ($5,$1,$2,$3,$4,'miss','导出','[]')`, [...k, bot, randomUUID()]);
    });

    // The rest, from 028 to the last file, as the same owner: no failure, and the backfill reached the old rows.
    const rest = await applyMigrations(owner);
    expect(rest.applied[0]).toBe("028_r3_gaps.sql");
    expect(rest.applied.at(-1)).toBe((await readdir(MIGRATIONS)).filter(f => f.endsWith(".sql")).sort().at(-1));
    const rows = await db.transaction(scope, async tx => ({
      retired: (await tx.query("SELECT version, retired_at IS NOT NULL AS retired FROM monitor_managed_bot_versions ORDER BY version")).rows,
      samples: (await tx.query("SELECT capability FROM monitor_managed_bot_samples")).rows,
    }));
    expect(rows.retired).toEqual([{ version: 1, retired: true }, { version: 2, retired: false }]);
    expect(rows.samples).toEqual([{ capability: "order-export" }]);
    // FORCE is back on after 028.
    const forced = await owner.query<{ relname: string; f: boolean }>(
      `SELECT relname, relforcerowsecurity AS f FROM pg_class WHERE relnamespace = $1::regnamespace
        AND relname IN ('monitor_managed_bots','monitor_managed_bot_versions','monitor_managed_bot_samples') ORDER BY relname`, [schema]);
    expect(forced.rows.every(r => r.f)).toBe(true);
  }, 60_000);

  it("PA-21: 061 backfills goals of old tasks as this owner; events and goals stay with their member, wakes with the project", async () => {
    const ledger = "pa21_owner_" + randomUUID().replaceAll("-", "");
    await admin.query(`CREATE SCHEMA ${ledger} AUTHORIZATION ${OWNER}`);
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c role=${OWNER} -c search_path=${ledger}`);
    const p = new Pool({ connectionString: url.toString(), max: 2 });
    const dir = await mkdtemp(join(tmpdir(), "pa21-owner-"));
    try {
      for (const f of (await readdir(MIGRATIONS)).filter(f => f < "061")) await cp(join(MIGRATIONS, f), join(dir, f));
      await applyMigrations(p, dir);
      const me = { organizationId: randomUUID(), projectId: randomUUID(), userId: "me" };
      const db = new MonitorDatabase(p);
      const oldTask = randomUUID();
      await db.transaction(me, async tx => {
        const k = [me.organizationId, me.projectId, me.userId];
        await tx.query("INSERT INTO organizations(id,name,slug) VALUES ($1,'o',$2)", [k[0], "o-" + k[0]]);
        await tx.query("INSERT INTO projects(id,organization_id,name) VALUES ($1,$2,'p')", [k[1], k[0]]);
        await tx.query("INSERT INTO project_memberships(organization_id,project_id,user_id,role) VALUES ($1,$2,$3,'MEMBER'),($1,$2,'you','MEMBER')", k);
        await tx.query(`INSERT INTO monitor_tasks(organization_id,project_id,user_id,id,request_id,request_digest,title,status)
          VALUES ($1,$2,$3,$4,'r','d','旧任务','DONE')`, [...k, oldTask]);
      });
      expect((await applyMigrations(p)).applied).toEqual(["061_work_ledger.sql"]);
      const mine = await db.transaction(me, async tx => ({
        goal: (await tx.query("SELECT t.goal_id FROM monitor_tasks t WHERE t.id=$1", [oldTask])).rows[0],
        events: (await tx.query("SELECT 1 FROM monitor_task_events")).rowCount,
      }));
      expect(mine).toEqual({ goal: { goal_id: oldTask }, events: 0 });
      // A change made by the app writes an event and a wake through RLS.
      await db.transaction(me, tx => tx.query("UPDATE monitor_tasks SET status='FAILED' WHERE id=$1", [oldTask]));
      const you = { ...me, userId: "you" };
      const seen = (scope: typeof me) => db.transaction(scope, async tx => ({
        events: (await tx.query("SELECT 1 FROM monitor_task_events")).rowCount,
        goals: (await tx.query("SELECT 1 FROM monitor_work_goals")).rowCount,
        wakes: (await tx.query("SELECT 1 FROM monitor_goal_wakes")).rowCount,
      }));
      expect(await seen(me)).toEqual({ events: 1, goals: 1, wakes: 1 });
      expect(await seen(you)).toEqual({ events: 0, goals: 0, wakes: 1 });
      expect(await seen({ ...me, projectId: randomUUID() })).toEqual({ events: 0, goals: 0, wakes: 0 });
    } finally {
      await p.end();
      await rm(dir, { recursive: true, force: true });
      await admin.query(`DROP SCHEMA IF EXISTS ${ledger} CASCADE`);
    }
  }, 60_000);
});
