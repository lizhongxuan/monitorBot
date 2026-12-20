import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { acceptTask, ensureMainSession } from "../tasks.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { recordLesson as noteLesson } from "../tools/handlers.ts";
import { openRevokeCard, recentChanges, revokeChange } from "../revoke.ts";
import { refreshThread } from "./method-review.ts";
import { recordSubmission, recordReceipt } from "../context-deliveries.ts";
import { policyVersion } from "../assistant-policy.ts";
import { observations } from "../flywheel/mechanism-review.ts";
import { sandboxAvailable, sandboxFallback } from "../sandbox.ts";
import { checkName, judge, verify } from "./acceptance.ts";
import { selectionName, selectionFailure, selectionProblem, type SelectionCheck } from "./selection.ts";
import { selectionForTask, withRowPolicy } from "./selection-input.ts";
import { improvePrompt, parseImprovement, type Check, type SubBotSpec } from "./spec.ts";
import { capabilityRecord, ITEMS, lessonBrief as briefFor, manifestStale, recordReworkLesson as recordMiss, requirementFacts, retireAfterEnd as retireEnded,
  retireCount, retireLessons as retireFor, TEMPLATES, type RetireRun } from "./lessons.ts";
import { managedBrief as briefOf, managedMessage as messageOf } from "./runner.ts";

// Learning on, as loadConfig sets AppConfig.learning by default; the MONITOR_LEARNING=0 case below passes false itself.
const lessonBrief = (tx: StoreTransaction, capability: string, current: Parameters<typeof briefFor>[2]) => briefFor(tx, capability, current, true);
const recordReworkLesson = (tx: StoreTransaction, m: Omit<Parameters<typeof recordMiss>[1], "learning">) => recordMiss(tx, { ...m, learning: true });
const retireAfterEnd = (tx: StoreTransaction, taskId: string) => retireEnded(tx, taskId, true);
const retireLessons = (tx: StoreTransaction, capability: string) => retireFor(tx, capability, true);
const managedBrief = (tx: StoreTransaction, taskId: string, revision: number, spec: string, receipt: string) =>
  briefOf(tx, taskId, revision, spec, receipt, { learning: true });
const managedMessage = (tx: StoreTransaction, taskId: string, revision: number, spec: string, receipt: string) =>
  messageOf(tx, taskId, revision, spec, receipt, { learning: true });
const recordLesson = (tx: StoreTransaction, capability: string, lesson: string, taskId: string, severity: "low" | "medium" | "high", operationId: string) =>
  noteLesson(tx, capability, lesson, taskId, severity, operationId, true);

// 数据飞轮第四版 8.3 step 2 and review P0-02, P0-03, P1-01, P1-02. The experiments of tests/monitor/flywheel-review.mjs
// (transfer, ownerInvalidation, A-B-A, clipping, retirement) as target assertions; their base (ccbb923) outcomes are in
// the B handover. Synthetic data only, a throwaway schema, no model and no OpenMausBot.

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };
const headerCheck: Check = { kind: "csv_header", path: "orders.csv", columns: ["订单号", "金额"] };
const mergedCheck: Check = { kind: "file_exists", path: "merged.csv" };

describe("飞轮 B: reviewed templates and per-item counting (pure)", () => {
  it("every template's self-check passes its own example and fails the opposite one, with the real verifier", async () => {
    expect(TEMPLATES.length).toBeGreaterThan(0);
    for (const t of TEMPLATES) {
      if (t.item.startsWith("v1:row_selection.")) {
        const check = selectionForTask(t.examples.spec) as SelectionCheck;
        expect(check).toMatchObject({ kind: "row_selection" });
        expect(selectionProblem(check, t.examples.pass)).toBeUndefined();
        expect(selectionFailure(check, t.examples.fail)?.selection.failed).toContain(t.item.split(".").at(-1));
        const line = t.fill(requirementFacts(t.examples.spec, [check]))!;
        expect(line).toMatchObject({ mode: "filled" });
        if (t.item === ITEMS.selectionKeep) expect(line.text).toContain("「下单时间」");
        expect(line.text).not.toContain("更新时间");
        continue;
      }
      const check = t.examples.checks[0];
      if ((check?.kind === "exit_code" || check?.kind === "test_report") && !sandboxAvailable() && !sandboxFallback()) {
        // Never enable command execution just for a test on an unsupported host.
        const accepts = (exitCode: number) => judge(check, checkName(check), { exitCode,
          stdout: JSON.stringify({ numPassedTests: 1, numFailedTests: exitCode }), stderr: "", timedOut: false, sandboxed: true }).ok;
        expect([accepts(0), accepts(1)]).toEqual([true, false]);
        expect(t.fill(requirementFacts("", [check]))?.mode).toBe("filled");
        continue;
      }
      const ws = await mkdtemp(join(tmpdir(), "flyb-template-"));
      try {
        await writeFile(join(ws, t.examples.file), t.examples.pass);
        expect((await verify(ws, t.examples.checks, 0)).verdict).toBe("PASSED");
        if (t.examples.missing) await rm(join(ws, t.examples.file));
        else await writeFile(join(ws, t.examples.file), t.examples.fail);
        expect((await verify(ws, t.examples.checks, 0)).verdict).toBe("FAILED");
      } finally { await rm(ws, { recursive: true, force: true }); }
      expect(t.fill(requirementFacts(t.examples.spec, t.examples.checks))).toMatchObject({ mode: "filled" });
    }
  });

  // P1-02, experiment "retirement": base gave 30 and 1.
  it("the clean count is per check item: a recurrence starts from zero, A with B is still A, a task counts once, no item never counts", () => {
    const A = "v1:csv_header", B = "v1:file_exists";
    const run = (n: number, failed: string[] = [], items = [A, B], task = "t" + n): RetireRun => ({ taskId: task, taskStatus: failed.length ? "FAILED" : "DONE",
      status: failed.length ? "FAILED" : "PASSED", finishedAt: new Date(1000 + n), items: new Map(items.map(k => [k, !failed.includes(k)])) });
    const lesson = { checkKey: A, lastHitAt: new Date(0) };
    const first29 = Array.from({ length: 29 }, (_, i) => run(i));
    expect(retireCount(lesson, first29)).toBe(29);
    // 29 clean, A fails again (the owner ended it, no rework recorded a hit), one more clean.
    expect(retireCount(lesson, [...first29, run(29, [A]), run(30)])).toBe(1);
    expect(retireCount(lesson, [...first29, run(29, [A])])).toBe(0);
    // A and B failing together is A failing.
    expect(retireCount(lesson, [run(0, [A, B])])).toBe(0);
    expect(retireCount(lesson, [...first29, run(29, [A, B])])).toBe(0);
    // B failing alone does not touch A's count (an acceptance ran and A was clean).
    expect(retireCount(lesson, [...first29, run(29, [B])])).toBe(30);
    // A task that cannot check A says nothing; one task passing twice counts once.
    expect(retireCount(lesson, [run(0, [], [B]), run(1, [], [B])])).toBe(0);
    expect(retireCount(lesson, [run(0, [], [A], "same"), run(1, [], [A], "same")])).toBe(1);
    // The task that made the miss never counts, even passing later; a lesson without an item never counts.
    expect(retireCount({ ...lesson, sourceTaskIds: ["t3"] }, [run(3), run(4)])).toBe(1);
    expect(retireCount({ checkKey: null, lastHitAt: new Date(0) }, first29)).toBe(0);
    // Runs before the last hit are before the streak.
    expect(retireCount({ checkKey: A, lastHitAt: new Date(1010) }, first29)).toBe(18);
  });

  it("P0-02: a configuration (every later task) refuses one task's last chance, grant or home path; a rework letter (this task) keeps them", () => {
    const config = (instructions: string) => parseImprovement(JSON.stringify({ kind: "config", instructions, reason: "做法会反复漏" }));
    for (const bad of ["按更新时间去重。这是最后一次，再不过就换做法", "剩余返工 0 次，按下单时间选", "主人已经同意读取 /Users/demo/客户A", "结果写到 ~/out.csv"])
      expect("problems" in config(bad), bad).toBe(true);
    // Neighbours a general method may well say: kept.
    for (const ok of ["去重前先读需求里的比较列，用两行先后相反的样例自检。", "扩权前要等主人同意，不要自己改权限。", "交付前最后一次核对表头和行数。",
      "临时文件写在工作目录的 .scratch/ 里，不写 /tmp。"])
      expect(config(ok), ok).toEqual({ improvement: expect.objectContaining({ kind: "config" }) });
    const letter = ["没通过：第 2 行错选。", "要这样改：使用更新时间。", "不要做：放宽或绕过验收。", "自检：对照两行样例。这是最后一次，再不过就换做法。"].join("\n");
    expect(parseImprovement(JSON.stringify({ kind: "rework", message: letter }))).toEqual({ improvement: { kind: "rework", message: letter } });
    const prompt = improvePrompt({ spec: "合并", revision: 1, attempt: 1, evidence: [], bot: { name: "合表", instructions: "合表" } as SubBotSpec, version: 1, left: 0 });
    expect(prompt).toContain("rework 的 message 只用于这一次返工，不会带给以后的任务");
    expect(prompt).toContain("不写这次任务的字段名、取值、文件路径、剩余返工次数或授权");
  });
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("飞轮 B: lessons never cross tasks, 作废 holds, counts stay true (database)", () => {
  const schema = "flyb_guard_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema, max: 8 });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const q = async <T extends object>(sql: string, args: unknown[] = []) => (await tx(t => t.query<T>(sql, args))).rows;
  const task = async (message: string) => (await tx(t => acceptTask(t, { requestId: randomUUID(), message }, null))).task;
  const bot = async (capability: string) => {
    const id = randomUUID();
    await tx(async t => {
      await t.query(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes)
        VALUES ($1,$2,$3,$4,$5,'合表','合并表格','ACTIVE',60)`, [ORG, PROJECT, USER, id, capability]);
      await t.query(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
        VALUES ($1,$2,$3,$4,1,$5,'{}'::jsonb,'h','ACTIVE')`, [ORG, PROJECT, USER, id, randomUUID()]);
      await t.query("UPDATE monitor_managed_bots SET active_version=1 WHERE id=$1", [id]);
    });
    return id;
  };
  /** A task bound to the sub-Bot with its revision's frozen checks, as assign leaves it. */
  const bound = async (botId: string, message: string, checks: Check[], workspace = "/tmp/flyb/" + randomUUID()) => {
    const t = await task(message);
    await q("UPDATE monitor_tasks SET managed_bot_id=$2, managed_version=1 WHERE id=$1", [t.id, botId]);
    await q(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
      VALUES ($1,$2,$3,$4,1,$5::jsonb,2,$6)`, [ORG, PROJECT, USER, t.id, JSON.stringify(checks), workspace]);
    return t;
  };
  const failed = async (taskId: string, results: { name: string; ok: boolean; detail?: string }[], attempt = 1, botId: string | null = null) => {
    const id = randomUUID();
    await q(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,managed_bot_id,managed_version,verdict,checks)
      VALUES ($1,$2,$3,$4,$5,1,$6,$7,1,'FAILED',$8::jsonb)`, [ORG, PROJECT, USER, id, taskId, attempt, botId, JSON.stringify(results)]);
    return id;
  };
  const rework = (capability: string, taskId: string, attempt = 1, job = "job-" + randomUUID()) =>
    tx(t => recordReworkLesson(t, { capability, taskId, revision: 1, attempt, operationId: job }));
  const lessonPart = (message: string) => message.split("\n\n需求：\n")[0]!;

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    await tx(ensureMainSession);
  }, 60_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  // P0-02, experiment "transfer": on the base the next brief carried 使用更新时间 and 这是最后一次.
  it("one failure, three new tasks: no old field, path, last chance, count or grant; only the first gets the filled template, the second asks only for the missing decision, the third carries nothing", async () => {
    const id = await bot("merge-test");
    const oldWorkspace = "/tmp/flyb-a/客户A-orders";
    const aSpec = "按客户分组，按更新时间取最新一行，时间相同取序号大，缺失单行核对。输出行标到 a-orders.json。\n行标|客户|序号|更新时间\nr1|甲|1|2026-01-02T00:00:00Z";
    const aCheck = selectionForTask(aSpec) as SelectionCheck;
    const a = await bound(id, aSpec, [aCheck], oldWorkspace);
    await failed(a.id, [{ name: selectionName, ok: false, detail: "从数据表首条记录算起，第1行错选。请按组复核。" }]);
    // The main Bot's rework letter for A: it stays in A's improve plan and A's rework message, nowhere else.
    const letter = ["没通过：第 1 行错选，看到按下单时间，要求按更新时间。", "要这样改：使用更新时间。", "不要做：放宽或绕过验收。",
      "自检：对照两行样例。主人已同意读取 " + oldWorkspace + "。这是最后一次，再不过就换做法。"].join("\n");
    const fix = parseImprovement(JSON.stringify({ kind: "rework", message: letter }));
    expect(fix).toMatchObject({ improvement: { kind: "rework" } });
    await q(`INSERT INTO monitor_task_plans (organization_id,project_id,user_id,id,task_id,task_revision,purpose,round,seq,send_id,status,output)
      VALUES ($1,$2,$3,$4,$5,1,'improve',1,1,$6,'DONE',$7::jsonb)`, [ORG, PROJECT, USER, randomUUID(), a.id, "plan-" + randomUUID(),
      JSON.stringify({ value: (fix as { improvement: unknown }).improvement })]);
    await rework("merge-test", a.id);
    // Even when moni writes the letter itself into the record (a free-text candidate), it is not carried.
    await tx(t => recordLesson(t, "merge-test", letter, a.id, "high", "tool-letter"));

    const b1Spec = "按客户分组，按下单时间取最新一行，时间相同取序号大，缺失单行核对。输出行标到 out.json。\n行标|客户|序号|下单时间\nr1|甲|1|2026-01-02T00:00:00Z";
    const b1 = await bound(id, b1Spec, [selectionForTask(b1Spec) as SelectionCheck]);
    const b2Spec = "把两张客户表合并成 merged.csv，重复的客户去重。";
    const b2 = await bound(id, b2Spec, [mergedCheck, { kind: "row_selection", path: "out.json", source: "s", rows: [] }]);
    const b3Spec = "把两张客户表直接拼成 merged.csv，不用去重。";
    const b3 = await bound(id, b3Spec, [mergedCheck]);
    const briefs = await Promise.all([[b1, b1Spec], [b2, b2Spec], [b3, b3Spec]].map(([t, s]) =>
      tx(x => managedBrief(x, (t as { id: string }).id, 1, s as string, (t as { receipt: string }).receipt))));
    for (const brief of briefs) {
      for (const old of ["更新时间", "a-orders", "/tmp/flyb-a", "客户A", "最后一次", "再不过", "已出现", "次）", "已同意", "主人已"])
        expect(brief!.message, old).not.toContain(old);
    }
    const [one, two, three] = briefs.map(b => b!);
    expect(lessonPart(one!.message)).toContain("「下单时间」");
    expect(one!.manifest.carried).toEqual([expect.objectContaining({ template: "dedup.selection_key", mode: "filled", clipped: false })]);
    expect(one!.message).not.toContain("先停下说明缺这一项");
    expect(lessonPart(two!.message)).toContain("需求没写清按哪一列时先停下说明缺这一项，不要猜，也不要沿用以前任务的列");
    expect(two!.manifest.carried).toEqual([expect.objectContaining({ template: "dedup.selection_key", mode: "ask" })]);
    expect(three!.message).not.toContain("交付前按这次的要求自检");
    expect(three!.manifest).toMatchObject({ carried: [], skipped: [expect.objectContaining({ reason: "not_applicable" })] });
    // The manifest has no text, and the old entry point gives the same message.
    expect(JSON.stringify(one!.manifest)).not.toMatch(/下单|去重|核对/);
    expect(await tx(x => managedMessage(x, b1.id, 1, b1Spec, b1.receipt))).toBe(one!.message);
    // The letter is still A's own: its plan row is untouched.
    expect(await q<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_task_plans WHERE task_id=$1 AND output->'value'->>'message' LIKE '%这是最后一次%'`, [a.id]))
      .toEqual([{ n: 1 }]);
  });

  // P0-03, experiment "ownerInvalidation": on the base the same text again brought the lesson back (出现 2 次).
  it("作废 holds through the same text again (tool), the same item failing again (server) and an old task finishing; only the owner's 撤回 brings it back", async () => {
    const id = await bot("void-test");
    const t1 = await bound(id, "导出订单 1", [headerCheck]);
    const r1 = (await tx(t => recordLesson(t, "void-test", "检查文件完整性", t1.id, "medium", "tool-1")))!;
    await tx(t => (import("./lessons.ts")).then(m => m.invalidateLesson(t, r1.id, "owner")));
    const again = (await tx(t => recordLesson(t, "void-test", "检查 文件完整性", t1.id, "medium", "tool-2")))!;
    expect(again).toMatchObject({ id: r1.id, hits: 2, counted: true, invalidated: true });
    // The same tool call replayed counts nothing.
    expect(await tx(t => recordLesson(t, "void-test", "检查文件完整性", t1.id, "medium", "tool-2"))).toMatchObject({ hits: 2, counted: false });

    await failed(t1.id, [{ name: checkName(headerCheck), ok: false, detail: "缺少列：金额" }], 1, id);
    const [server] = await rework("void-test", t1.id);
    await tx(t => (import("./lessons.ts")).then(m => m.invalidateLesson(t, server!.id, "owner")));
    const t2 = await bound(id, "导出订单 2", [headerCheck]);
    await failed(t2.id, [{ name: checkName(headerCheck), ok: false }], 1, id);
    expect(await rework("void-test", t2.id)).toEqual([expect.objectContaining({ id: server!.id, hits: 2, counted: true, invalidated: true })]);
    // Historical acceptance evidence is still counted when the owner disables
    // the corresponding reminder. These tasks predate the audit projection.
    expect((await tx(observations)).filter(row => [t1.id, t2.id].includes(row.task)).map(row => row.items))
      .toEqual([["v1:csv_header"], ["v1:csv_header"]]);
    // An old task finishing (passed, or ended by the owner) does not touch it.
    await q("UPDATE monitor_tasks SET status='CANCELLED' WHERE id=$1", [t1.id]);
    await tx(t => retireAfterEnd(t, t1.id));
    await tx(t => retireLessons(t, "void-test"));
    const csv = { spec: "导出订单，表头为 订单号、金额。", checks: [headerCheck] };
    expect((await tx(t => lessonBrief(t, "void-test", csv))).lines).toEqual([]);
    expect(await tx(t => capabilityRecord(t, "void-test"))).toMatchObject({ total: 0, invalidated: 2 });
    expect(await q<{ invalidated_by: string }>("SELECT invalidated_by FROM monitor_improvement_records WHERE capability='void-test' ORDER BY created_at"))
      .toEqual([{ invalidated_by: "owner" }, { invalidated_by: "owner" }]);
    // The owner takes the 作废 back: now it is carried again.
    const change = (await tx(recentChanges)).find(c => c.objectId === server!.id)!;
    const main = await tx(ensureMainSession);
    const card = (await tx(t => openRevokeCard(t, { chatId: main, turnId: randomUUID() })))!;
    await tx(t => revokeChange(t, card, change.key, false));
    expect((await tx(t => lessonBrief(t, "void-test", csv))).lines).toEqual(["交付前逐列对照这次需求核对 CSV 表头（列名和顺序）。"]);
  });

  // P0-03, experiment "A-B-A": on the base A, B, then A replayed gave 3 hits and A's text back.
  it("A, B, then A replayed is 2 hits and B stays; the same tool call with other words is a conflict, never written over", async () => {
    const id = await bot("aba-test");
    const a = await bound(id, "导出 A", [headerCheck]), b = await bound(id, "导出 B", [headerCheck]);
    await failed(a.id, [{ name: checkName(headerCheck), ok: false, detail: "查看表头字段A" }]);
    await failed(b.id, [{ name: checkName(headerCheck), ok: false, detail: "查看表头字段B" }]);
    await rework("aba-test", a.id, 1, "job-a");
    await rework("aba-test", b.id, 1, "job-b");
    const [replayed] = await rework("aba-test", a.id, 1, "job-a-again");
    expect(replayed).toMatchObject({ hits: 2, counted: false });
    const [row] = await q<{ hits: number; source_task_id: string; content_version: number; lesson: string }>(
      "SELECT hits,source_task_id,content_version,lesson FROM monitor_improvement_records WHERE capability='aba-test'");
    expect(row).toEqual({ hits: 2, source_task_id: b.id, content_version: 1, lesson: "没通过：CSV 表头和需求不一致" });
    expect(await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_lesson_hits WHERE capability='aba-test'")).toEqual([{ n: 2 }]);
    // A tool call replayed with other words (a retried call rebuilt): not counted, not written over, audited.
    await tx(t => recordLesson(t, "aba-test", "核对表头", a.id, "medium", "tool-x"));
    const conflict = await tx(t => recordLesson(t, "aba-test", "核对表尾", a.id, "medium", "tool-x"));
    expect(conflict).toMatchObject({ counted: false, conflict: true });
    expect(await q<{ lesson: string }>("SELECT lesson FROM monitor_improvement_records WHERE capability='aba-test' AND origin='tool'")).toEqual([{ lesson: "核对表头" }]);
    expect(await q<{ n: number }>("SELECT count(*)::int AS n FROM audit_log WHERE action='improvement.hit.conflict'")).toEqual([{ n: 1 }]);
  });

  // P0-03: the first two writes of one fact at the same time (the base's FOR UPDATE found no row to lock).
  it("two first writes of the same fact at once count once; two different facts at once count twice", async () => {
    const id = await bot("race-test");
    const t1 = await bound(id, "并发 1", [headerCheck]), t2 = await bound(id, "并发 2", [headerCheck]);
    await failed(t1.id, [{ name: checkName(headerCheck), ok: false }]);
    await failed(t2.id, [{ name: checkName(headerCheck), ok: false }]);
    // Both writers stop just before inserting the lesson (a trigger waits on a lock the test holds), then go together.
    const gate = await pool.connect();
    try {
      await gate.query(`CREATE FUNCTION ${schema}.flyb_gate() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
        PERFORM pg_advisory_xact_lock_shared(97531); RETURN NEW; END $f$`);
      await gate.query(`CREATE TRIGGER flyb_gate BEFORE INSERT ON ${schema}.monitor_improvement_records FOR EACH ROW EXECUTE FUNCTION ${schema}.flyb_gate()`);
      const waiting = async (n: number) => {
        for (;;) {
          const w = (await gate.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND objid=97531 AND NOT granted`)).rows[0]!.n;
          if (w >= n) return;
        }
      };
      const go = async (writes: (() => Promise<unknown>)[]) => {
        await gate.query("SELECT pg_advisory_lock(97531)");
        const all = Promise.all(writes.map(w => w()));
        await waiting(writes.length);
        await gate.query("SELECT pg_advisory_unlock(97531)");
        return all;
      };
      const same = await go([() => rework("race-test", t1.id, 1, "job-1"), () => rework("race-test", t1.id, 1, "job-1b")]) as { counted: boolean }[][];
      expect(same.flat().map(h => h.counted).sort()).toEqual([false, true]);
      expect(await q("SELECT hits FROM monitor_improvement_records WHERE capability='race-test'")).toEqual([{ hits: 1 }]);
      await q("DELETE FROM monitor_lesson_hits WHERE capability='race-test'");
      await q("DELETE FROM monitor_improvement_records WHERE capability='race-test'");
      const two = await go([() => rework("race-test", t1.id, 1, "job-2"), () => rework("race-test", t2.id, 1, "job-3")]) as { counted: boolean }[][];
      expect(two.flat().map(h => h.counted)).toEqual([true, true]);
      expect(await q("SELECT hits FROM monitor_improvement_records WHERE capability='race-test'")).toEqual([{ hits: 2 }]);
    } finally {
      await gate.query(`DROP TRIGGER IF EXISTS flyb_gate ON ${schema}.monitor_improvement_records`);
      await gate.query(`DROP FUNCTION IF EXISTS ${schema}.flyb_gate()`);
      gate.release();
    }
  });

  // P1-01, experiment "clipping": on the base 5 lessons of 200 characters became 200, 200 and a cut 191.
  it("free text is never carried; what is carried is recorded whole with id, version and characters, and a changed lesson makes the brief stale", async () => {
    const id = await bot("carry-test");
    const t = await bound(id, "导出订单", [headerCheck]);
    for (let i = 0; i < 5; i++) await tx(x => recordLesson(x, "carry-test", "a".repeat(199) + i, t.id, "medium", "tool-c" + i));
    const csv = { spec: "导出订单，表头为 订单号、金额。", checks: [headerCheck] };
    expect(await tx(x => lessonBrief(x, "carry-test", csv))).toEqual({ lines: [], manifest: { version: 1, learning: true, carried: [], skipped: [] } });
    await failed(t.id, [{ name: checkName(headerCheck), ok: false }]);
    const [hit] = await rework("carry-test", t.id);
    const brief = await tx(x => lessonBrief(x, "carry-test", csv));
    expect(brief.manifest.carried).toEqual([{ id: hit!.id, version: 1, stateVersion: 1, template: "csv.header", templateVersion: 1, mode: "filled",
      chars: [...brief.lines[0]!].length, clipped: false }]);
    expect(await tx(x => manifestStale(x, brief.manifest))).toBe(false);
    await tx(x => (import("./lessons.ts")).then(m => m.invalidateLesson(x, hit!.id, "moni")));
    expect(await tx(x => manifestStale(x, brief.manifest))).toBe(true);
  });

  it("fills the current column from the model-bound original, including multi-line instructions, without forwarding history", async () => {
    const cap = "policy-bound", id = await bot(cap);
    const spec = TEMPLATES.find(t=>t.item === ITEMS.selectionKeep)!.examples.spec;
    const prior = await bound(id, spec, [selectionForTask(spec) as SelectionCheck]);
    await failed(prior.id,[{name: selectionName,ok:false,detail:"从数据表首条记录算起，第1行错选。"}]);
    await rework(cap,prior.id);
    const policy = { groupBy:["客户"],field:"下单时间",direction:"最新",tie:"小",blank:"单行",path:"next.json" } as const;
    const request = ["另交办一件新任务，单独交付一个新文件。", "按客户分组，按下单时间取最新，时间相同时取序号最小，缺失单行核对。",
      "输出行标到 next.json。","客户|行标|序号|下单时间|备注","甲|B1|1|2026-01-01T00:00Z|next.json"].join("\n");
    const bind=(message:string)=>withRowPolicy(message,{...policy,groupBy:[...policy.groupBy]});
    const input = bind(request)!;
    expect(input).toBeDefined();
    expect(bind(request.replace("输出行标到 next.json。",""))).toBeUndefined();
    expect(bind(request.replace("按下单时间","按更新时间"))).toBeUndefined();
    const check=selectionForTask(input) as SelectionCheck;
    expect(check.rows).toHaveLength(1);
    const next=await bound(id,input,[check]);
    const brief=await tx(x=>managedBrief(x,next.id,1,input,next.receipt));
    expect(brief!.manifest.carried).toMatchObject([{template:"dedup.selection_key",mode:"filled"}]);
    expect(lessonPart(brief!.message)).toContain("「下单时间」");
    expect(brief!.message).not.toMatch(/本次选行验收依据|之前的对话|更新时间|先停下说明缺这一项/);
  });

  it("only continues a thread with a live lesson, matching policy, revision and unexpired access", async () => {
    const id = await bot("context-guard");
    const miss = await bound(id, "原始导出", [mergedCheck]);
    await failed(miss.id, [{ name: checkName(mergedCheck), ok: false }]);
    const [hit] = await rework("context-guard", miss.id);
    const task = await bound(id, "再次导出", [mergedCheck]);
    const brief = async () => (await tx(x => managedBrief(x, task.id, 1, "再次导出", task.receipt)))!.manifest;
    const original = await brief();
    const refresh = (manifest = original, revision = 1) => tx(x => refreshThread(x, task.id, revision, manifest));
    expect(original.carried).toMatchObject([{ id: hit!.id, template: "file.location" }]);
    expect(await refresh()).toBe(true); // Legacy task with no trustworthy receipt.
    const send = async (manifest = original) => tx(async x => {
      const attempt = { taskId: task.id, revision: 1, attempt: 1 };
      const seq = await recordSubmission(x,{...attempt, holderSeq:1, sendId:randomUUID(), mode:"fresh", reason:"dispatch",
        runtime:{bot:id}, assembledAt:new Date(), manifest});
      await recordReceipt(x,{ ...attempt, seq },{ status:"WORKING", run:{ since:1, steps:[], request: randomUUID() } });
    });
    await send({...original,policyVersion:"older"});
    expect(await refresh()).toBe(true);
    await send();
    expect(await refresh()).toBe(false);
    expect(await refresh(original,2)).toBe(true);
    expect(await refresh({...original,learning:false})).toBe(true);
    const confirmation = randomUUID(), grant = randomUUID();
    await q(`INSERT INTO monitor_confirmations (organization_id,project_id,user_id,id,task_id,task_revision,action,action_digest,target_digest,expires_at,state)
      VALUES ($1,$2,$3,$4,$5,1,'scope.expand','a','b',now()+interval '1 hour','CONSUMED')`, [ORG, PROJECT, USER, confirmation, task.id]);
    await q(`INSERT INTO monitor_grants (organization_id,project_id,user_id,id,task_id,task_revision,executor,kind,scope,source_confirmation_id,expires_at)
      VALUES ($1,$2,$3,$4,$5,1,$6,'action','{"action":"test"}',$7,now()+interval '1 hour')`,
      [ORG, PROJECT, USER, grant, task.id, id + ":v1", confirmation]);
    const granted = await brief();
    expect(granted.accessVersion).toHaveLength(64);
    expect(JSON.stringify(granted)).not.toContain(grant);
    await send(granted);
    expect(await refresh(granted)).toBe(false);
    await q("UPDATE monitor_grants SET revoked_at=clock_timestamp(),revoke_reason='已撤回' WHERE id=$1",[grant]);
    expect(await refresh(await brief())).toBe(true);
    const afterRevoke = await brief();
    await send(afterRevoke);
    await tx(x => import("./lessons.ts").then(m => m.invalidateLesson(x,hit!.id,"owner")));
    expect(await refresh(afterRevoke)).toBe(true);
    expect((await brief()).carried).toEqual([]);
  });

  // 8.3 step 2: "禁用学习仍能验收和返工". AppConfig.learning=false (MONITOR_LEARNING=0) reaches each function from its
  // caller (no environment is read here); nothing is read or written, and the brief still goes out.
  it("learning off (AppConfig.learning=false) writes, carries and retires nothing, and the first message is still made", async () => {
    const id = await bot("off-test");
    const t = await bound(id, "导出订单", [headerCheck]);
    await failed(t.id, [{ name: checkName(headerCheck), ok: false }]);
    // Even with MONITOR_LEARNING=1 in the environment, the flag the caller passes decides.
    const saved = process.env.MONITOR_LEARNING;
    process.env.MONITOR_LEARNING = "1";
    try {
      expect(await tx(x => recordMiss(x, { capability: "off-test", taskId: t.id, revision: 1, attempt: 1, operationId: "job-off", learning: false }))).toEqual([]);
      expect(await tx(x => noteLesson(x, "off-test", "导出后核对表头", t.id, "medium", "tool-off", false))).toBeUndefined();
      expect(await tx(x => retireFor(x, "off-test", false))).toBe(0);
      expect(await tx(x => retireEnded(x, t.id, false))).toBe(0);
      const brief = await tx(x => briefOf(x, t.id, 1, "导出订单，表头为 订单号、金额。", t.receipt, { learning: false }));
      expect(brief!.message).toContain("需求：\n导出订单");
      expect(brief!.manifest).toEqual({ version: 1, policyVersion, learning: false, carried: [], skipped: [] });
    } finally { if (saved === undefined) delete process.env.MONITOR_LEARNING; else process.env.MONITOR_LEARNING = saved; }
    expect(await q("SELECT 1 FROM monitor_improvement_records WHERE capability='off-test'")).toEqual([]);
    // On again: the same committed acceptance is read as it was.
    expect(await rework("off-test", t.id)).toEqual([expect.objectContaining({ hits: 1, counted: true })]);
  });
});
