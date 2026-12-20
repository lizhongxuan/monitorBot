import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { acceptTask, ensureMainSession, handoverSpec, revisedSpec } from "../tasks.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { openRevokeCard, recentChanges, restoreRevocation, revokeChange } from "../revoke.ts";
import { checkName, INPUTS_CHANGED } from "./acceptance.ts";
import { selectionName } from "./selection.ts";
import type { Check } from "./spec.ts";
import { capabilityRecord, checkItems, fitTemplates, invalidateLesson, ITEMS, lessonBrief as briefFor, LESSONS_CHARS, recordReworkLesson as recordMiss,
  requirementFacts, retireLessons as retireFor, RETIRE_AFTER, scorecard, scorecardWords } from "./lessons.ts";

// Learning on, as loadConfig sets AppConfig.learning by default (flywheel-guard.test.ts covers it off).
const lessonBrief = (tx: StoreTransaction, capability: string, current: Parameters<typeof briefFor>[2]) => briefFor(tx, capability, current, true);
const carriedLessons = async (tx: StoreTransaction, capability: string, current: Parameters<typeof briefFor>[2] = { spec: "", checks: [] }) =>
  (await lessonBrief(tx, capability, current)).lines;
const recordReworkLesson = (tx: StoreTransaction, m: Omit<Parameters<typeof recordMiss>[1], "learning">) => recordMiss(tx, { ...m, learning: true });
const retireLessons = (tx: StoreTransaction, capability: string, bot?: { id: string; name: string }) => retireFor(tx, capability, true, bot);

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };

const headerCheck: Check = { kind: "csv_header", path: "orders.csv", columns: ["订单号", "金额"] };
const fileCheck: Check = { kind: "file_exists", path: "summary.md" };
const rowCheck: Check = { kind: "row_selection", path: "out.json", source: "s", rows: [] };

describe("D6 lessons: pure parts", () => {
  it("an acceptance's items come from its frozen checks, matched by the verifier's own names, never from free text", () => {
    const items = checkItems([headerCheck, fileCheck], [{ name: checkName(headerCheck), ok: false, detail: "缺少列：金额" }, { name: checkName(fileCheck), ok: true }]);
    expect([...items]).toEqual([["v1:csv_header", false], ["v1:file_exists", true]]);
    // Another path or other columns are the same item; a result with no frozen check says nothing.
    expect(checkItems([{ kind: "csv_header", path: "b.csv", columns: ["x"] }], [{ name: "CSV 表头含 x（b.csv）", ok: false }]).get("v1:csv_header")).toBe(false);
    expect(checkItems([fileCheck], [{ name: "文件存在 other.md", ok: false }]).size).toBe(0);
    // The verifier refused because frozen inputs changed: only that item, the checks themselves were not judged.
    expect([...checkItems([headerCheck], [{ name: INPUTS_CHANGED, ok: false }])]).toEqual([[ITEMS.inputsChanged, false]]);
  });
  it("a row selection tells a wrong pick from a missed review (8.3 step 2: one check name could not)", () => {
    const sel = (detail: string, ok = false) => Object.fromEntries(checkItems([rowCheck], [{ name: selectionName, ok, detail }]));
    expect(sel("从数据表首条记录算起，第2行错选，第3行漏选。请按组复核。")).toEqual({
      [ITEMS.selectionKeep]: false, [ITEMS.selectionReview]: true, [ITEMS.selectionIgnore]: true, [ITEMS.selectionOutput]: true });
    expect(sel("从数据表首条记录算起，第4行独立核对遗漏。请按组复核。")).toMatchObject({ [ITEMS.selectionKeep]: true, [ITEMS.selectionReview]: false });
    // Both at once: both items failed.
    expect(sel("从数据表首条记录算起，第1行错选，第4行比较列缺失应核对。请按组复核。")).toMatchObject({ [ITEMS.selectionKeep]: false, [ITEMS.selectionReview]: false });
    // A bad file says nothing about which rows were right.
    expect(sel("结果须为单个 JSON 对象，keep 和 review 是互不重复的行标字符串数组，ask 为 false。")).toEqual({ [ITEMS.selectionOutput]: false });
    // 12 rows listed is where the verifier stops: what is not listed was not judged.
    const twelve = "从数据表首条记录算起，" + Array.from({ length: 12 }, (_, i) => `第${i + 1}行错选`).join("，") + "。请按组复核。";
    expect(sel(twelve)).toEqual({ [ITEMS.selectionKeep]: false, [ITEMS.selectionOutput]: true });
    expect(sel("", true)).toMatchObject({ [ITEMS.selectionKeep]: true, [ITEMS.selectionReview]: true });
  });
  it("the facts a template reads come from this requirement only: table, policy line, plain words, a ruled-out dedupe", () => {
    const table = "合并两张表\n逐组去重结果：out.json\n客户|比较列|取值|并列序号|缺失范围\n甲|下单时间|最新|大|单行\n乙|下单时间|最新|大|单行\n行标|客户|序号|状态|下单时间\nr1|甲|1|有效|2026-01-01T00:00:00Z";
    expect(requirementFacts(table, [rowCheck])).toEqual({ dedup: { columns: ["下单时间"] } });
    expect(requirementFacts("按客户分组，按更新时间取最新一行，时间相同取序号大，缺失单行核对。输出行标到 out.json。\n行标|客户|序号|更新时间", [rowCheck]))
      .toEqual({ dedup: { columns: ["更新时间"] } });
    // R2c (r17b): the policy line is read the way the row check reads it: the owner's own line of a hand-over that
    // carried earlier turns, and the column after a closed change (S4), never the first line of the wrapped text.
    const policy = "按客户分组，按更新时间取最新一行，时间相同取序号大，缺失单行核对。输出行标到 out.json。\n行标|客户|序号|更新时间|下单时间\nr1|甲|1|2026-01-01T00:00:00Z|2026-01-01T00:00:00Z";
    const wrapped = handoverSpec(policy, [{ said: "你好", answer: "你好" }], "主助手");
    expect(requirementFacts(wrapped, [rowCheck])).toEqual({ dedup: { columns: ["更新时间"] } });
    expect(requirementFacts(revisedSpec(wrapped, 2, "改成按下单时间取最新"), [rowCheck])).toEqual({ dedup: { columns: ["下单时间"] } });
    expect(requirementFacts("把两份表合起来，重复的客户只留一条", [fileCheck])).toEqual({ dedup: { columns: null } });
    expect(requirementFacts("合并两张表，去重", [])).toEqual({ dedup: { columns: null } });
    expect(requirementFacts("每个客户保留最新一条", [fileCheck])).toEqual({ dedup: { columns: null } });
    for (const s of ["合并两张表，不用去重", "合并，无需去重，保留全部", "两张表直接拼起来", "合并后不去重", "别去重，全部保留"])
      expect(requirementFacts(s, [fileCheck]), s).toEqual({});
    // A ruled-out dedupe and a later one, or the other way round: the later one counts.
    expect(requirementFacts("先不用去重。\n\n【第 2 版修改，与上文冲突时以此为准】\n按客户去重", [fileCheck])).toEqual({ dedup: { columns: null } });
    expect(requirementFacts("按客户去重。\n\n【第 2 版修改，与上文冲突时以此为准】\n不用去重了", [fileCheck])).toEqual({});
    expect(requirementFacts("导出订单", [headerCheck])).toEqual({ csvHeader: true });
  });
  it("only carries JSON and command reminders for matching frozen checks, without filenames or command text", () => {
    const rows = ["v1:json_field", "v1:exit_code"].map((check_key, i) => ({ id: String(i), check_key, content_version: 1, state_version: 1 }));
    const json: Check = { kind: "json_field", path: "private.json", field: "unshared", equals: 42 };
    const command: Check = { kind: "exit_code", command: ["node", "private.js"], expected: 0 };
    const brief = (checks: Check[]) => fitTemplates(rows, requirementFacts("JSON exit_code private.js", checks));
    expect(brief([]).lines).toEqual([]);
    expect(brief([json]).manifest.carried.map(c => c.template)).toEqual(["json.value"]);
    expect(brief([command]).manifest.carried.map(c => c.template)).toEqual(["command.inputs"]);
    const both = brief([command, json]);
    expect(both.lines).toHaveLength(2);
    expect(both.lines.join("")).not.toMatch(/private|unshared|42/);
  });

  it("a line goes whole or not at all: at most 5 lines and 600 characters, one per template, never cut", () => {
    const rows = [ITEMS.selectionKeep, "v1:csv_header", ITEMS.selectionKeep].map((k, i) => ({ id: "l" + i, check_key: k, content_version: 1, state_version: 1 }));
    const both = fitTemplates(rows, { dedup: { columns: ["下单时间"] }, csvHeader: true });
    expect(both.lines).toHaveLength(2);
    expect(both.lines.join("")).not.toContain("…");
    expect(both.manifest.carried.map(c => [c.id, c.template, c.mode, c.chars, c.clipped])).toEqual([
      ["l0", "dedup.selection_key", "filled", [...both.lines[0]!].length, false], ["l1", "csv.header", "filled", [...both.lines[1]!].length, false]]);
    expect(both.manifest.skipped).toEqual([{ id: "l2", version: 1, reason: "same_template" }]);
    expect(both.lines.reduce((n, l) => n + [...l].length + 3, 0)).toBeLessThanOrEqual(LESSONS_CHARS);
    expect(fitTemplates(rows, {}).lines).toEqual([]);
  });
  it("D7 in words for moni: four numbers, no rate, a note under 20 tasks", () => {
    expect(scorecardWords({ tasks: 12, firstPass: 8, reworks: 6, lastFailedAt: "2026-12-15T08:20:00.000Z" }))
      .toBe("这类活完成 12 个，一次通过 8 个，返工 6 次，最近一次验收不通过 2026-12-15 08:20（UTC）；不到 20 个，只作参考");
    expect(scorecardWords({ tasks: 25, firstPass: 25, reworks: 0, lastFailedAt: null })).not.toMatch(/%|率|参考/);
  });
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("D6 改进档案 + D7 评价账 (database)", () => {
  const schema = "d6d7_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const q = async <T extends object>(sql: string, args: unknown[] = []) => (await tx(t => t.query<T>(sql, args))).rows;
  const task = async (title: string) => (await tx(t => acceptTask(t, { requestId: randomUUID(), message: title }, null))).task.id;
  const bot = async (capability: string, name: string, status = "ACTIVE") => {
    const id = randomUUID();
    await tx(async t => {
      await t.query(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes)
        VALUES ($1,$2,$3,$4,$5,$6,'导出订单',$7,60)`, [ORG, PROJECT, USER, id, capability, name, status]);
      await t.query(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
        VALUES ($1,$2,$3,$4,1,$5,'{}'::jsonb,'h','ACTIVE')`, [ORG, PROJECT, USER, id, randomUUID()]);
    });
    return id;
  };
  // One acceptance of one attempt, as runner.check writes it: the frozen checks, the verdict and the run.
  const accepted = async (botId: string | null, taskId: string, attempt: number, verdict: "PASSED" | "FAILED", rework: number, revision = 1,
    evidence: { name: string; ok: boolean; detail?: string }[] = [], checks: Check[] = [headerCheck]) => tx(async t => {
    await t.query(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,2,'/tmp/x') ON CONFLICT DO NOTHING`, [ORG, PROJECT, USER, taskId, revision, JSON.stringify(checks)]);
    const results = evidence.length ? evidence : checks.map(c => ({ name: checkName(c), ok: verdict === "PASSED" }));
    await t.query(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,managed_bot_id,managed_version,verdict,checks)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$10::jsonb)`, [ORG, PROJECT, USER, randomUUID(), taskId, revision, attempt, botId, verdict, JSON.stringify(results)]);
    if (botId) await t.query(`INSERT INTO monitor_managed_bot_runs (organization_id,project_id,user_id,id,managed_bot_id,version,kind,task_id,task_revision,attempt,send_id,status,rework,finished_at,evidence)
      VALUES ($1,$2,$3,$4,$5,1,'task',$6,$7,$8,$9,$10,$11,clock_timestamp(),$12::jsonb)`, [ORG, PROJECT, USER, randomUUID(), botId, taskId, revision, attempt, randomUUID(), verdict, rework,
      JSON.stringify(results)]);
  });
  const missHeader = (botId: string | null, taskId: string, attempt = 1, rework = 0) =>
    accepted(botId, taskId, attempt, "FAILED", rework, 1, [{ name: checkName(headerCheck), ok: false, detail: "缺少列：金额" }]);
  const rework = (capability: string, taskId: string, attempt = 1, revision = 1) =>
    tx(t => recordReworkLesson(t, { capability, taskId, revision, attempt, operationId: "job-" + taskId + attempt }));
  const csvTask = { spec: "导出订单，表头为 订单号、金额。", checks: [headerCheck] };

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    await tx(ensureMainSession);
  }, 60_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("the same failed item in two tasks counts up to hits=2; a replayed job counts nothing; the next task carries the template, not a count", async () => {
    const t1 = await task("导出订单 1"), t2 = await task("导出订单 2");
    await missHeader(null, t1);
    const [first] = await rework("lesson-export", t1);
    expect(first).toMatchObject({ hits: 1, counted: true });
    // The same job retried (a lease lost after the write): nothing counts twice.
    expect(await rework("lesson-export", t1)).toEqual([expect.objectContaining({ id: first!.id, hits: 1, counted: false })]);
    await missHeader(null, t2);
    expect(await rework("lesson-export", t2)).toEqual([expect.objectContaining({ id: first!.id, hits: 2, counted: true })]);
    const [row] = await q<{ lesson: string; hits: number; source_task_id: string; check_key: string; origin: string }>(
      "SELECT lesson,hits,source_task_id,check_key,origin FROM monitor_improvement_records WHERE id=$1", [first!.id]);
    expect(row).toEqual({ lesson: "没通过：CSV 表头和需求不一致", hits: 2, source_task_id: t2, check_key: "v1:csv_header", origin: "acceptance" });
    expect(await tx(t => carriedLessons(t, "lesson-export", csvTask))).toEqual(["交付前逐列对照这次需求核对 CSV 表头（列名和顺序）。"]);
    // A task the template does not fit carries nothing; without a requirement, nothing either.
    expect(await tx(t => carriedLessons(t, "lesson-export", { spec: "写摘要", checks: [fileCheck] }))).toEqual([]);
    expect(await tx(t => carriedLessons(t, "lesson-export"))).toEqual([]);
    // An attempt that passed, or a different miss, is not this lesson.
    const t3 = await task("导出订单 3");
    await accepted(null, t3, 1, "FAILED", 0, 1, [{ name: checkName(fileCheck), ok: false }], [fileCheck]);
    expect(await rework("lesson-export", t3)).toEqual([expect.objectContaining({ hits: 1, counted: true })]);
    expect(await rework("lesson-export", t3, 2)).toEqual([]);
    expect(await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_improvement_records WHERE capability='lesson-export'")).toEqual([{ n: 2 }]);
  });

  it("D7: the view's four numbers match the runs counted by hand, by capability, and survive a rebuilt sub-Bot", async () => {
    const old = await bot("score-export", "订单导出", "RECLAIMED");
    const a = await task("评价 a"), b = await task("评价 b"), c = await task("评价 c");
    await accepted(old, a, 1, "FAILED", 0);
    await accepted(old, a, 2, "FAILED", 1);
    await accepted(old, a, 3, "PASSED", 2);
    await accepted(old, b, 1, "PASSED", 0);
    // The sub-Bot was rebuilt: a new one of the same capability goes on counting.
    const fresh = await bot("score-export", "订单导出");
    await accepted(fresh, c, 1, "FAILED", 0);
    await accepted(fresh, c, 2, "PASSED", 1);
    // By hand: 3 tasks passed; only b passed first time; reworks 2 (a) + 1 (c); the newest failure is c's first attempt.
    const [lastFail] = await q<{ at: Date }>("SELECT max(checked_at) AS at FROM monitor_task_acceptance_results WHERE task_id=$1 AND verdict='FAILED'", [c]);
    expect(await tx(t => scorecard(t, "score-export"))).toEqual({ tasks: 3, firstPass: 1, reworks: 3, lastFailedAt: lastFail!.at.toISOString() });
    expect(await tx(t => scorecard(t, "never-used"))).toEqual({ tasks: 0, firstPass: 0, reworks: 0, lastFailedAt: null });
    // Lessons are kept by capability too: what the old sub-Bot learned shows on the new one's page.
    await rework("score-export", a);
    const record = await tx(t => capabilityRecord(t, "score-export"));
    expect(record).toMatchObject({ total: 1, scorecard: { tasks: 3 }, lessons: [{ lesson: "没通过：CSV 表头和需求不一致", hits: 1, carried: true, carry: "template", source: "「评价 a」" }] });
  });

  it("another member's records, facts and scorecard are not visible", async () => {
    // The test connection is a superuser (RLS does not apply to it); the app's own role is what the app runs as.
    const asApp = <T>(scope: typeof user, work: (t: StoreTransaction) => Promise<T>) =>
      database.transaction(scope, async t => { await t.query("SET LOCAL ROLE monitor_app"); return work(t); });
    const other = { ...user, userId: "another-member" };
    expect((await asApp(other, t => t.query("SELECT * FROM monitor_bot_scorecard WHERE capability='score-export'"))).rows).toEqual([]);
    expect((await asApp(other, t => t.query("SELECT * FROM monitor_lesson_hits"))).rows).toEqual([]);
    expect((await asApp(other, t => capabilityRecord(t, "score-export"))).total).toBe(0);
    expect(await asApp(other, t => carriedLessons(t, "lesson-export", csvTask))).toEqual([]);
    expect(await asApp(user, t => scorecard(t, "score-export"))).toMatchObject({ tasks: 3, firstPass: 1, reworks: 3 });
    expect((await asApp(user, t => t.query("SELECT 1 FROM monitor_lesson_hits"))).rowCount).toBeGreaterThan(0);
  });

  it("the page shows every lesson, the template ones carried, free text never; 作废 is never a delete and leaves the brief", async () => {
    const t = await task("档案");
    await missHeader(null, t);
    const [made] = await rework("page-export", t);
    const { recordLesson } = await import("../tools/handlers.ts");
    await tx(x => recordLesson(x, "page-export", "交付前跑一遍类型检查", t, "medium", "tool-call-1", true));
    const record = await tx(x => capabilityRecord(x, "page-export"));
    // Newest first at equal hits.
    expect(record.lessons.map(l => [l.lesson, l.carried, l.carry])).toEqual([
      ["交付前跑一遍类型检查", false, "free_text"], ["没通过：CSV 表头和需求不一致", true, "template"]]);
    expect(await tx(x => invalidateLesson(x, made!.id, "owner"))).toEqual({ capability: "page-export" });
    expect(await tx(x => invalidateLesson(x, made!.id, "owner"))).toBeUndefined();
    expect(await tx(x => capabilityRecord(x, "page-export"))).toMatchObject({ total: 1, invalidated: 1 });
    expect((await tx(x => lessonBrief(x, "page-export", csvTask))).lines).toEqual([]);
    expect(await q("SELECT 1 FROM monitor_improvement_records WHERE id=$1", [made!.id])).toHaveLength(1);
  });

  it("retires a lesson after 30 tasks that could check its item without it failing, tells it once, and D5 撤回 puts it back", async () => {
    const id = await bot("retire-export", "退役导出");
    const source = await task("退役 来源");
    await missHeader(id, source);
    const [lesson] = await rework("retire-export", source);
    // The task that made the miss passing later does not count; a task with no header check says nothing about it.
    await accepted(id, source, 2, "PASSED", 1);
    await accepted(id, await task("退役 别的检查"), 1, "PASSED", 0, 1, [], [fileCheck]);
    for (let i = 0; i < RETIRE_AFTER - 1; i++) await accepted(id, await task("退役 " + i), 1, "PASSED", 0);
    expect(await tx(t => retireLessons(t, "retire-export", { id, name: "退役导出" }))).toBe(0);
    await accepted(id, await task("退役 最后一个"), 1, "PASSED", 0);
    expect(await tx(t => retireLessons(t, "retire-export", { id, name: "退役导出" }))).toBe(1);
    expect(await tx(t => retireLessons(t, "retire-export", { id, name: "退役导出" }))).toBe(0);
    expect(await tx(t => carriedLessons(t, "retire-export", csvTask))).toEqual([]);
    expect(await q<{ title: string; target_type: string }>("SELECT title,target_type FROM monitor_reminders WHERE kind='NOTICE' AND target_id=$1", [id]))
      .toEqual([{ title: "子 Bot「退役导出」的改进档案去掉了 1 条：连续 30 个同类活没再犯", target_type: "bot" }]);
    // It is the newest change, so "不对" offers it first; revoking puts it back and starts the count again.
    const change = (await tx(recentChanges)).find(c => c.objectId === lesson!.id)!;
    expect(change).toMatchObject({ type: "lesson", by: "moni", changeClass: "result_preserving", what: expect.stringContaining("自动去掉了一条：没通过：CSV 表头和需求不一致") });
    const main = await tx(ensureMainSession);
    const card = (await tx(t => openRevokeCard(t, { chatId: main, turnId: randomUUID() })))!;
    const done = await tx(t => revokeChange(t, card, change.key, false));
    expect(done.notice).toContain("已撤回");
    expect(await tx(t => carriedLessons(t, "retire-export", csvTask))).toEqual(["交付前逐列对照这次需求核对 CSV 表头（列名和顺序）。"]);
    expect(await tx(t => retireLessons(t, "retire-export"))).toBe(0);
    // Not listed again; 恢复 retires it once more.
    expect((await tx(recentChanges)).some(c => c.objectId === lesson!.id)).toBe(false);
    await tx(t => restoreRevocation(t, done.revocationId, false));
    expect(await tx(t => carriedLessons(t, "retire-export", csvTask))).toEqual([]);
  });

  it("D6: a task the owner ended counts when an acceptance ran on it without the item failing; with it, or with no acceptance, it does not", async () => {
    const id = await bot("ended-export", "结束导出");
    const source = await task("结束 来源");
    await missHeader(id, source);
    await rework("ended-export", source);
    for (let i = 0; i < RETIRE_AFTER - 1; i++) await accepted(id, await task("结束 " + i), 1, "PASSED", 0);
    const ended = async (title: string, evidence?: { name: string; ok: boolean }[]) => {
      const t = await task(title);
      await q("UPDATE monitor_tasks SET managed_bot_id=$2, status='CANCELLED' WHERE id=$1", [t, id]);
      if (evidence) await accepted(id, t, 1, "FAILED", 0, 1, evidence, [headerCheck, { kind: "file_exists", path: "orders.csv" }]);
      return t;
    };
    const { retireAfterEnd } = await import("./lessons.ts");
    // Ended before any acceptance: says nothing about the miss.
    const none = await ended("结束 没验收");
    expect(await tx(t => retireAfterEnd(t, none, true))).toBe(0);
    // Ended after a different miss: the 30th task without this one (with learning off it retires nothing).
    const other = await ended("结束 别的错", [{ name: checkName(headerCheck), ok: true }, { name: "文件存在 orders.csv", ok: false }]);
    expect(await tx(t => retireAfterEnd(t, other, false))).toBe(0);
    expect(await tx(t => retireAfterEnd(t, other, true))).toBe(1);
    expect(await tx(t => carriedLessons(t, "ended-export", csvTask))).toEqual([]);
  });

  it("D6: a task the owner ended after the same item failed (no rework counted it) starts the count from zero", async () => {
    const id = await bot("again-export", "又犯导出");
    const source = await task("又犯 来源");
    await missHeader(id, source);
    await rework("again-export", source);
    for (let i = 0; i < RETIRE_AFTER - 1; i++) await accepted(id, await task("又犯 " + i), 1, "PASSED", 0);
    const again = await task("又犯 被结束");
    await q("UPDATE monitor_tasks SET managed_bot_id=$2, status='CANCELLED' WHERE id=$1", [again, id]);
    await missHeader(id, again);
    const { retireAfterEnd } = await import("./lessons.ts");
    expect(await tx(t => retireAfterEnd(t, again, true))).toBe(0);
    await accepted(id, await task("又犯 之后"), 1, "PASSED", 0);
    expect(await tx(t => retireLessons(t, "again-export"))).toBe(0);
    expect(await tx(t => carriedLessons(t, "again-export", csvTask))).toHaveLength(1);
  });

  it("D5 takes back 作废 and a new lesson; each object only its last change", async () => {
    const t1 = await task("撤回 档案");
    await missHeader(null, t1);
    const [made] = await rework("revoke-export", t1);
    const main = await tx(ensureMainSession);
    let change = (await tx(recentChanges)).find(c => c.objectId === made!.id)!;
    expect(change.what).toContain("记下一条：没通过：CSV 表头和需求不一致");
    let card = (await tx(t => openRevokeCard(t, { chatId: main, turnId: randomUUID() })))!;
    await tx(t => revokeChange(t, card, change.key, false));
    expect(await tx(t => carriedLessons(t, "revoke-export", csvTask))).toEqual([]);
    expect((await tx(recentChanges)).some(c => c.objectId === made!.id)).toBe(false);
    // A second lesson, then the owner marks it invalid on the page: the card offers the 作废, by you.
    const t2 = await task("撤回 档案 2");
    await accepted(null, t2, 1, "FAILED", 0, 1, [{ name: selectionName, ok: false, detail: "从数据表首条记录算起，第1行错选。请按组复核。" }], [rowCheck]);
    const [other] = await rework("revoke-export", t2);
    await tx(t => invalidateLesson(t, other!.id, "owner"));
    const changes = (await tx(recentChanges)).filter(c => c.objectId === other!.id);
    expect(changes).toHaveLength(1);
    change = changes[0]!;
    expect(change).toMatchObject({ by: "you", what: expect.stringContaining("作废了一条：没通过：选错了保留行") });
    card = (await tx(t => openRevokeCard(t, { chatId: main, turnId: randomUUID() })))!;
    await tx(t => revokeChange(t, card, change.key, false));
    const dedupe = { spec: "按客户分组，按下单时间取最新一行，时间相同取序号大，缺失单行核对。输出行标到 out.json。\n行标|客户|序号|下单时间", checks: [rowCheck] };
    expect(await tx(t => carriedLessons(t, "revoke-export", dedupe))).toEqual([expect.stringContaining("「下单时间」")]);
  });
});
