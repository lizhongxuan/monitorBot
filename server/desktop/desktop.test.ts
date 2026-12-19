import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppConfig } from "../config.ts";
import { createMonitorApp } from "../main.ts";
import { seedLocalFixture } from "../monitor/seed.ts";
import { MonitorDatabase } from "../monitor/store/database.ts";
import { applyMigrations, verifyMigrations } from "../monitor/store/migrations.ts";
import { isDisposableTestDatabaseUrl } from "../monitor/test-database.ts";
import { agentOptions, installAgent, plist, plistPath, uninstallAgent, type Launchctl } from "./launch-agent.ts";
import { acquireLock, checkBrowserPort, checkDisk, ensurePostgres, EXIT, LauncherError, readLock, releaseLock, start, upgrade } from "./launcher.ts";
import { markLegacySessions } from "./legacy-sessions.ts";
import { registerStartupCheck, runStartupChecks } from "./startup-check.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };
const worker = { organizationId: ORG, projectId: PROJECT, userId: "system:monitor-worker" };
const MIGRATIONS = resolve(import.meta.dirname, "../../migrations");
const LAUNCHER = resolve(import.meta.dirname, "launcher.ts");
const withSchema = (schema: string) => databaseUrl + (databaseUrl!.includes("?") ? "&" : "?") + "options=" + encodeURIComponent("-c search_path=" + schema);

async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "exit");
  return child.pid!;
}

describe("PA-18 single instance lock", () => {
  it("lets one launcher in, reports the live holder to the next, and replaces a stale lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pa18-lock-"));
    const lock = join(dir, "launcher.lock");
    try {
      expect(await acquireLock(lock, { pid: process.pid, startedAt: "a", url: "http://127.0.0.1:1/" })).toEqual({ ok: true });
      const second = await acquireLock(lock, { pid: process.pid + 100_000, startedAt: "b" });
      expect(second).toMatchObject({ ok: false, holder: { pid: process.pid, url: "http://127.0.0.1:1/" } });
      // Someone else's lock is never released by us.
      await releaseLock(lock, process.pid + 100_000);
      expect((await readLock(lock))?.pid).toBe(process.pid);
      await releaseLock(lock);
      expect(await readLock(lock)).toBeUndefined();
      // kill -9 / power loss leaves a lock whose pid is gone.
      const dead = await deadPid();
      await writeFile(lock, JSON.stringify({ pid: dead, startedAt: "old" }));
      expect(await acquireLock(lock, { pid: process.pid, startedAt: "c" })).toEqual({ ok: true });
      expect((await readLock(lock))?.startedAt).toBe("c");
      // Retest G2 P1-16: after a power loss the pid now belongs to an unrelated live process: still a stale lock.
      await releaseLock(lock);
      const { spawn, spawnSync } = await import("node:child_process");
      // shortcut: needs ps (a sandboxed test shell cannot run it; the launcher then keeps the old pid-only check).
      if (spawnSync("ps", ["-p", String(process.pid)]).status !== 0) return;
      const other = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
      try {
        await writeFile(lock, JSON.stringify({ pid: other.pid, startedAt: "reused" }));
        expect(await acquireLock(lock, { pid: process.pid, startedAt: "d" })).toEqual({ ok: true });
        expect(other.exitCode).toBeNull();
      } finally { other.kill("SIGKILL"); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("P2-9: a PORT the browser blocks (4190) is refused at once with a plain message, before anything starts", async () => {
    for (const port of [4190, 6000, 6667, 10080]) {
      const error = (() => { try { checkBrowserPort(port); } catch (e) { return e as LauncherError; } })();
      expect(error, String(port)).toBeInstanceOf(LauncherError);
      expect(error!.code).toBe("PORT_BLOCKED");
      expect(error!.exitCode).toBe(EXIT.CONFIG);
      expect(error!.message).toContain(`端口 ${port} 被浏览器禁用`);
    }
    for (const port of [4170, 4192, 28799, 5173]) expect(() => checkBrowserPort(port)).not.toThrow();
    // The whole launcher: exit 78 within a moment, no lock and no log folder left behind.
    const home = await mkdtemp(join(tmpdir(), "pa18-port-"));
    try {
      const started = Date.now();
      const code = await start({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: "4190", DATABASE_URL: "postgres://nobody@127.0.0.1:9/none",
        MONITOR_HOME: join(home, "state"), MONITOR_OPEN_BROWSER: "0" });
      expect(code).toBe(EXIT.CONFIG);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await readdir(home)).toEqual([]);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it("refuses to start on a full disk with a plain message and touches nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pa18-disk-"));
    try {
      const error = await checkDisk([dir], Number.MAX_SAFE_INTEGER).catch(e => e);
      expect(error).toBeInstanceOf(LauncherError);
      expect(error.code).toBe("DISK_FULL");
      expect(error.message).toMatch(/磁盘空间不足.*清理空间后重新打开/);
      expect(await readdir(dir)).toEqual([]);
      await expect(checkDisk([dir], 1)).resolves.toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("PA-18 LaunchAgent", () => {
  it("writes a valid user plist that starts at login and restarts only after a crash", async () => {
    const o = agentOptions({ label: "com.monitorbot.pa18-test", dir: "/tmp/x", env: { MONITOR_HOME: "/tmp/pa18-home" } });
    const text = plist(o);
    expect(text).toContain("<key>RunAtLoad</key><true/>");
    expect(text).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key><false\/>/);
    expect(text).toContain("<key>MONITOR_OPEN_BROWSER</key><string>0</string>");
    expect(text).toContain(join(o.repo, "server", "desktop", "launcher.ts"));
    expect(() => agentOptions({ label: "../evil" })).toThrow();
    expect(() => agentOptions({ label: "a b" })).toThrow();
  });

  it("installs into the given folder, loads through launchctl, and uninstalls without leftovers (twice is fine)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pa18-agents-"));
    const home = await mkdtemp(join(tmpdir(), "pa18-home-"));
    const calls: string[][] = [];
    const run: Launchctl = async args => { calls.push(args); return { ok: args[0] === "bootstrap", output: "" }; };
    try {
      const o = agentOptions({ label: "com.monitorbot.pa18-" + randomUUID().slice(0, 8), dir, env: { MONITOR_HOME: home } });
      const out = await installAgent(o, { run });
      expect(out).toEqual({ file: plistPath(o), loaded: true });
      if (process.platform === "darwin") execFileSync("plutil", ["-lint", out.file]);
      expect(calls).toEqual([["bootout", `gui/${o.uid}/${o.label}`], ["bootstrap", `gui/${o.uid}`, out.file]]);
      await uninstallAgent(o, { run });
      await uninstallAgent(o, { run });
      expect(await readdir(dir)).toEqual([]);
      expect(calls.filter(c => c[0] === "bootout")).toHaveLength(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });
});

// Real launchd, opt-in (MONITOR_TEST_LAUNCHD=1): the generated plist under a
// temporary label and folder, pointing at a stand-in launcher that crashes once
// and then quits cleanly. Proves login start, restart after a crash, no restart
// after a clean quit, and a clean bootout. ~/Library/LaunchAgents is not used.
describe.skipIf(process.env.MONITOR_TEST_LAUNCHD !== "1" || process.platform !== "darwin")("PA-18 LaunchAgent under launchd", () => {
  it("runs at load, restarts after exit 1, stays down after exit 0, and uninstalls cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pa18-launchd-"));
    const repo = join(dir, "repo");
    const runs = join(dir, "runs.txt");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(repo, "server", "desktop"), { recursive: true });
    await writeFile(join(repo, "package.json"), '{"type":"module"}');
    await writeFile(join(repo, "server", "desktop", "launcher.ts"),
      `import { appendFileSync, readFileSync } from "node:fs";\n` +
      `const n = (() => { try { return readFileSync(${JSON.stringify(runs)}, "utf8").split("\\n").filter(Boolean).length; } catch { return 0; } })();\n` +
      `appendFileSync(${JSON.stringify(runs)}, process.argv.at(-1) + " " + process.env.MONITOR_OPEN_BROWSER + "\\n");\n` +
      `process.exitCode = n === 0 ? 1 : 0;\n`);
    const o = { ...agentOptions({ label: "com.monitorbot.pa18-" + randomUUID().slice(0, 8), dir: join(dir, "agents"), env: { MONITOR_HOME: join(dir, "home") } }), repo };
    try {
      await installAgent(o);
      const lines = async () => (await readFile(runs, "utf8").catch(() => "")).split("\n").filter(Boolean);
      for (let i = 0; i < 300 && (await lines()).length < 2; i++) await new Promise(r => setTimeout(r, 100));
      expect(await lines()).toEqual(["start 0", "start 0"]);
      await new Promise(r => setTimeout(r, 12_000));
      expect(await lines()).toHaveLength(2);
    } finally {
      await uninstallAgent(o);
      expect(await readdir(join(dir, "agents"))).toEqual([]);
      expect(() => execFileSync("launchctl", ["print", `gui/${o.uid}/${o.label}`], { stdio: "ignore" })).toThrow();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// Needs PostgreSQL 18 binaries: MONITOR_TEST_PG_BIN=<folder with initdb and pg_ctl>.
// It creates and removes its own cluster on a free port; it never touches another one.
describe.skipIf(!process.env.MONITOR_TEST_PG_BIN)("PA-18 starts a stopped local PostgreSQL", () => {
  it("connects when up, starts the configured data folder when down, and says what is wrong otherwise", async () => {
    const bin = process.env.MONITOR_TEST_PG_BIN!;
    const dir = await mkdtemp(join(tmpdir(), "pa18-pg-"));
    const data = join(dir, "data");
    const probe = (await import("node:net")).createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = (probe.address() as { port: number }).port;
    await new Promise(r => probe.close(r));
    const url = `postgres://pa18@127.0.0.1:${port}/postgres`;
    try {
      execFileSync(join(bin, "initdb"), ["-D", data, "-U", "pa18", "--auth=trust", "-E", "UTF8", "--no-instructions"], { stdio: "ignore" });
      const down = await ensurePostgres({ databaseUrl: url }, {}, dir).catch(e => e);
      expect(down).toBeInstanceOf(LauncherError);
      expect(down.message).toMatch(/连不上本机数据库.*MONITOR_PG_DATA/);
      expect(await ensurePostgres({ databaseUrl: url }, { MONITOR_PG_DATA: data, MONITOR_PG_BIN: bin }, dir)).toEqual({ started: true });
      expect(await ensurePostgres({ databaseUrl: url }, { MONITOR_PG_DATA: data, MONITOR_PG_BIN: bin }, dir)).toEqual({ started: false });
    } finally {
      try { execFileSync(join(bin, "pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"], { stdio: "ignore" }); } catch { /* not running */ }
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("PA-18 with PostgreSQL", () => {
  const schema = "pa18_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("detects an uninitialized database and a missing update even when the latest version is present", async () => {
    const isolated = "startup_" + randomUUID().replaceAll("-", "");
    const p = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + isolated });
    try {
      await p.query("CREATE SCHEMA " + isolated);
      await expect(verifyMigrations(p)).rejects.toThrow("npm run db:migrate");
      await p.query(`CREATE TABLE schema_migrations AS SELECT * FROM ${schema}.schema_migrations
        WHERE version <> '091_delivery_snapshots.sql'`);
      await expect(verifyMigrations(p)).rejects.toThrow("091_delivery_snapshots.sql");
      await expect(verifyMigrations(pool)).resolves.toBeUndefined();
    } finally {
      await p.end();
      await pool.query("DROP SCHEMA IF EXISTS " + isolated + " CASCADE");
    }
  });

  it("027 turns old chats into read-only legacy sub sessions; reading works, writing and old cards do not, nothing gains rights", async () => {
    const legacy = "pa18_mig_" + randomUUID().replaceAll("-", "");
    const dir = await mkdtemp(join(tmpdir(), "pa18-mig-"));
    for (const f of (await readdir(MIGRATIONS)).filter(f => f < "027")) await cp(join(MIGRATIONS, f), join(dir, f));
    const p = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + legacy });
    const db = new MonitorDatabase(p);
    let app: Awaited<ReturnType<typeof createMonitorApp>> | undefined;
    try {
      await p.query("CREATE SCHEMA " + legacy);
      await applyMigrations(p, dir);
      await seedLocalFixture(p);
      const old = [randomUUID(), randomUUID()];
      await db.transaction(user, async tx => {
        await tx.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile)
          VALUES ($1,$2,$3,'http://127.0.0.1:9','old',$4)`, [ORG, PROJECT, USER, JSON.stringify({ id: "old", name: "旧助手" })]);
        for (const id of old) {
          await tx.query(`INSERT INTO monitor_chats(organization_id,project_id,user_id,id,title,bot_id,thread_id)
            VALUES ($1,$2,$3,$4,'旧对话','native:http://127.0.0.1:9/bots/old',$5)`, [ORG, PROJECT, USER, id, "th-" + id]);
          await tx.query(`INSERT INTO monitor_chat_turns(organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,answer,status)
            VALUES ($1,$2,$3,$4,$5,$6,'d','你好','旧回答','WAITING_APPROVAL')`, [ORG, PROJECT, USER, id, randomUUID(), randomUUID()]);
        }
      });
      const rights = async () => (await db.transaction(user, tx => tx.query<{ bots: number; grants: number }>(
        `SELECT (SELECT count(*)::int FROM monitor_native_bots) AS bots, (SELECT count(*)::int FROM monitor_grants) AS grants`))).rows[0];
      const before = await rights();

      // Every migration from 027 on applies (later lines added 028-037).
      expect((await applyMigrations(p)).applied).toEqual((await readdir(MIGRATIONS)).filter(f => f >= "027" && f.endsWith(".sql")).sort());
      // Re-running the upgrade is a no-op.
      expect((await applyMigrations(p)).applied).toEqual([]);
      const rows = await db.transaction(user, tx => tx.query<{ kind: string; legacy: boolean; turns: number }>(
        `SELECT kind, legacy_at IS NOT NULL AS legacy, (SELECT count(*)::int FROM monitor_chat_turns t WHERE t.chat_id=c.id) AS turns FROM monitor_chats c`));
      expect(rows.rows).toEqual([{ kind: "sub", legacy: true, turns: 1 }, { kind: "sub", legacy: true, turns: 1 }]);

      const config: AppConfig = {
        nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
        sessionSecret: "pa18-test-only-session-secret-12345678901234567890",
        botApiRateLimit: 100, botApiRateWindowMs: 60_000, localTaskOrigin: "http://127.0.0.1:9",
      };
      app = await createMonitorApp({ database: db, webRoot: "/nonexistent", config });
      const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: USER } });
      const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": login.json().csrfToken as string };
      const api = (method: "GET" | "POST", url: string, payload?: object) =>
        app!.inject({ method, url: "/api/monitor" + url, headers, ...(payload ? { payload } : {}) });

      const read = await api("GET", "/chats/" + old[0]);
      expect(read.statusCode).toBe(200);
      expect(JSON.stringify(read.json())).toContain("旧回答");
      const sessions = (await api("GET", "/sessions")).json();
      expect(sessions.items.map((s: { id: string }) => s.id).sort()).toEqual([...old].sort());

      const send = await api("POST", "/chats/messages", { requestId: "pa18-" + randomUUID(), chatId: old[0], message: "继续" });
      expect(send.statusCode).toBe(403);
      expect(send.body).toContain("旧版的对话，只读");
      const respond = await api("POST", `/chats/${old[1]}/respond`, { actionId: "a".repeat(64), behavior: "allow" });
      expect(respond.statusCode).toBe(403);
      const refresh = await api("POST", `/chats/${old[1]}/refresh`);
      expect(refresh.statusCode).toBe(200);

      // The database holds the line too, whoever writes.
      await expect(db.transaction(user, tx => tx.query(`INSERT INTO monitor_chat_turns(organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status)
        VALUES ($1,$2,$3,$4,$5,$6,'d','x','READY')`, [ORG, PROJECT, USER, old[0], randomUUID(), randomUUID()]))).rejects.toThrow(/read-only/);
      await expect(db.transaction(user, tx => tx.query("UPDATE monitor_chats SET legacy_at=NULL WHERE id=$1", [old[0]]))).rejects.toThrow(/read-only/);
      await expect(db.transaction(user, tx => tx.query("UPDATE monitor_chats SET kind='main' WHERE id=$1", [old[0]]))).rejects.toThrow(/legacy_shape/);
      expect(await rights()).toEqual(before);

      // Repeatable: a chat an old client wrote before the main session existed
      // is marked on the next start; one made after it is not; a rerun marks nothing.
      await db.transaction(user, tx => tx.query(`INSERT INTO monitor_chats(organization_id,project_id,user_id,id,title,created_at)
        VALUES ($1,$2,$3,$4,'旧客户端后写的',clock_timestamp()-interval '1 minute')`, [ORG, PROJECT, USER, randomUUID()]));
      expect((await api("POST", "/sessions/main", {})).statusCode).toBe(200);
      const fresh = randomUUID();
      await db.transaction(user, tx => tx.query(`INSERT INTO monitor_chats(organization_id,project_id,user_id,id,title) VALUES ($1,$2,$3,$4,'新的')`, [ORG, PROJECT, USER, fresh]));
      expect(await db.transaction(user, markLegacySessions)).toEqual({ marked: 1, legacy: 3 });
      expect(await db.transaction(user, markLegacySessions)).toEqual({ marked: 0, legacy: 3 });
      const freshRow = await db.transaction(user, tx => tx.query("SELECT legacy_at FROM monitor_chats WHERE id=$1", [fresh]));
      expect(freshRow.rows[0]!.legacy_at).toBeNull();
      expect(await rights()).toEqual(before);
    } finally {
      if (app) await app.close();
      await p.query("DROP SCHEMA IF EXISTS " + legacy + " CASCADE");
      await p.end();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("an upgrade killed half-way (kill -9) or failing leaves the old schema, says so, and the next start finishes it", async () => {
    const target = "pa18_up_" + randomUUID().replaceAll("-", "");
    const dir = await mkdtemp(join(tmpdir(), "pa18-up-"));
    const state = join(dir, "upgrade.json");
    const migrations = join(dir, "migrations");
    await cp(MIGRATIONS, migrations, { recursive: true });
    const p = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + target });
    const url = withSchema(target);
    try {
      await p.query("CREATE SCHEMA " + target);
      const half = join(migrations, "999_pa18_interrupt.sql");
      await writeFile(half, "CREATE TABLE pa18_half (id int);\nSELECT pg_sleep(4);\n");
      const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e",
        `const { upgrade } = await import(${JSON.stringify(LAUNCHER)}); await upgrade({ databaseUrl: process.env.U }, process.env.S, process.env.D);`],
        { env: { ...process.env, U: url, S: state, D: migrations }, stdio: "ignore" });
      // Kill once the half migration is running (its sleep is in progress).
      for (let i = 0; i < 200; i++) {
        expect(child.exitCode).toBeNull();
        const busy = await p.query("SELECT 1 FROM pg_stat_activity WHERE query LIKE '%pg_sleep(4)%' AND pid <> pg_backend_pid()");
        if (busy.rowCount) break;
        await new Promise(r => setTimeout(r, 100));
      }
      child.kill("SIGKILL");
      await once(child, "exit");
      expect(JSON.parse(await readFile(state, "utf8")).status).toBe("running");

      // A broken migration reports plainly and rolls back too.
      await writeFile(half, "CREATE TABLE pa18_half (id int);\nSELECT * FROM pa18_missing_table;\n");
      const failed = await upgrade({ databaseUrl: url }, state, migrations).catch(e => e);
      expect(failed).toBeInstanceOf(LauncherError);
      expect(failed.code).toBe("UPGRADE_FAILED");
      expect(failed.message).toMatch(/升级没有完成.*仍是升级前的状态/);
      expect(JSON.parse(await readFile(state, "utf8")).status).toBe("failed");
      expect((await p.query("SELECT to_regclass('pa18_half') AS t, to_regclass('schema_migrations') AS m")).rows[0]).toEqual({ t: null, m: null });

      await writeFile(half, "CREATE TABLE pa18_half (id int);\n");
      const done = await upgrade({ databaseUrl: url }, state, migrations);
      expect(done.recoveredFromInterrupt).toBe(true);
      expect(done.applied).toContain("027_legacy_sessions.sql");
      expect(done.applied.at(-1)).toBe("999_pa18_interrupt.sql");
      expect(JSON.parse(await readFile(state, "utf8")).status).toBe("done");
      const again = await upgrade({ databaseUrl: url }, state, migrations);
      expect(again).toMatchObject({ applied: [], recoveredFromInterrupt: false });
    } finally {
      await p.query("DROP SCHEMA IF EXISTS " + target + " CASCADE");
      await p.end();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("the startup check reports orphaned and still-held jobs and cursors, records an audit entry, and runs registered checks", async () => {
    const insert = (kind: string, status: string, lease: string | null) => database.transaction(worker, tx => tx.query(
      `INSERT INTO jobs(id,organization_id,project_id,kind,aggregate_type,status,lease_owner,lease_token,lease_until)
       VALUES ($1,$2,$3,$4,'test',$5,$6,$7,${lease ? `now() + interval '${lease}'` : "NULL"})`,
      [randomUUID(), ORG, PROJECT, kind, status, lease ? "old-worker" : null, lease ? randomUUID() : null]));
    await insert("task.dispatch", "RUNNING", "-1 minute");
    await insert("task.dispatch", "SUBMITTING", "1 minute");
    await insert("collector.poll", "RUNNING", "-5 seconds");
    await insert("task.dispatch", "SUBMIT_UNKNOWN", null);
    const seen: string[] = [];
    registerStartupCheck({ name: "pa18-test-pending", async run(tx) { seen.push(tx.scope.userId); return { pending: 0 }; } });
    registerStartupCheck({ name: "pa18-test-broken", async run(tx) { await tx.query("SELECT * FROM pa18_no_such_table"); return {}; } });
    expect(() => registerStartupCheck({ name: "jobs", run: async () => ({}) })).toThrow();
    const [report] = await runStartupChecks(database, [worker]);
    expect(report!.jobs).toEqual({ tasks: { orphaned: 1, held: 1, unknown: 1 }, monitoring: { orphaned: 1, held: 0, unknown: 0 } });
    expect(report!.cursors).toMatchObject({ count: 0, failing: 0 });
    // R4 integration: line B2's reminder states are read at start (no error means 037 is wired in).
    expect(report!.reminders).toEqual({ generated: 0, shown: 0, read: 0, failedShows: 0, unknown: 0, interrupted: 0 });
    // PA-21: both ledger triggers are present and enabled.
    expect(report!.ledger).toEqual({ triggers: "ok", pending: 0 });
    expect(report!["pa18-test-pending"]).toEqual({ pending: 0 });
    expect(report!["pa18-test-broken"]).toHaveProperty("error");
    expect(seen).toEqual([worker.userId]);
    const audit = await database.transaction(worker, tx => tx.query<{ details: Record<string, unknown> }>(
      "SELECT details FROM audit_log WHERE action='worker.startup.check' ORDER BY occurred_at DESC LIMIT 1"));
    expect(audit.rows[0]!.details.jobs).toEqual(report!.jobs);
    // The check only reads: nothing changed hands.
    const jobs = await database.transaction(worker, tx => tx.query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE lease_owner='old-worker'"));
    expect(jobs.rows[0]!.n).toBe(3);
  });
});
