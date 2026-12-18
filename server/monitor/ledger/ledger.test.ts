import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { acceptTask, commandTask, createGoal, taskChanges } from "../tasks.ts";
import { generateTaskResultReminders, listReminders } from "../local-reminders.ts";
import { flagStale, goalReminder, ledgerPass, settleDueGoals, settleGoal } from "./settle.ts";
import { getGoal, goalEvents, goalTitle, listGoals, stopGoal } from "./goals.ts";
import { parseReport, recordReport } from "./report.ts";
import { requestConfirmation } from "../authorization.ts";
import { shortDetail } from "../managed-bots/runner.ts";
import { UNISOLATED } from "../managed-bots/acceptance.ts";

// PA-21 L0+L1+L3: migration 061, the ledger trigger, goals on every accepted
// task, settling with an injected clock (never a sleep), stop, and the merged reminder.
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };
const project = { ...user, userId: "system:monitor-worker" };
const MIGRATIONS = resolve(import.meta.dirname, "../../../migrations");
const later = (s = 11) => new Date(Date.now() + s * 1_000);

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("PA-21 work ledger", () => {
  const schema = "pa21_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema, max: 6 });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>, scope = user) => database.transaction(scope, work);
  const accept = (message: string, goal?: string) => tx(t => acceptTask(t, { requestId: randomUUID(), message }, null, goal)).then(r => r.task);
  const handOver = async (n: number) => {
    const requestId = randomUUID();
    return tx(async t => {
      const goal = await createGoal(t, { requestId, title: `${n} 件事`, chatId: null });
      const ids: string[] = [];
      for (let i = 0; i < n; i++) ids.push((await acceptTask(t, { requestId: `${requestId}:t${i + 1}`, message: `第 ${i + 1} 件` }, null, goal)).task.id);
      return { goal, ids };
    });
  };
  const setStatus = (id: string, status: string, extra = "") =>
    tx(t => t.query(`UPDATE monitor_tasks SET status=$2${extra} WHERE id=$1`, [id, status]));
  const events = (taskId: string) => tx(t => t.query<{ from_status: string | null; to_status: string }>(
    "SELECT from_status,to_status FROM monitor_task_events WHERE task_id=$1 ORDER BY xid,id", [taskId])).then(r => r.rows);
  const goalRow = (id: string) => tx(t => t.query<{ state: string; round: number; reported_round: number }>(
    "SELECT state,round,reported_round FROM monitor_work_goals WHERE id=$1", [id])).then(r => r.rows[0]!);
  const goalReminders = (id: string) => tx(t => t.query<{ title: string; body: string; dedupe_key: string }>(
    "SELECT title,body,dedupe_key FROM monitor_reminders WHERE goal_id=$1 ORDER BY created_at", [id])).then(r => r.rows);
  const wakes = (goal: string) => tx(t => t.query<{ due: boolean }>("SELECT due_at<=now()+interval '10 seconds' AS due FROM monitor_goal_wakes WHERE goal_id=$1", [goal]), project)
    .then(r => r.rows);

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("061 backfills one goal per old task without touching the task, making events or reminders", async () => {
    const old = "pa21_mig_" + randomUUID().replaceAll("-", "");
    const dir = await mkdtemp(join(tmpdir(), "pa21-mig-"));
    const p = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + old });
    try {
      for (const f of (await readdir(MIGRATIONS)).filter(f => f < "061")) await cp(join(MIGRATIONS, f), join(dir, f));
      await p.query("CREATE SCHEMA " + old);
      await applyMigrations(p, dir);
      await seedLocalFixture(p);
      const db = new MonitorDatabase(p);
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      await db.transaction(user, async t => {
        await t.query(`INSERT INTO monitor_tasks(organization_id,project_id,user_id,id,request_id,request_digest,title,status)
          VALUES ($1,$2,$3,$4,'r1','d',$5,'DONE'),($1,$2,$3,$6,'r2','d','   ','RUNNING'),($1,$2,$3,$7,'r3','d','x','QUEUED')`,
          [ORG, PROJECT, USER, ids[0], "长".repeat(300), ids[1], ids[2]]);
        await t.query("UPDATE monitor_tasks SET updated_at=now()-interval '3 days' WHERE true");
      });
      const before = (await db.transaction(user, t => t.query("SELECT id,updated_at,change_xid::text AS x FROM monitor_tasks ORDER BY id"))).rows;
      // 061 first; later migrations (062 tool gateway) follow it and touch no task.
      expect((await applyMigrations(p)).applied[0]).toBe("061_work_ledger.sql");
      const after = (await db.transaction(user, t => t.query("SELECT id,updated_at,change_xid::text AS x FROM monitor_tasks ORDER BY id"))).rows;
      expect(after).toEqual(before);
      const goals = (await db.transaction(user, t => t.query<{ id: string; title: string; state: string; request_id: string }>(
        "SELECT g.id,g.title,g.state,g.request_id FROM monitor_work_goals g JOIN monitor_tasks t ON t.goal_id=g.id ORDER BY g.id"))).rows;
      expect(goals.map(g => g.id).sort()).toEqual([...ids].sort());
      const byId = new Map(goals.map(g => [g.id, g]));
      expect(byId.get(ids[0]!)).toMatchObject({ title: "长".repeat(200), state: "REPORTED", request_id: "task:" + ids[0] });
      expect(byId.get(ids[1]!)).toMatchObject({ title: "任务", state: "OPEN" });
      const counts = (await db.transaction(user, t => t.query<{ e: number; w: number }>(
        "SELECT (SELECT count(*)::int FROM monitor_task_events) AS e,(SELECT count(*)::int FROM monitor_goal_wakes) AS w"))).rows[0];
      expect(counts).toEqual({ e: 0, w: 0 });
      const forced = (await p.query<{ relname: string; f: boolean }>(`SELECT relname, relforcerowsecurity AS f FROM pg_class
        WHERE relnamespace=$1::regnamespace AND relname IN ('monitor_tasks','monitor_work_goals','monitor_task_events','monitor_task_reports','monitor_goal_wakes')`, [old])).rows;
      expect(forced).toHaveLength(5);
      expect(forced.every(r => r.f)).toBe(true);
      const touch = (await p.query<{ e: string }>(`SELECT tgenabled AS e FROM pg_trigger WHERE tgname='monitor_tasks_touch'
        AND tgrelid=(SELECT oid FROM pg_class WHERE relname='monitor_tasks' AND relnamespace=$1::regnamespace)`, [old])).rows[0];
      expect(touch?.e).toBe("O");
    } finally {
      await p.query("DROP SCHEMA IF EXISTS " + old + " CASCADE").catch(() => undefined);
      await p.end();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("every accepted task has a goal: on its own a one-item goal with its id, in a hand-over the shared one", async () => {
    const single = await accept("单独一件");
    const g = await tx(t => t.query<{ goal_id: string; request_id: string }>(
      "SELECT t.goal_id,g.request_id FROM monitor_tasks t JOIN monitor_work_goals g ON g.id=t.goal_id WHERE t.id=$1", [single.id]));
    expect(g.rows[0]).toEqual({ goal_id: single.id, request_id: "task:" + single.id });
    const { goal, ids } = await handOver(3);
    const members = await tx(t => t.query<{ id: string }>("SELECT id FROM monitor_tasks WHERE goal_id=$1 ORDER BY id", [goal]));
    expect(members.rows.map(r => r.id)).toEqual([...ids].sort());
    // createGoal is idempotent by requestId.
    const again = await tx(t => createGoal(t, { requestId: "same-" + goal, title: "a", chatId: null }));
    expect(await tx(t => createGoal(t, { requestId: "same-" + goal, title: "b", chatId: null }))).toBe(again);
    // The list names the goal only for tasks of a goal with two or more items, and only with the ledger on.
    const listed = await tx(t => taskChanges(t, undefined, { ledger: true }));
    expect(listed.items.find(t => t.id === single.id)?.goal).toBeUndefined();
    expect(listed.items.find(t => t.id === ids[0])?.goal).toEqual({ id: goal, title: "3 件事", total: 3 });
    expect((await tx(t => taskChanges(t))).items.find(t => t.id === ids[0])?.goal).toBeUndefined();
  });

  it("the trigger writes one event per status change, none for a summary-only change or a rolled-back one", async () => {
    const t1 = await accept("事件测试");
    await setStatus(t1.id, "RUNNING");
    await tx(t => t.query("UPDATE monitor_tasks SET summary='进行中 50%' WHERE id=$1", [t1.id]));
    await database.transaction(user, async t => {
      await t.query("UPDATE monitor_tasks SET status='FAILED' WHERE id=$1", [t1.id]);
      throw new Error("rollback");
    }).catch(() => undefined);
    await setStatus(t1.id, "DONE", ",acceptance='PASSED'");
    expect(await events(t1.id)).toEqual([
      { from_status: null, to_status: "QUEUED" }, { from_status: "QUEUED", to_status: "RUNNING" }, { from_status: "RUNNING", to_status: "DONE" },
    ]);
    // RLS (another member sees none of it) is checked as a NOBYPASSRLS owner in migrations-owner-rls.test.ts.
    expect(await wakes(t1.id)).toEqual([{ due: true }]);
  });

  it("a two-item goal reports once in one merged reminder; a one-item goal keeps only the per-task reminder", async () => {
    // The first scan only sets the cursor.
    await generateTaskResultReminders(database, project, { ledger: true });
    const single = await accept("单件结果");
    const { goal, ids } = await handOver(2);
    await setStatus(single.id, "DONE");
    await setStatus(ids[0]!, "DONE", ",acceptance='PASSED',summary='产物在 out.csv'");
    await generateTaskResultReminders(database, project, { ledger: true });
    // Not due yet with the real clock: nothing settles.
    expect(await settleDueGoals(database, project, new Date(Date.now() - 60_000))).toBe(0);
    await settleDueGoals(database, project, later());
    expect(await goalReminders(goal)).toEqual([]);
    expect((await goalRow(goal)).state).toBe("OPEN");
    await setStatus(ids[1]!, "FAILED", ",summary='缺少权限'");
    await generateTaskResultReminders(database, project, { ledger: true });
    await settleDueGoals(database, project, later());
    await settleDueGoals(database, project, later());
    const merged = await goalReminders(goal);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.dedupe_key).toBe(`goal:${goal}:report:1`);
    expect(merged[0]!.title).toBe("「2 件事」2 件都有结果：1 件完成，1 件没完成");
    expect(merged[0]!.body).toMatch(/^1\. T-\d{6}「第 1 件」 · 已完成：产物在 out\.csv\n2\. T-\d{6}「第 2 件」 · 没完成：缺少权限$/);
    expect(await goalRow(goal)).toEqual({ state: "REPORTED", round: 1, reported_round: 1 });
    const results = await tx(t => t.query<{ task_id: string }>("SELECT task_id FROM monitor_reminders WHERE kind='RESULT' AND task_id IS NOT NULL"));
    const told = results.rows.map(r => r.task_id);
    expect(told).toContain(single.id);
    expect(told).not.toContain(ids[0]);
    expect(told).not.toContain(ids[1]);
    const shown = (await tx(t => listReminders(t))).items.find(r => r.goal?.id === goal);
    expect(shown).toMatchObject({ kind: "RESULT", task: null, goal: { id: goal, title: "2 件事" } });
    // The single goal is settled too, without a reminder of its own.
    expect(await goalReminders(single.id)).toEqual([]);
  });

  it("retest C P1-6: a cancelled item still lets the group report; it is said as cancelled, a cancelled monitor is not 'watching'", async () => {
    await generateTaskResultReminders(database, project, { ledger: true });
    const { goal, ids } = await handOver(2);
    await setStatus(ids[0]!, "DONE", ",acceptance='PASSED',summary='做好了'");
    await setStatus(ids[1]!, "CANCELLED");
    await generateTaskResultReminders(database, project, { ledger: true });
    await settleDueGoals(database, project, later());
    const merged = await goalReminders(goal);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.title).toBe("「2 件事」2 件都有结果：1 件完成，1 件已取消");
    expect(merged[0]!.body).toMatch(/2\. T-\d{6}「第 2 件」 · 已取消$/);
    const monitor = { id: "m", receipt: "T-000009", title: "监控", status: "CANCELLED", acceptance: "PASSED", kind: "monitor", revision: 1, summary: "" };
    expect(goalReminder({ title: "x" }, [monitor]).body).toContain("已取消");
    expect(goalReminder({ title: "x" }, [monitor]).body).not.toContain("持续监控中");
  });

  it("a revised item reopens a reported goal as round 2, which reports again once", async () => {
    const { goal, ids } = await handOver(2);
    for (const id of ids) await setStatus(id, "DONE");
    await settleDueGoals(database, project, later());
    expect(await goalReminders(goal)).toHaveLength(1);
    const t = (await tx(x => taskChanges(x))).items.find(x => x.id === ids[1])!;
    await tx(x => commandTask(x, t.id, { requestId: randomUUID(), kind: "revise", expectedRevision: t.revision, message: "改一下" }));
    await settleDueGoals(database, project, later());
    expect(await goalRow(goal)).toEqual({ state: "OPEN", round: 2, reported_round: 1 });
    await setStatus(ids[1]!, "DONE");
    await settleDueGoals(database, project, later());
    await settleDueGoals(database, project, later());
    expect((await goalReminders(goal)).map(r => r.dedupe_key)).toEqual([`goal:${goal}:report:1`, `goal:${goal}:report:2`]);
  });

  // Flywheel P0-05 (reproduced): an item revised and finished between two sweeps was never reported again.
  it("an item revised and finished between two sweeps still reports a new round; the same set again reports nothing", async () => {
    const { goal, ids } = await handOver(2);
    for (const id of ids) await setStatus(id, "DONE");
    await settleDueGoals(database, project, later());
    expect(await goalReminders(goal)).toHaveLength(1);
    const t = (await tx(x => taskChanges(x))).items.find(x => x.id === ids[1])!;
    await tx(x => commandTask(x, t.id, { requestId: randomUUID(), kind: "revise", expectedRevision: t.revision, message: "改一下" }));
    await setStatus(ids[1]!, "DONE");
    await settleDueGoals(database, project, later());
    await settleDueGoals(database, project, later());
    expect((await goalReminders(goal)).map(r => r.dedupe_key)).toEqual([`goal:${goal}:report:1`, `goal:${goal}:report:2`]);
    expect(await goalRow(goal)).toEqual({ state: "REPORTED", round: 2, reported_round: 2 });
    // A sweep that sees it running again, then done at the same revision with the same outcome: nothing new to tell.
    await setStatus(ids[1]!, "RUNNING");
    await settleDueGoals(database, project, later());
    await setStatus(ids[1]!, "DONE");
    await settleDueGoals(database, project, later());
    expect(await goalReminders(goal)).toHaveLength(2);
    // A different outcome at the same revision (failed, then reworked to done) is a new round.
    await setStatus(ids[0]!, "FAILED");
    await settleDueGoals(database, project, later());
    expect(await goalReminders(goal)).toHaveLength(3);
    // A goal reported before migration 089 takes its current set as the baseline, with no extra reminder.
    await tx(x => x.query("UPDATE monitor_work_goals SET reported_items=NULL WHERE id=$1", [goal]));
    await setStatus(ids[0]!, "DONE");
    await settleDueGoals(database, project, later());
    expect(await goalReminders(goal)).toHaveLength(3);
    await settleDueGoals(database, project, later());
    expect(await goalReminders(goal)).toHaveLength(3);
  });

  it("keeps a worker follow-up out of the batch without losing another item's later main-chat result", async () => {
    const { goal, ids } = await handOver(2);
    const chat = randomUUID();
    await tx(async t => {
      await t.query(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,kind,task_id,owner_bot,parent_chat_id)
        SELECT organization_id,project_id,user_id,$2,title,'sub',id,'notes',parent_chat_id FROM monitor_tasks WHERE id=$1`, [ids[0],chat]);
      await t.query("UPDATE monitor_tasks SET owner_kind='sub',chat_id=$2 WHERE id=$1",[ids[0],chat]);
    });
    for (const id of ids) await setStatus(id,"DONE");
    await settleDueGoals(database,project,later());
    for (const [i,id] of ids.entries()) {
      await tx(t => commandTask(t,id,{requestId:randomUUID(),kind:"revise",expectedRevision:1,message:"修改内容"},
        i === 0 ? {sourceChat:chat} : {}));
      await settleDueGoals(database,project,later());
      await setStatus(id,"DONE",i === 0 ? ",summary='仅发给子会话'" : ",summary='另一项已更新'");
      await settleDueGoals(database,project,later());
      expect(await goalReminders(goal)).toHaveLength(i+1);
    }
    const last = (await goalReminders(goal)).at(-1)!;
    expect(last.body).toContain("另一项已更新");
    expect(last.body).not.toContain("仅发给子会话");
  });

  it("settling twice or from two workers at once makes one reminder; a crash leaves the wake for the next sweep", async () => {
    const { goal, ids } = await handOver(2);
    for (const id of ids) await setStatus(id, "DONE");
    // A settle that fails mid-way rolls its wake deletion back.
    await database.transaction(user, async t => {
      await t.query("DELETE FROM monitor_goal_wakes WHERE goal_id=$1", [goal]);
      await settleGoal(t, goal);
      throw new Error("crash");
    }).catch(() => undefined);
    expect(await wakes(goal)).toHaveLength(1);
    expect(await goalReminders(goal)).toEqual([]);
    await Promise.all([settleDueGoals(database, project, later()), settleDueGoals(database, project, later())]);
    expect(await goalReminders(goal)).toHaveLength(1);
    expect(await wakes(goal)).toEqual([]);
    expect(await tx(t => settleGoal(t, goal))).toBe("unchanged");
  });

  const open = async () => {
    const c = await pool.connect();
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.org',$1,true),set_config('app.project',$2,true),set_config('app.user',$3,true)", [ORG, PROJECT, USER]);
    return c;
  };
  // Waits for a database condition, never for time: polls until another session is blocked on a lock.
  const blocked = async () => {
    for (let i = 0; i < 2_000; i++) {
      const n = (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query ILIKE '%monitor_tasks%'`)).rows[0]!.n;
      if (n) return;
      await new Promise(r => setImmediate(r));
    }
    throw new Error("never blocked");
  };

  it("interleaved commits: a change written first and committed last is settled by a later sweep, never skipped", async () => {
    const first = await handOver(2), second = await handOver(2);
    for (const id of [first.ids[1]!, second.ids[1]!]) await setStatus(id, "DONE");
    await settleDueGoals(database, project, later());
    const a = await open(), b = await open();
    try {
      await a.query("UPDATE monitor_tasks SET status='DONE' WHERE id=$1", [first.ids[0]]);
      await b.query("UPDATE monitor_tasks SET status='DONE' WHERE id=$1", [second.ids[0]]);
      await b.query("COMMIT");
      // A sweep between the two commits sees only b's goal.
      await settleDueGoals(database, project, later());
      expect(await goalReminders(second.goal)).toHaveLength(1);
      expect(await goalReminders(first.goal)).toHaveLength(0);
      await a.query("COMMIT");
    } finally { a.release(); b.release(); }
    await settleDueGoals(database, project, later());
    expect(await goalReminders(first.goal)).toHaveLength(1);
  });

  it("stop pauses each item through its own command, skips finished ones, and waits for (never deadlocks with) a concurrent item write", async () => {
    const { goal, ids } = await handOver(3);
    await setStatus(ids[2]!, "DONE");
    const requestId = randomUUID();
    // An item write holds its task row and the goal's wake row while the stop starts.
    const a = await open();
    let stopped: Awaited<ReturnType<typeof stopGoal>>;
    try {
      await a.query("UPDATE monitor_tasks SET status='CHECKING' WHERE id=$1", [ids[1]]);
      const stopping = tx(t => stopGoal(t, goal, requestId));
      await blocked();
      await a.query("COMMIT");
      stopped = await stopping;
    } finally { a.release(); }
    expect(stopped.paused.sort()).toEqual([ids[0], ids[1]].sort());
    expect(stopped.skipped).toEqual([ids[2]]);
    const st = await tx(t => t.query<{ status: string }>("SELECT status FROM monitor_tasks WHERE id=ANY($1) ORDER BY id", [ids.slice(0, 2)]));
    expect(st.rows.every(r => r.status === "PAUSED")).toBe(true);
    expect((await goalRow(goal)).state).toBe("STOPPED");
    // The same requestId again changes nothing.
    expect((await tx(t => stopGoal(t, goal, requestId))).paused.sort()).toEqual([ids[0], ids[1]].sort());
    // A stopped goal is open again once one of its items is resumed.
    const t0 = (await tx(t => taskChanges(t))).items.find(x => x.id === ids[0])!;
    await tx(t => commandTask(t, t0.id, { requestId: randomUUID(), kind: "resume", expectedRevision: t0.revision }));
    await settleDueGoals(database, project, later());
    expect((await goalRow(goal)).state).toBe("OPEN");
    await expect(tx(t => stopGoal(t, randomUUID(), randomUUID()))).rejects.toMatchObject({ statusCode: 404 });
  });

  it("review P1-7: a stop stays a stop while a skipped item waits for the owner; it ends only when an item works again", async () => {
    const { goal, ids } = await handOver(2);
    await setStatus(ids[1]!, "NEEDS_CONFIRM");
    await tx(t => stopGoal(t, goal, randomUUID()));
    await settleDueGoals(database, project, later());
    expect((await goalRow(goal)).state).toBe("STOPPED");
    await setStatus(ids[1]!, "RUNNING");
    await settleDueGoals(database, project, later());
    expect((await goalRow(goal)).state).toBe("OPEN");
  });

  it("review P1-2: a pass the sub-Bot itself called blocked is said in the merged result", async () => {
    const { goal, ids } = await handOver(2);
    await tx(t => recordReport(t, { taskId: ids[0]!, revision: 1, attempt: 0 }, { ...parseReport(null), status: "blocked", source: "block", why: "输入文件不存在" }));
    for (const id of ids) await setStatus(id, "DONE");
    await settleDueGoals(database, project, later());
    const [merged] = await goalReminders(goal);
    expect(merged!.body).toMatch(/^1\. T-\d{6}「第 1 件」 · 验收通过，但子 Bot 说没做成：输入文件不存在$/m);
    // Final review P1-1: that item is not counted as done, in the title or in the goal's counts.
    expect(merged!.title).toBe("「2 件事」2 件都有结果：1 件完成，1 件子 Bot 说没做成");
    expect((await tx(t => listGoals(t))).items.find(g => g.id === goal)).toMatchObject({ passed: 1, said: 1, failed: 0 });
  });

  it("final review P2-7: a reason cut short ends in …", () => {
    const item = { id: "a", receipt: "T-000001", title: "合同", status: "FAILED", acceptance: "FAILED", kind: "task", revision: 1, summary: "",
      blocked: "已在 contracts_total.txt 如" + "实".repeat(200) };
    const line = goalReminder({ title: "x" }, [item]).body;
    expect(line.endsWith("…")).toBe(true);
    expect([...line.split("子 Bot 说")[1]!].length).toBe(120);
  });

  it("review P2-B: an item ended as failed carries the sub-Bot's own reason", async () => {
    const { goal, ids } = await handOver(2);
    await tx(t => recordReport(t, { taskId: ids[1]!, revision: 1, attempt: 0 }, { ...parseReport(null), status: "blocked", source: "block", why: "没有订单库的读权限" }));
    await setStatus(ids[0]!, "DONE");
    await setStatus(ids[1]!, "FAILED");
    await settleDueGoals(database, project, later());
    expect((await goalReminders(goal))[0]!.body).toMatch(/^2\. T-\d{6}「第 2 件」 · 没完成：子 Bot 说没有订单库的读权限$/m);
  });

  it("review P2-C: a failed check shows one short line, the raw output stays in the evidence", () => {
    expect(shortDetail(undefined)).toBe("失败");
    expect(shortDetail("缺少列 订单号")).toBe("缺少列 订单号");
    expect(shortDetail("Error: boom\n    at x (node:internal/y:329:3)")).toBe("Error: boom…");
    expect(shortDetail("长".repeat(100))).toBe("长".repeat(80) + "…");
    // Final review P2-6: the real reason comes first; the "未隔离运行" note is not repeated in each reason.
    expect(shortDetail(UNISOLATED + "；退出码 1，应为 0；sum.txt 不存在")).toBe("退出码 1，应为 0；sum.txt 不存在");
    expect(shortDetail(UNISOLATED)).toBe("失败");
  });

  it("plan v2 5.9: a high share of voided report blocks is flagged in the audit on the hourly prune", async () => {
    const t1 = await accept("汇报块总写坏");
    const bad = parseReport("x\n```moni-report\n{bad\n```");
    expect(bad.source).toBe("invalid");
    for (let a = 0; a < 10; a++) await tx(t => recordReport(t, { taskId: t1.id, revision: 1, attempt: a }, bad));
    const flagged = () => tx(t => t.query("SELECT details FROM audit_log WHERE action='ledger.reports.invalid_high'")).then(r => r.rows);
    await flagStale(database, project, later(60));
    expect(await flagged()).toEqual([]);
    await flagStale(database, project, later(60), true);
    expect((await flagged()).length).toBeGreaterThanOrEqual(1);
  });

  it("review P1-6: a running task with no progress for 30 minutes gets one STALE reminder per attempt; old events are pruned", async () => {
    const t1 = await accept("会卡住的任务");
    await setStatus(t1.id, "RUNNING");
    const stale = () => tx(t => t.query("SELECT 1 FROM monitor_reminders WHERE task_id=$1 AND kind='STALE'", [t1.id])).then(r => r.rowCount);
    await flagStale(database, project, later(60));
    expect(await stale()).toBe(0);
    await flagStale(database, project, later(31 * 60));
    await flagStale(database, project, later(32 * 60));
    expect(await stale()).toBe(1);
    const r = await tx(t => t.query<{ kind: string; title: string; task_revision: number }>("SELECT kind,title,task_revision FROM monitor_reminders WHERE task_id=$1 AND kind='STALE'", [t1.id]));
    expect(r.rows).toEqual([{ kind: "STALE", title: "「会卡住的任务」30 分钟没有新进展", task_revision: 1 }]);
    // Review P2-G: once the task moved on, its "可能卡住" is put away.
    const state = () => tx(t => t.query<{ state: string }>("SELECT state FROM monitor_reminders WHERE task_id=$1 AND kind='STALE'", [t1.id])).then(r => r.rows[0]!.state);
    expect(await state()).not.toBe("READ");
    await setStatus(t1.id, "DONE");
    await flagStale(database, project, later(33 * 60));
    expect(await state()).toBe("READ");
    expect((await events(t1.id)).length).toBeGreaterThan(0);
    await flagStale(database, project, new Date(Date.now() + 91 * 24 * 3_600_000), true);
    expect(await events(t1.id)).toEqual([]);
  });

  it("review P2-3: with the ledger off the pass only drops the wakes, settling nothing", async () => {
    const { goal, ids } = await handOver(2);
    for (const id of ids) await setStatus(id, "DONE");
    expect(await wakes(goal)).toHaveLength(1);
    expect(await ledgerPass(database, project, false)).toMatchObject({ dropped: expect.any(Number) });
    expect(await wakes(goal)).toEqual([]);
    expect(await goalReminders(goal)).toEqual([]);
    expect((await goalRow(goal)).state).toBe("OPEN");
  });

  it("plan v2 5.7 read views: list, one goal with flags and reports, and events by cursor (actor person when the owner set it)", async () => {
    const { goal, ids } = await handOver(2);
    await tx(async t => { await t.query("SELECT set_config('app.actor','person',true)"); await t.query("UPDATE monitor_tasks SET status='RUNNING' WHERE id=$1", [ids[0]]); });
    await setStatus(ids[1]!, "NEEDS_CONFIRM");
    const list = (await tx(t => listGoals(t))).items.find(g => g.id === goal);
    expect(list).toMatchObject({ title: "2 件事", total: 2, passed: 0, failed: 0, open: 2, needsYou: 1, state: "OPEN" });
    expect((await tx(t => listGoals(t, "REPORTED"))).items.find(g => g.id === goal)).toBeUndefined();
    const detail = await tx(t => getGoal(t, goal, later(31 * 60)));
    expect(detail!.items.map(i => i.flags)).toEqual([["stale"], []]);
    expect(await tx(t => getGoal(t, randomUUID()))).toBeUndefined();
    const first = (await tx(t => goalEvents(t, goal)))!;
    expect(first.items.map(e => [e.from, e.to, e.actor])).toEqual([[null, "QUEUED", "server"], [null, "QUEUED", "server"],
      ["QUEUED", "RUNNING", "person"], ["QUEUED", "NEEDS_CONFIRM", "server"]]);
    await setStatus(ids[1]!, "RUNNING");
    const next = (await tx(t => goalEvents(t, goal, first.cursor)))!;
    expect(next.items.at(-1)).toMatchObject({ from: "NEEDS_CONFIRM", to: "RUNNING" });
    // Review P2-D: an open card counts as waiting for the owner in any state (e.g. 扩权 while CHECKING).
    await setStatus(ids[0]!, "CHECKING");
    await tx(t => requestConfirmation(t, { taskId: ids[0]!, revision: 1, action: "scope.expand", actionDigest: "a", targetDigest: "b", ttlMs: 60_000 }));
    expect((await tx(t => listGoals(t))).items.find(g => g.id === goal)).toMatchObject({ needsYou: 1 });
  });

  it("review P1-3: a hand-over is named by its items", () => {
    expect(goalTitle(["订单导出", "依赖检查"])).toBe("订单导出、依赖检查");
    expect(goalTitle(["订单导出", "依赖检查", "周报"])).toBe("订单导出、依赖检查 等 3 件");
    expect(goalTitle([" ", ""])).toBe("交办");
  });

  it("the merged reminder is plain bounded text", () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ id: String(i), receipt: "T-00000" + i, title: "标题\n" + "很长".repeat(40), status: "DONE",
      acceptance: "PASSED", kind: i === 0 ? "monitor" : "task", revision: 1, summary: "摘要\u0007".repeat(80) }));
    const r = goalReminder({ title: "多件" }, items);
    expect(r.title.length).toBeLessThanOrEqual(300);
    expect(r.body.length).toBeLessThanOrEqual(2_000);
    expect(r.body).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
    expect(r.body.split("\n")[0]).toContain("已完成，持续监控中");
  });

  it("flywheel S6: a done item whose file changed after the pass is told as such and not counted as 完成", () => {
    const base = { acceptance: "PASSED", kind: "task", revision: 1, summary: "独立验收通过（2 项检查）", status: "DONE" };
    const r = goalReminder({ title: "两件" }, [{ ...base, id: "a", receipt: "T-000001", title: "甲" },
      { ...base, id: "b", receipt: "T-000002", title: "乙", changed: "result.json 在验收后被改过，现在这份没核对过" }]);
    expect(r.title).toBe("「两件」2 件都有结果：1 件完成，1 件验收后被改过");
    expect(r.body.split("\n")[1]).toBe("2. T-000002「乙」 · 验收后被改过：result.json 在验收后被改过，现在这份没核对过");
  });
});
