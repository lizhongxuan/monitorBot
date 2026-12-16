import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { acceptTask, ensureMainSession } from "../tasks.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { lessonsFor } from "../tools/handlers.ts";
import { openRevokeCard, recentChanges, restoreRevocation, revokeChange } from "../revoke.ts";
import { capabilityRecord, carriedLessons, fitLessons, invalidateLesson, lessonText, LESSONS_CHARS, patternDigest, recordReworkLesson, retireLessons,
  RETIRE_AFTER, scorecard, scorecardWords } from "./lessons.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };

describe("D6 lessons: pure parts", () => {
  it("the same failed checks are the same miss, whatever the order or spacing", () => {
    expect(patternDigest([{ name: "文件存在 a.csv" }, { name: "CSV 表头含 金额（a.csv）" }]))
      .toBe(patternDigest([{ name: "CSV 表头含  金额（a.csv）" }, { name: "文件存在 a.csv" }, { name: "文件存在 a.csv" }]));
    expect(patternDigest([{ name: "文件存在 a.csv" }])).not.toBe(patternDigest([{ name: "文件存在 b.csv" }]));
  });
  it("moni's rework note is the lesson; without one, what failed; never over 200 characters", () => {
    expect(lessonText("补上表头里的金额列", [{ name: "x" }])).toBe("补上表头里的金额列");
    expect(lessonText("请对照验收证据逐项修正。", [{ name: "CSV 表头含 金额（a.csv）" }])).toBe("没通过：CSV 表头含 金额（a.csv）");
    expect([...lessonText("长".repeat(400), [])].length).toBe(200);
  });
  it("carries at most 5 lessons and 600 characters, the count said when a miss repeated", () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ lesson: `第 ${i} 条：` + "字".repeat(150), hits: 7 - i }));
    const out = fitLessons(rows);
    expect(out.length).toBeLessThanOrEqual(5);
    expect(out.reduce((n, l) => n + [...l].length + 3, 0)).toBeLessThanOrEqual(LESSONS_CHARS);
    expect(fitLessons([{ lesson: "导出后核对表头", hits: 2 }, { lesson: "跑类型检查", hits: 1 }])).toEqual(["导出后核对表头（已出现 2 次）", "跑类型检查"]);
    expect(fitLessons(Array.from({ length: 6 }, (_, i) => ({ lesson: "l" + i, hits: 1 })))).toHaveLength(5);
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
  // One acceptance of one attempt, as runner.check writes it: the run (rework = rounds so far) and the verdict.
  const accepted = async (botId: string, taskId: string, attempt: number, verdict: "PASSED" | "FAILED", rework: number, revision = 1,
    evidence: { name: string; ok: boolean }[] = []) => tx(async t => {
    await t.query(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
      VALUES ($1,$2,$3,$4,$5,'[{"kind":"file_exists","path":"a.csv"}]'::jsonb,2,'/tmp/x') ON CONFLICT DO NOTHING`, [ORG, PROJECT, USER, taskId, revision]);
    await t.query(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,managed_bot_id,managed_version,verdict,checks)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,'[]'::jsonb)`, [ORG, PROJECT, USER, randomUUID(), taskId, revision, attempt, botId, verdict]);
    await t.query(`INSERT INTO monitor_managed_bot_runs (organization_id,project_id,user_id,id,managed_bot_id,version,kind,task_id,task_revision,attempt,send_id,status,rework,finished_at,evidence)
      VALUES ($1,$2,$3,$4,$5,1,'task',$6,$7,$8,$9,$10,$11,clock_timestamp(),$12::jsonb)`, [ORG, PROJECT, USER, randomUUID(), botId, taskId, revision, attempt, randomUUID(), verdict, rework,
      JSON.stringify(evidence)]);
  });
  const header = [{ name: "CSV 表头含 金额（orders.csv）", detail: "缺少列：金额" }];

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    await tx(ensureMainSession);
  }, 60_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("the same miss in two reworks counts up to hits=2; a retried round does not count again; the brief carries it", async () => {
    const t1 = await task("导出订单 1"), t2 = await task("导出订单 2");
    const first = await tx(t => recordReworkLesson(t, { capability: "lesson-export", taskId: t1, attempt: 1, revision: 1, round: 1, note: "补上表头里的金额列", failed: header }));
    expect(first).toMatchObject({ hits: 1 });
    // The same job retried (a lease lost after the write): the round is not counted twice.
    expect(await tx(t => recordReworkLesson(t, { capability: "lesson-export", taskId: t1, attempt: 1, revision: 1, round: 1, note: "补上表头里的金额列", failed: header }))).toBeUndefined();
    const second = await tx(t => recordReworkLesson(t, { capability: "lesson-export", taskId: t2, attempt: 1, revision: 1, round: 1, note: "表头要有金额列，导出后逐列核对", failed: header }));
    expect(second).toMatchObject({ id: first!.id, hits: 2 });
    const [row] = await q<{ lesson: string; hits: number; source_task_id: string; attempt: number; pattern_digest: string }>(
      "SELECT lesson,hits,source_task_id,attempt,pattern_digest FROM monitor_improvement_records WHERE id=$1", [first!.id]);
    expect(row).toMatchObject({ lesson: "表头要有金额列，导出后逐列核对", hits: 2, source_task_id: t2, attempt: 1, pattern_digest: patternDigest(header) });
    expect(await tx(t => lessonsFor(t, "lesson-export"))).toEqual(["表头要有金额列，导出后逐列核对（已出现 2 次）"]);
    // A different miss is a different row.
    await tx(t => recordReworkLesson(t, { capability: "lesson-export", taskId: t2, attempt: 2, revision: 1, round: 2, note: undefined, failed: [{ name: "文件存在 summary.md" }] }));
    expect(await tx(t => carriedLessons(t, "lesson-export"))).toEqual(["表头要有金额列，导出后逐列核对（已出现 2 次）", "没通过：文件存在 summary.md"]);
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
    await tx(t => recordReworkLesson(t, { capability: "score-export", taskId: a, attempt: 1, revision: 1, round: 1, note: "导出后逐列核对表头", failed: header }));
    const record = await tx(t => capabilityRecord(t, "score-export"));
    expect(record).toMatchObject({ total: 1, scorecard: { tasks: 3 }, lessons: [{ lesson: "导出后逐列核对表头", hits: 1, carried: true, source: "「评价 a」" }] });
  });

  it("another member's records and scorecard are not visible", async () => {
    // The test connection is a superuser (RLS does not apply to it); the app's own role is what the app runs as.
    const asApp = <T>(scope: typeof user, work: (t: StoreTransaction) => Promise<T>) =>
      database.transaction(scope, async t => { await t.query("SET LOCAL ROLE monitor_app"); return work(t); });
    const other = { ...user, userId: "another-member" };
    expect((await asApp(other, t => t.query("SELECT * FROM monitor_bot_scorecard WHERE capability='score-export'"))).rows).toEqual([]);
    expect((await asApp(other, t => capabilityRecord(t, "score-export"))).total).toBe(0);
    expect(await asApp(user, t => scorecard(t, "score-export"))).toMatchObject({ tasks: 3, firstPass: 1, reworks: 3 });
  });

  it("the page shows every lesson, the first 5 carried; 作废 is never a delete and leaves the brief", async () => {
    const t = await task("档案 6 条");
    for (let i = 0; i < 6; i++)
      for (let h = 0; h <= (5 - i); h++) await tx(x => recordReworkLesson(x, { capability: "page-export", taskId: t, attempt: 1, revision: 1, round: 10 * i + h,
        note: `第 ${i} 条教训`, failed: [{ name: `检查 ${i}` }] }));
    const record = await tx(x => capabilityRecord(x, "page-export"));
    expect(record.total).toBe(6);
    expect(record.lessons.map(l => [l.lesson, l.hits, l.carried])).toEqual([
      ["第 0 条教训", 6, true], ["第 1 条教训", 5, true], ["第 2 条教训", 4, true], ["第 3 条教训", 3, true], ["第 4 条教训", 2, true], ["第 5 条教训", 1, false]]);
    expect(await tx(x => invalidateLesson(x, record.lessons[0]!.id, "owner"))).toEqual({ capability: "page-export" });
    expect(await tx(x => invalidateLesson(x, record.lessons[0]!.id, "owner"))).toBeUndefined();
    const after = await tx(x => capabilityRecord(x, "page-export"));
    expect(after).toMatchObject({ total: 5, invalidated: 1 });
    expect(after.lessons.every(l => l.carried)).toBe(true);
    expect(await tx(x => carriedLessons(x, "page-export"))).not.toContain("第 0 条教训（已出现 6 次）");
    expect(await q("SELECT 1 FROM monitor_improvement_records WHERE id=$1", [record.lessons[0]!.id])).toHaveLength(1);
  });

  it("retires a lesson after 30 tasks of its capability in a row without the miss, tells it once, and D5 撤回 puts it back", async () => {
    const id = await bot("retire-export", "退役导出");
    const source = await task("退役 来源");
    const lesson = await tx(t => recordReworkLesson(t, { capability: "retire-export", taskId: source, attempt: 1, revision: 1, round: 1, note: "导出前先清空旧文件", failed: header }));
    // The task that made the miss passing later does not count.
    await accepted(id, source, 2, "PASSED", 1);
    for (let i = 0; i < RETIRE_AFTER - 1; i++) await accepted(id, await task("退役 " + i), 1, "PASSED", 0);
    expect(await tx(t => retireLessons(t, "retire-export", { id, name: "退役导出" }))).toBe(0);
    await accepted(id, await task("退役 最后一个"), 1, "PASSED", 0);
    expect(await tx(t => retireLessons(t, "retire-export", { id, name: "退役导出" }))).toBe(1);
    expect(await tx(t => retireLessons(t, "retire-export", { id, name: "退役导出" }))).toBe(0);
    expect(await tx(t => carriedLessons(t, "retire-export"))).toEqual([]);
    expect(await q<{ title: string; target_type: string }>("SELECT title,target_type FROM monitor_reminders WHERE kind='NOTICE' AND target_id=$1", [id]))
      .toEqual([{ title: "子 Bot「退役导出」的改进档案去掉了 1 条：连续 30 个同类活没再犯", target_type: "bot" }]);
    // It is the newest change, so "不对" offers it first; revoking puts it back and starts the count again.
    const change = (await tx(recentChanges)).find(c => c.objectId === lesson!.id)!;
    expect(change).toMatchObject({ type: "lesson", by: "moni", changeClass: "result_preserving", what: expect.stringContaining("自动去掉了一条：导出前先清空旧文件") });
    const main = await tx(ensureMainSession);
    const card = (await tx(t => openRevokeCard(t, { chatId: main, turnId: randomUUID() })))!;
    const done = await tx(t => revokeChange(t, card, change.key, false));
    expect(done.notice).toContain("已撤回");
    expect(await tx(t => carriedLessons(t, "retire-export"))).toEqual(["导出前先清空旧文件"]);
    expect(await tx(t => retireLessons(t, "retire-export"))).toBe(0);
    // Not listed again; 恢复 retires it once more.
    expect((await tx(recentChanges)).some(c => c.objectId === lesson!.id)).toBe(false);
    await tx(t => restoreRevocation(t, done.revocationId, false));
    expect(await tx(t => carriedLessons(t, "retire-export"))).toEqual([]);
  });

  it("D6: a task the owner ended counts when an acceptance ran on it without the miss; with the miss, or with no acceptance, it does not", async () => {
    const id = await bot("ended-export", "结束导出");
    const source = await task("结束 来源");
    await tx(t => recordReworkLesson(t, { capability: "ended-export", taskId: source, attempt: 1, revision: 1, round: 1, note: "表头要有金额列", failed: header }));
    for (let i = 0; i < RETIRE_AFTER - 1; i++) await accepted(id, await task("结束 " + i), 1, "PASSED", 0);
    const ended = async (title: string, evidence?: { name: string; ok: boolean }[]) => {
      const t = await task(title);
      await q("UPDATE monitor_tasks SET managed_bot_id=$2, status='CANCELLED' WHERE id=$1", [t, id]);
      if (evidence) await accepted(id, t, 1, "FAILED", 0, 1, evidence);
      return t;
    };
    const { retireAfterEnd } = await import("./lessons.ts");
    // Ended before any acceptance: says nothing about the miss.
    const none = await ended("结束 没验收");
    expect(await tx(t => retireAfterEnd(t, none))).toBe(0);
    // Ended after the same miss again (no rework counted it): never counts.
    const again = await ended("结束 又犯", [{ name: header[0]!.name, ok: false }, { name: "文件存在 orders.csv", ok: true }]);
    expect(await tx(t => retireAfterEnd(t, again))).toBe(0);
    // Ended after a different miss: the 30th task of the capability without this one.
    const other = await ended("结束 别的错", [{ name: "文件存在 summary.md", ok: false }]);
    expect(await tx(t => retireAfterEnd(t, other))).toBe(1);
    expect(await tx(t => carriedLessons(t, "ended-export"))).toEqual([]);
  });

  it("D5 takes back 作废 and a new lesson; each object only its last change", async () => {
    const t1 = await task("撤回 档案");
    const made = await tx(t => recordReworkLesson(t, { capability: "revoke-export", taskId: t1, attempt: 1, revision: 1, round: 1, note: "交回前跑类型检查", failed: [{ name: "tsc 退出码为 0" }] }));
    const main = await tx(ensureMainSession);
    let change = (await tx(recentChanges)).find(c => c.objectId === made!.id)!;
    expect(change.what).toContain("记下一条：交回前跑类型检查");
    let card = (await tx(t => openRevokeCard(t, { chatId: main, turnId: randomUUID() })))!;
    await tx(t => revokeChange(t, card, change.key, false));
    expect(await tx(t => carriedLessons(t, "revoke-export"))).toEqual([]);
    expect((await tx(recentChanges)).some(c => c.objectId === made!.id)).toBe(false);
    // A second lesson, then the owner marks it invalid on the page: the card offers the 作废, by you.
    const other = await tx(t => recordReworkLesson(t, { capability: "revoke-export", taskId: t1, attempt: 2, revision: 1, round: 2, note: "改表头时一起改 README", failed: [{ name: "README.md 含“金额”" }] }));
    await tx(t => invalidateLesson(t, other!.id, "owner"));
    const changes = (await tx(recentChanges)).filter(c => c.objectId === other!.id);
    expect(changes).toHaveLength(1);
    change = changes[0]!;
    expect(change).toMatchObject({ by: "you", what: expect.stringContaining("作废了一条：改表头时一起改 README") });
    card = (await tx(t => openRevokeCard(t, { chatId: main, turnId: randomUUID() })))!;
    await tx(t => revokeChange(t, card, change.key, false));
    expect(await tx(t => carriedLessons(t, "revoke-export"))).toEqual(["改表头时一起改 README"]);
  });
});
