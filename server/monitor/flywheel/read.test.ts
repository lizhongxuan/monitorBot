import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { acceptTask } from "../tasks.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { readFacts } from "./read.ts";
import { reconcile } from "./reconcile.ts";
import { checkName } from "../managed-bots/acceptance.ts";
import type { Check } from "../managed-bots/spec.ts";
import { recordReworkLesson } from "../managed-bots/lessons.ts";
import { recordSources } from "../provenance.ts";
import { fixChildren } from "../dispatch-keys.ts";
import { recordSubmission } from "../context-deliveries.ts";

// Real migrations on a throwaway schema; synthetic tasks moved through the same columns the runner writes, so the
// status history comes from the real monitor_task_events trigger. Reads run as monitor_app (SET LOCAL ROLE).
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin", OTHER = "fixture-operator";
const scope = (userId: string) => ({ organizationId: ORG, projectId: PROJECT, userId });
const HOUR = 3_600_000;

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("flywheel reconcile: read-only reader (database)", () => {
  const schema = "flyc_read_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const as = <T>(userId: string, work: (t: StoreTransaction) => Promise<T>) => database.transaction(scope(userId), work);
  const read = (userId: string, asOf = new Date(Date.now() + 60_000)) => as(userId, async t => {
    await t.query("SET LOCAL ROLE monitor_app");
    return readFacts(t, asOf);
  });
  const owner = (t: StoreTransaction) => [t.scope.organizationId, t.scope.projectId, t.scope.userId];
  const move = (t: StoreTransaction, id: string, set: string) => t.query(`UPDATE monitor_tasks SET ${set} WHERE id=$1`, [id]);
  let a = "", b = "", o = "", before = new Date();

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    // A: ran, content check passed, result recorded and shown.
    a = await as(USER, async t => (await acceptTask(t, { requestId: "rq-a", message: "合并两张表，按更新时间去重" }, null)).task.id);
    before = (await pool.query<{ t: Date }>("SELECT clock_timestamp() AS t")).rows[0]!.t;
    await as(USER, async t => {
      await move(t, a, "status='RUNNING',attempt=1");
      await move(t, a, "status='CHECKING'");
      await t.query(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
        VALUES ($1,$2,$3,$4,1,'[{"kind":"row_selection"}]'::jsonb,2,'/tmp/x')`, [...owner(t), a]);
      await t.query(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,verdict,checks)
        VALUES ($1,$2,$3,$4,$5,1,1,'PASSED','[]'::jsonb)`, [...owner(t), randomUUID(), a]);
      await move(t, a, "status='DONE',acceptance='PASSED'");
      await t.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,state,shown_at)
        VALUES ($1,$2,$3,$4,'RESULT',$5,$6,1,'合表 · 已完成','SHOWN',clock_timestamp())`, [randomUUID(), ...owner(t), `task:${a}:r1:DONE`, a]);
    });
    // B: the main Bot ran it and marked it done; no acceptance, no result record.
    b = await as(USER, async t => (await acceptTask(t, { requestId: "rq-b", message: "整理周报" }, null)).task.id);
    await as(USER, async t => { await move(t, b, "status='RUNNING',attempt=1"); await move(t, b, "status='DONE'"); });
    // Another member's task, and a RESULT row of theirs that names A (reminders are only project-scoped under RLS).
    o = await as(OTHER, async t => (await acceptTask(t, { requestId: "rq-o", message: "别人的任务" }, null)).task.id);
    await as(OTHER, t => t.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title)
      VALUES ($1,$2,$3,$4,'RESULT',$5,$6,1,'别人的 · 已完成')`, [randomUUID(), ...owner(t), `task:${b}:r1:DONE`, b]));
  });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  });

  it("reads only this member's rows, even from a project-scoped table", async () => {
    const f = await read(USER);
    expect(f.tasks.map(t => t.id).sort()).toEqual([a, b].sort());
    expect(f.results.map(r => r.taskId)).toEqual([a]);
    expect((await read(OTHER)).tasks.map(t => t.id)).toEqual([o]);
  });

  it("A is S, B is U; B shows in gap 1 and gap 2", async () => {
    // Due one hour after acceptance, no observation window, judged two hours later (all rows are older than that).
    const r = reconcile({ ...(await read(USER)), asOf: new Date(Date.now() + 2 * HOUR) }, { policy: { dueMs: HOUR, observeMs: 0 } });
    expect(r.rows.find(x => x.key === a)?.verdict).toBe("S");
    expect(r.rows.find(x => x.key === b)?.verdict).toBe("U");
    expect(r.gaps.noResult.items.map(i => i.key)).toEqual([b]);
    expect(r.gaps.noAcceptance.items.map(i => i.key)).toEqual([`${b} r1 a1`]);
    expect(r.pipeline).toMatchObject({ accepted: 2, notTriggered: 1, resultRecorded: 1, shown: 1, done: 1 });
  });

  it("as of an earlier time, later rows are not read", async () => {
    const f = await read(USER, before);
    expect(f.tasks.map(t => t.id)).toEqual([a]);
    expect(f.verdicts).toEqual([]);
    expect(f.events.map(e => e.to)).toEqual(["QUEUED"]);
  });

  it("the reader leaves its transaction read-only", async () => {
    await expect(as(USER, async t => {
      await t.query("SET LOCAL ROLE monitor_app");
      await readFacts(t, new Date());
      await t.query(`UPDATE monitor_tasks SET summary='x' WHERE id=$1`, [a]);
    })).rejects.toThrow(/read-only/);
  });

  it("refuses a role that skips row-level security", async () => {
    await expect(as(USER, t => readFacts(t, new Date()))).rejects.toThrow(/monitor_app/);
  });

  it("R2b: reads E's source rows and split map, B's lesson hits with each first draft's items, and the delivery record; never another member's", async () => {
    const check: Check = { kind: "csv_header", path: "orders.csv", columns: ["订单号", "金额"] };
    const bot = randomUUID();
    const c = await as(USER, async t => (await acceptTask(t, { requestId: "rq-c", message: "导出订单，表头为 订单号、金额。" }, null)).task.id);
    await as(USER, async t => {
      await t.query(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes)
        VALUES ($1,$2,$3,$4,'orders-r2b','导出助手','导出订单','ACTIVE',60)`, [...owner(t), bot]);
      await move(t, c, `managed_bot_id='${bot}',status='RUNNING',attempt=1`);
      await t.query(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
        VALUES ($1,$2,$3,$4,1,$5::jsonb,2,'/tmp/x')`, [...owner(t), c, JSON.stringify([check])]);
      await t.query(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,verdict,checks)
        VALUES ($1,$2,$3,$4,$5,1,1,'FAILED',$6::jsonb)`, [...owner(t), randomUUID(), c, JSON.stringify([{ name: checkName(check), ok: false, detail: "缺少列：金额" }])]);
      await recordReworkLesson(t, { capability: "orders-r2b", taskId: c, revision: 1, attempt: 1, operationId: "job-c", learning: true });
      await recordSources(t, c, 1, [{ kind: "task_request", id: "rq-c", speaker: "user", role: "requirement", body: "导出订单，表头为 订单号、金额。" }]);
      await fixChildren(t, "client-split", [{ kind: "task", payload: ["x"] }, { kind: "task", payload: ["y"] }]);
      await recordSubmission(t, { taskId: c, revision: 1, attempt: 1, holderSeq: 1, sendId: "send-c", mode: "fresh", reason: "dispatch",
        manifest: { version: 1, learning: true, skipped: [], carried: [{ id: "00000000-0000-4000-8000-0000000000aa", version: 1, stateVersion: 1,
          template: "csv.header", templateVersion: 1, mode: "filled", chars: 20, clipped: false }] }, assembledAt: new Date(), runtime: { bot: "b" } });
    });
    const f = await read(USER);
    expect(f.lessonHits).toEqual([expect.objectContaining({ capability: "orders-r2b", checkKey: "v1:csv_header", taskId: c })]);
    expect(f.capabilities).toEqual([{ taskId: c, capability: "orders-r2b" }]);
    // A's acceptance has no per-check results, so it judged no item; C's judged the CSV header and failed it.
    expect(f.firstDrafts.map(d => [d.taskId, d.revision, d.attempt, d.items])).toEqual([[a, 1, 1, {}], [c, 1, 1, { "v1:csv_header": false }]]
      .sort((x, y) => String(x[0]).localeCompare(String(y[0]))));
    expect(f.sources).toEqual([{ taskId: c, revision: 1, speaker: "user", role: "requirement", supersedes: [] }]);
    expect(f.children.map(x => [x.parent, x.protocol])).toEqual([["client-split", "dispatch-v1"], ["client-split", "dispatch-v1"]]);
    expect(f.deliveries).toEqual([expect.objectContaining({ taskId: c, revision: 1, attempt: 1, seq: 1, reason: "dispatch", carry: "new", receipt: "submitted",
      lessons: [{ id: "00000000-0000-4000-8000-0000000000aa" }] })]);
    const other = await read(OTHER);
    expect([other.lessonHits, other.capabilities, other.firstDrafts, other.sources, other.children, other.deliveries]).toEqual([[], [], [], [], [], []]);
  });

  it("R2c: reads the delivery snapshot of a told result, and none of another member's", async () => {
    await as(USER, t => t.query(`INSERT INTO monitor_delivery_snapshots (organization_id,project_id,user_id,task_id,revision,attempt,told,files,changed,kept)
      VALUES ($1,$2,$3,$4,1,1,'task',$5::jsonb,false,'/tmp/kept')`, [...owner(t), a, JSON.stringify([{ path: "result.json", accepted: "aa", delivered: "aa" }])]));
    const f = await read(USER);
    expect(f.snapshots).toEqual([expect.objectContaining({ taskId: a, revision: 1, attempt: 1, told: "task", changed: false,
      files: [{ path: "result.json", accepted: "aa", delivered: "aa" }] })]);
    expect((await read(OTHER)).snapshots).toEqual([]);
    // The copy kept at the pass is a path on this computer: the reader leaves it out.
    expect(JSON.stringify(f.snapshots)).not.toContain("/tmp/kept");
  });
});
