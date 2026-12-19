// 飞轮 P1-01: what each real submission carried (context-deliveries.ts, migration 089). The task-runner wiring is
// covered end to end in managed.test.ts (D6/D7) and tasks.test.ts (pause/resume); these are the rules themselves.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import { acceptTask } from "./tasks.ts";
import type { LessonManifest } from "./managed-bots/lessons.ts";
import { confirmSubmission, deliveryReason, receiptOf, recordFallback, recordReceipt, recordSubmission, unblocking } from "./context-deliveries.ts";

describe("飞轮 P1-01 delivery rules (pure)", () => {
  it("names why a dispatch sends, and reads the executor's answer without guessing", () => {
    expect([deliveryReason({}), deliveryReason({ reason: "rework" }), deliveryReason({ reason: "rework", retry: 1 }), deliveryReason({ resend: 2, retry: 1 })])
      .toEqual(["dispatch", "rework", "retry", "resend"]);
    expect(receiptOf({ status: "WORKING", run: { since: 1, steps: [], request: "m1" } })).toEqual({ state: "accepted", ref: "m1" });
    expect(receiptOf({ status: "WORKING", run: { since: 1, steps: [], request: "m1", queued: true } })).toEqual({ state: "queued", ref: "m1" });
    // Sent, but the answer was lost (nativeSubmit's WORKING without a message id): unknown, never confirmed.
    expect(receiptOf({ status: "WORKING", run: { since: 1, steps: [] } })).toEqual({ state: "unknown" });
    expect(receiptOf({ status: "FAILED" })).toEqual({ state: "not_sent" });
    expect(receiptOf({ status: "SUBMIT_UNKNOWN" })).toEqual({ state: "unknown" });
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const user = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", userId: "fixture-super-admin" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("飞轮 P1-01 monitor_context_deliveries", () => {
  const schema = "flyi_deliv_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const rows = (taskId: string) => tx(async t => (await t.query(`SELECT attempt,submission_seq AS seq,parent_seq AS parent,thread_mode AS mode,reason,carry,
      receipt_state AS receipt,message_ref AS ref,manifest->'carried'->0->>'id' AS lesson,runtime->>'intensity' AS intensity
    FROM monitor_context_deliveries WHERE task_id=$1 ORDER BY attempt,submission_seq`, [taskId])).rows);
  const manifest = (id: string): LessonManifest => ({ version: 1, learning: true, skipped: [],
    carried: [{ id, version: 1, stateVersion: 1, template: "csv.header", templateVersion: 1, mode: "filled", chars: 24, clipped: false }] });
  const base = { revision: 1, holderSeq: 1, sendId: "send-a", assembledAt: new Date(), runtime: { bot: "sub", model: "m1", intensity: "high" } };

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("numbers the submissions of an attempt; same-thread inherits only a brief the executor confirmed; answers never rewrite an answered row", async () => {
    const task = (await tx(t => acceptTask(t, { requestId: randomUUID(), message: "导出订单" }, null))).task;
    const L = randomUUID();
    // Attempt 1: the brief with lesson L went out, but its answer was lost.
    const s1 = await tx(t => recordSubmission(t, { ...base, taskId: task.id, attempt: 1, mode: "fresh", reason: "dispatch", manifest: manifest(L) }));
    await tx(t => recordReceipt(t, { taskId: task.id, revision: 1, attempt: 1, seq: s1 }, { status: "WORKING", run: { since: 1, steps: [] } }));
    // Attempt 2 continues in the thread: nothing confirmed was carried before, so it inherits nothing.
    const s2 = await tx(t => recordSubmission(t, { ...base, taskId: task.id, attempt: 2, mode: "same", reason: "rework", manifest: manifest(L) }));
    expect(s2).toBe(1);
    // The lost answer is found later in the thread: attempt 1's send is accepted after all.
    await tx(t => confirmSubmission(t, { taskId: task.id, revision: 1, attempt: 1 }, "m-found"));
    // A second send of attempt 2 (a retry) is number 2 with parent 1, and now inherits the confirmed brief of attempt 1.
    const s3 = await tx(t => recordSubmission(t, { ...base, taskId: task.id, attempt: 2, mode: "same", reason: "retry" }));
    expect(s3).toBe(2);
    await tx(t => recordReceipt(t, { taskId: task.id, revision: 1, attempt: 2, seq: s3 }, { status: "WORKING", run: { since: 1, steps: [], request: "m3" } }));
    // A late answer for an answered row changes nothing.
    await tx(t => recordReceipt(t, { taskId: task.id, revision: 1, attempt: 2, seq: s3 }, { status: "FAILED" }));
    expect(await rows(task.id)).toEqual([
      { attempt: 1, seq: 1, parent: null, mode: "fresh", reason: "dispatch", carry: "new", receipt: "accepted", ref: "m-found", lesson: L, intensity: "high" },
      { attempt: 2, seq: 1, parent: null, mode: "same", reason: "rework", carry: "none", receipt: "submitted", ref: null, lesson: null, intensity: "high" },
      { attempt: 2, seq: 2, parent: 1, mode: "same", reason: "retry", carry: "inherited", receipt: "accepted", ref: "m3", lesson: L, intensity: "high" }]);
  });

  it("the executor's default-level resend is one more submission of the same message, recorded once", async () => {
    const task = (await tx(t => acceptTask(t, { requestId: randomUUID(), message: "合并两张表" }, null))).task;
    const L = randomUUID();
    const s1 = await tx(t => recordSubmission(t, { ...base, taskId: task.id, attempt: 1, mode: "fresh", reason: "dispatch", manifest: manifest(L) }));
    await tx(t => recordReceipt(t, { taskId: task.id, revision: 1, attempt: 1, seq: s1 }, { status: "WORKING", run: { since: 1, steps: [], request: "m1" } }));
    const run = { since: 2, steps: [], fallback: "send-a-default", request: "m2" };
    for (let i = 0; i < 2; i++) await tx(t => recordFallback(t, { taskId: task.id, revision: 1, attempt: 1, holderSeq: 2 }, run));
    // No fallback on the run: nothing to record.
    await tx(t => recordFallback(t, { taskId: task.id, revision: 1, attempt: 1, holderSeq: 2 }, { since: 3, steps: [] }));
    expect(await rows(task.id)).toEqual([
      { attempt: 1, seq: 1, parent: null, mode: "fresh", reason: "dispatch", carry: "new", receipt: "accepted", ref: "m1", lesson: L, intensity: "high" },
      { attempt: 1, seq: 2, parent: 1, mode: "same", reason: "level_fallback", carry: "inherited", receipt: "accepted", ref: "m2", lesson: L, intensity: "" }]);
  });

  it("a delivery write that fails never stops the task's own write in the same transaction (P0-17); attempt 0 (a resend before any slot) is kept", async () => {
    const task = (await tx(t => acceptTask(t, { requestId: randomUUID(), message: "崩溃后重发" }, null))).task;
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const out = await tx(async t => {
        const r = await unblocking(t, () => recordSubmission(t, { ...base, taskId: task.id, attempt: -1, mode: "fresh", reason: "resend" }));
        await t.query("UPDATE monitor_tasks SET summary='照常写回' WHERE id=$1", [task.id]);
        return r;
      });
      expect(out).toBeUndefined();
      expect(write.mock.calls.join("")).toContain("context delivery not recorded");
    } finally { write.mockRestore(); }
    expect((await tx(t => t.query("SELECT summary FROM monitor_tasks WHERE id=$1", [task.id]))).rows).toEqual([{ summary: "照常写回" }]);
    expect(await tx(t => unblocking(t, () => recordSubmission(t, { ...base, taskId: task.id, attempt: 0, mode: "fresh", reason: "resend" })))).toBe(1);
  });

  it("another member reads none of it (RLS as the app role)", async () => {
    const task = (await tx(t => acceptTask(t, { requestId: randomUUID(), message: "看测试" }, null))).task;
    await tx(t => recordSubmission(t, { ...base, taskId: task.id, attempt: 1, mode: "fresh", reason: "dispatch" }));
    const read = (scope: typeof user) => database.transaction(scope, async t => {
      await t.query("SET LOCAL ROLE monitor_app");
      return (await t.query("SELECT 1 FROM monitor_context_deliveries WHERE task_id=$1", [task.id])).rowCount;
    });
    expect(await read(user)).toBe(1);
    expect(await read({ ...user, userId: "fixture-operator" })).toBe(0);
  });
});
