import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadConfig } from "../config.ts";
import { createMonitorApp } from "../main.ts";
import { issueLaunchToken } from "../monitor/auth.ts";
import { localScope } from "../monitor/personal.ts";
import { seedLocalFixture } from "../monitor/seed.ts";
import { MonitorDatabase } from "../monitor/store/database.ts";
import { applyMigrations } from "../monitor/store/migrations.ts";
import { isDisposableTestDatabaseUrl } from "../monitor/test-database.ts";
import { migrateLegacyWork } from "./legacy-work.ts";
import { runStartupChecks } from "./startup-check.ts";

// R5 line S: PA-18 old tasks and old monitors, and the personal-mode write gate
// over every route the real app registers.
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const MIGRATIONS = resolve(import.meta.dirname, "../../migrations");
const scope = localScope("previous-demo");
const { organizationId: ORG, projectId: PROJECT, userId: USER } = scope;
const host = { host: "127.0.0.1:4170" };
const browser = { ...host, "sec-fetch-site": "same-origin" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("R5 line S with PostgreSQL", () => {
  const schema = "r5s_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const db = new MonitorDatabase(pool);
  const config = () => loadConfig({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: "4170", DATABASE_URL: databaseUrl!,
    MONITOR_LOCAL_PROFILE: "previous-demo" });
  const ids = { chat: randomUUID(), turn: randomUUID(), request: randomUUID(), rule: randomUUID(), collector: randomUUID(),
    laterRule: randomUUID() };
  let before: Awaited<ReturnType<typeof snapshot>>;
  let applied: string[] = [];

  beforeAll(async () => {
    // An install from before 045: old chat + goal run, and monitors that are running.
    const dir = await mkdtemp(join(tmpdir(), "r5s-mig-"));
    try {
      for (const f of (await readdir(MIGRATIONS)).filter(f => f < "045")) await cp(join(MIGRATIONS, f), join(dir, f));
      await pool.query("CREATE SCHEMA " + schema);
      await applyMigrations(pool, dir);
    } finally { await rm(dir, { recursive: true, force: true }); }
    await seedLocalFixture(pool);
    await db.transaction(scope, async tx => {
      const keys = [ORG, PROJECT, USER];
      await tx.query(`INSERT INTO monitor_chats(organization_id,project_id,user_id,id,title,bot_id,created_at,updated_at)
        VALUES ($1,$2,$3,$4,'目标核验 · 旧','openmausbot',now()-interval '2 days',now()-interval '2 days')`, [...keys, ids.chat]);
      await tx.query(`INSERT INTO monitor_chat_turns(organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,answer,status)
        VALUES ($1,$2,$3,$4,$5,$6,'d','目标核验 · 旧','已登记','READY')`, [...keys, ids.chat, ids.turn, randomUUID()]);
      await tx.query(`INSERT INTO monitor_goal_runs(organization_id,project_id,user_id,id,chat_id,target,bot_binding,bot_id,config_version,thread_id,upstream_status)
        VALUES ($1,$2,$3,$4,$5,'旧','openmausbot','old-bot','v1','th-old','RUNNING')`, [...keys, ids.turn, ids.chat]);
      await tx.query(`INSERT INTO monitor_requests(id,organization_id,project_id,submitted_by,title,description,status,created_at)
        VALUES ($1,$2,$3,$4,'旧需求','旧','READY',now()-interval '2 days')`, [ids.request, ORG, PROJECT, USER]);
      await tx.query(`INSERT INTO rules(id,organization_id,project_id,name,created_by,owner_user_id,created_at)
        VALUES ($1,$2,$3,'旧规则',$4,$4,now()-interval '2 days')`, [ids.rule, ORG, PROJECT, USER]);
      await tx.query(`INSERT INTO collectors(id,organization_id,project_id,name,source_type,created_by,owner_user_id,created_at)
        VALUES ($1,$2,$3,'旧采集器','fixture',$4,$4,now()-interval '2 days')`, [ids.collector, ORG, PROJECT, USER]);
      // 027 marked chats that existed when it ran; this chat was written later by the old client.
      await tx.query(`INSERT INTO monitor_chats(organization_id,project_id,user_id,id,title,kind,created_at)
        VALUES ($1,$2,$3,$4,'主会话','main',now()-interval '1 day')`, [...keys, randomUUID()]);
      await tx.query(`INSERT INTO rules(id,organization_id,project_id,name,created_by,created_at) VALUES ($1,$2,$3,'新规则',$4,now())`,
        [ids.laterRule, ORG, PROJECT, USER]);
    });
    // Final verify P2-7: 045 and every later migration land here, not in the first test. Applying ~20 migrations
    // took over vitest's 5 s test timeout under a full parallel run; the timed-out test went on applying them while
    // the next tests ran on a schema without 045 yet ("column g.legacy_at does not exist").
    before = await snapshot();
    applied = (await applyMigrations(pool)).applied;
  }, 120_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await db.close(); }
  });

  const snapshot = () => db.transaction(scope, async tx => ({
    monitors: (await tx.query(`SELECT r.status, r.updated_at, r.owner_user_id, r.approved_version FROM rules r WHERE id=$1
      UNION ALL SELECT c.status, c.updated_at, c.owner_user_id, c.approved_version FROM collectors c WHERE id=$2
      UNION ALL SELECT q.status, q.updated_at, q.submitted_by, q.version FROM monitor_requests q WHERE id=$3`,
      [ids.rule, ids.collector, ids.request])).rows,
    goal: (await tx.query("SELECT upstream_status, answer, revision, stopped_at FROM monitor_goal_runs WHERE id=$1", [ids.turn])).rows,
    rights: (await tx.query(`SELECT (SELECT count(*)::int FROM monitor_grants) AS grants,
      (SELECT count(*)::int FROM monitor_task_monitors) AS links`)).rows,
  }));

  it("045 plus the start-up move: old tasks and monitors become legacy, idempotent, nothing else changes", async () => {
    // 045 and every later migration (048 ...) landed on the pre-045 install (beforeAll).
    const rest = (await readdir(MIGRATIONS)).filter(f => /^\d{3,}_[a-z0-9_]+\.sql$/.test(f) && f >= "045").sort();
    expect(rest[0]).toBe("045_legacy_work.sql");
    expect(applied).toEqual(rest);
    const first = await db.transaction(scope, migrateLegacyWork);
    expect(first.sessions.marked).toBe(1);
    expect(first.goalRuns).toEqual({ marked: 1, legacy: 1 });
    expect(first.monitors).toEqual({ requests: { marked: 1, legacy: 1 }, rules: { marked: 1, legacy: 1 }, collectors: { marked: 1, legacy: 1 } });
    // Repeatable: a second (or third) start moves nothing more.
    const again = await db.transaction(scope, migrateLegacyWork);
    expect(again.goalRuns.marked + again.sessions.marked + Object.values(again.monitors).reduce((n, m) => n + m.marked, 0)).toBe(0);
    // Monitors keep running as they were (status, approval, recipient, updated_at), no link, no grant.
    expect(await snapshot()).toEqual(before);
    const later = await db.transaction(scope, tx => tx.query("SELECT legacy_at FROM rules WHERE id=$1", [ids.laterRule]));
    expect(later.rows[0]?.legacy_at).toBeNull();
    // The label is one-way and a legacy goal run is frozen.
    await expect(db.transaction(scope, tx => tx.query("UPDATE rules SET legacy_at=NULL WHERE id=$1", [ids.rule]))).rejects.toThrow(/stays legacy/);
    await expect(db.transaction(scope, tx => tx.query("UPDATE monitor_goal_runs SET upstream_status='DONE' WHERE id=$1", [ids.turn])))
      .rejects.toThrow(/read-only/);
    // The monitors still change state normally (they keep running).
    await db.transaction(scope, tx => tx.query("UPDATE rules SET updated_at=now() WHERE id=$1", [ids.rule]));
  }, 30_000);

  it("every entry point moves it in: the app start (npm start / worker) runs it, and the worker's start-up check reports it", async () => {
    const app = await createMonitorApp({ config: config(), database: db });
    try {
      const report = (await runStartupChecks(db, [scope]))[0]!;
      expect(report.legacy).toMatchObject({ totals: { goalRuns: 1, monitors: { requests: 1, rules: 1, collectors: 1 } },
        lastRun: { result: { goalRuns: { marked: 0, legacy: 1 } } } });
      // Read-only listing: the old task sits with its legacy chat in the sub-session list.
      const csrf = (await app.inject({ method: "GET", url: "/api/monitor/session", headers: browser })).json().csrfToken as string;
      // Retest P1-D: reads need the owner's browser cookie too.
      const claim = await app.inject({ method: "POST", url: "/api/monitor/session/claim", headers: { ...browser, "x-csrf-token": csrf },
        payload: { token: issueLaunchToken(app) } });
      const cookie = String(claim.headers["set-cookie"]).split(";")[0]!;
      const sessions = (await app.inject({ method: "GET", url: "/api/monitor/sessions", headers: { ...browser, cookie } })).json();
      expect(sessions.items.map((s: { id: string }) => s.id)).toContain(ids.chat);
      const legacy = (await app.inject({ method: "GET", url: "/api/monitor/legacy", headers: { ...browser, cookie } })).json();
      expect(legacy.goalRuns).toEqual([expect.objectContaining({ id: ids.turn, chatId: ids.chat, status: "RUNNING", readOnly: true })]);
      expect(legacy.monitors.rules).toEqual([{ id: ids.rule, title: "旧规则", status: "DRAFT", label: "旧监控" }]);
      // Even from the owner's browser, the old assistant is never refreshed or stopped again.
      for (const [suffix, payload] of [["refresh", {}], ["stop", { version: 1 }]] as const) {
        const res = await app.inject({ method: "POST", url: `/api/monitor/chats/goals/${ids.turn}/${suffix}`,
          headers: { ...browser, cookie, "x-csrf-token": csrf }, payload });
        expect(res.statusCode, suffix).toBe(403);
        expect(res.body, suffix).toMatch(/只读/);
      }
    } finally { await app.close(); }
  }, 30_000);

  it("personal mode: every write route of the real app is refused without the browser cookie and reachable with it", async () => {
    // Every write route the app registers (the same onRoute hook the strict-schema test uses).
    const writes: { method: string; url: string }[] = [];
    const app = await createMonitorApp({ config: config(), database: db, onRouteSchema: route => {
      const [methods, url] = route.split(" ") as [string, string];
      for (const method of methods.split(",")) if (!["GET", "HEAD", "OPTIONS"].includes(method)) writes.push({ method, url });
    } });
    try {
      await app.ready();
      expect(writes.length).toBeGreaterThan(40);
      // The routes the review named are among them.
      for (const named of ["/api/monitor/requests/:id/strategy/actions", "/api/monitor/events/:id/actions", "/api/monitor/tasks/:id/commands",
        "/api/monitor/chats/messages", "/api/monitor/chats/bots", "/api/monitor/reminders/links", "/api/monitor/combinations/:id/actions",
        // R5 merge: line E (PA-17 grants, task-linked requests) and line U (first-use main Bot) write routes.
        "/api/monitor/rules/:id/field-remap-grants", "/api/monitor/field-remap-grants/:id/revoke", "/api/monitor/requests",
        "/api/monitor/chats/bots/main"])
        expect(writes.map(w => w.url)).toContain(named);
      expect(writes.some(w => w.url.startsWith("/api/monitor/memory/"))).toBe(true);
      // The one exception: a source push that carries its own Bearer credential reaches its route (which then checks it).
      const push = await app.inject({ method: "POST", url: "/api/monitor/sources/00000000-0000-4000-8000-000000000009/events",
        headers: { ...host, authorization: "Bearer wrong" }, payload: {} });
      expect(push.json().error?.code).not.toBe("LOCAL_CONFIRM_REQUIRED");
      expect(push.json().error?.code).not.toBe("CSRF_REJECTED");
      const csrf = (await app.inject({ method: "GET", url: "/api/monitor/session", headers: browser })).json().csrfToken as string;
      const fill = (url: string) => url.replace(/:[A-Za-z]+/g, "00000000-0000-4000-8000-000000000009");
      const refused: string[] = [];
      for (const w of writes) {
        if (w.url === "/api/monitor/session/claim") continue;
        const res = await app.inject({ method: w.method as "POST", url: fill(w.url), headers: { ...browser, "x-csrf-token": csrf }, payload: {} });
        if (res.statusCode === 403 && res.json().error?.code === "LOCAL_CONFIRM_REQUIRED") refused.push(w.method + " " + w.url);
      }
      expect(refused.sort()).toEqual(writes.filter(w => w.url !== "/api/monitor/session/claim").map(w => w.method + " " + w.url).sort());
      // The page that claimed the cookie passes the gate on every one (the route then answers on its own: 2xx/4xx, never the gate).
      const claim = await app.inject({ method: "POST", url: "/api/monitor/session/claim", headers: { ...browser, "x-csrf-token": csrf },
        payload: { token: issueLaunchToken(app) } });
      const cookie = String(claim.headers["set-cookie"]).split(";")[0]!;
      for (const w of writes) {
        if (w.url === "/api/monitor/session/claim") continue;
        const res = await app.inject({ method: w.method as "POST", url: fill(w.url), headers: { ...browser, cookie, "x-csrf-token": csrf }, payload: {} });
        const code = res.statusCode === 403 ? res.json().error?.code : undefined;
        expect(code, w.method + " " + w.url).not.toBe("LOCAL_CONFIRM_REQUIRED");
        expect(code, w.method + " " + w.url).not.toBe("CSRF_REJECTED");
      }
    } finally { await app.close(); }
  }, 60_000);

  // Last: it removes the main session.
  it("R6 P2-8: without a main session, a monitor made after the upgrade (on the 监控 page) is not labelled 旧监控 at the next start", async () => {
    const fresh = randomUUID();
    await db.transaction(scope, async tx => {
      await tx.query("DELETE FROM monitor_chat_pins WHERE chat_id IN (SELECT id FROM monitor_chats WHERE kind='main')");
      await tx.query("UPDATE monitor_chats SET kind='sub' WHERE kind='main'");
      await tx.query(`INSERT INTO rules(id,organization_id,project_id,name,created_by,created_at) VALUES ($1,$2,$3,'监控页新建',$4,now())`, [fresh, ORG, PROJECT, USER]);
    });
    expect((await db.transaction(scope, tx => tx.query<{ n: number }>("SELECT count(*)::int AS n FROM monitor_chats WHERE kind='main'"))).rows[0]!.n).toBe(0);
    await db.transaction(scope, migrateLegacyWork);
    expect((await db.transaction(scope, tx => tx.query("SELECT legacy_at FROM rules WHERE id=$1", [fresh]))).rows[0]?.legacy_at).toBeNull();
    // The old rule from before the upgrade stays labelled.
    expect((await db.transaction(scope, tx => tx.query("SELECT legacy_at FROM rules WHERE id=$1", [ids.rule]))).rows[0]?.legacy_at).not.toBeNull();
  }, 30_000);
});

