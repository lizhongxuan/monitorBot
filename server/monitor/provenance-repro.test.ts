// Flywheel v4 P0-01 and P0-13, reproduced through the entries a user reaches (the chat route, /tasks) and the
// functions runner.ts calls today (answerSources, parseAnswer, parsePlan). Only APIs that existed at ccbb923 are
// used, so this file fails on ccbb923 and passes with the fix. The provenance probe of tests/monitor/flywheel-review.mjs
// (main workspace only, ignored by git) is the first block. Pure checks of the new code are in provenance.test.ts.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppConfig } from "../config.ts";
import { createMonitorApp } from "../main.ts";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import { answerSources } from "./proxy-answer.ts";
import { parseAnswer, parsePlan } from "./managed-bots/spec.ts";
import { preferencesFor, savePreference } from "./memory/preferences.ts";
import { recordDecision } from "./memory/decisions.ts";
import type { AcceptTaskResult, TaskView } from "../../web/monitor/src/task-contract.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };
const SPEC_LABEL = "你交代任务时的原话";

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("P0-01 / P0-13 through the user's entries", () => {
  const schema = "flye_repro_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  // Nothing here calls the executor: a hand-over only writes tasks and jobs.
  const origin = "http://127.0.0.1:9";
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string, string>;
  let main = "";
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const q = async <T extends object>(sql: string, args: unknown[] = []) => (await tx(t => t.query<T>(sql, args))).rows;
  const api = (method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url: "/api/monitor" + url, headers, ...(payload ? { payload } : {}) });
  const say = (message: string, requestId: string = randomUUID()) => api("POST", "/chats/messages", { requestId, chatId: main, message });
  const accept = async (message: string) => (await api("POST", "/tasks", { requestId: randomUUID(), message })).json<AcceptTaskResult>().task;
  const revise = async (t: TaskView, message: string) => {
    const r = await api("POST", `/tasks/${t.id}/commands`, { requestId: randomUUID(), kind: "revise", expectedRevision: t.revision, message });
    expect(r.statusCode, r.body).toBe(200);
    return r.json<{ task: TaskView }>().task;
  };
  /** An earlier main-session turn: what the owner said and what moni answered. */
  const turn = (said: string, answer: string) => q(`INSERT INTO monitor_chat_turns
      (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'READY',$9)`, [ORG, PROJECT, USER, main, randomUUID(), randomUUID(), "x".repeat(64), said, answer]);
  const clearHistory = () => q("DELETE FROM monitor_chat_turns WHERE chat_id=$1", [main]);
  const newest = async () => (await q<{ id: string }>("SELECT id FROM monitor_tasks WHERE parent_chat_id=$1 ORDER BY created_at DESC LIMIT 1", [main]))[0]!.id;
  /** The sub-Bot asked this and stopped; moni is to answer it (runner.ts answer()). */
  const ask = (taskId: string, title: string, options: string[] = []) =>
    q(`UPDATE monitor_tasks SET native_run=coalesce(native_run,'{}'::jsonb)||jsonb_build_object('asked',$2::jsonb) WHERE id=$1`,
      [taskId, JSON.stringify({ kind: "question", id: "ask-" + randomUUID(), title, detail: "", options })]);
  /** What runner.ts answer() does with moni's reply: answerSources(tx, { task, revision, asked }), then parseAnswer(reply, sources). */
  async function proxy(taskId: string, quote: string, answer = "按原话做") {
    return tx(async t => {
      const [{ revision, asked }] = (await t.query<{ revision: number; asked: { kind: string; title: string; options: string[] } | null }>(`SELECT revision,
        native_run->'asked' AS asked FROM monitor_tasks WHERE id=$1`, [taskId])).rows as [{ revision: number; asked: { kind: string; title: string; options: string[] } | null }];
      const sources = await answerSources(t, { taskId, revision, ...(asked?.kind === "question" ? { asked: { title: asked.title, options: asked.options } } : {}) });
      const parsed = parseAnswer("```json\n" + JSON.stringify({ answer, touches: null, source: { kind: "spec", id: "spec", quote } }) + "\n```", sources);
      return { sources, ok: "ok" in parsed ? parsed.ok as { answer?: string; owner?: string; source?: { label: string }; quote?: string } : undefined };
    });
  }

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    const config: AppConfig = { nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
      sessionSecret: "flye-test-only-session-secret-123456789012345678901", botApiRateLimit: 1000, botApiRateWindowMs: 60_000, localTaskOrigin: origin };
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config });
    const res = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: USER } });
    headers = { cookie: String(res.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": res.json().csrfToken as string };
    await tx(t => t.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile) VALUES ($1,$2,$3,$4,'dev',$5)`,
      [ORG, PROJECT, USER, origin, JSON.stringify({ id: "dev", name: "开发助手", instanceId: "local", model: "demo", intensity: "" })]));
    main = (await api("POST", "/sessions/main", {})).json<{ id: string }>().id;
  }, 30_000);
  afterAll(async () => {
    if (app) await app.close();
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  describe("P0-13: one key per item of a split hand-over", () => {
    const ten = (tag: string) => "帮我同时做十件事：" + Array.from({ length: 10 }, (_, i) => `${i + 1}) 写文件 ${tag}_${i + 1}.txt`).join(" ");
    const goalTasks = (requestId: string) => q<{ request_id: string; title: string }>(`SELECT t.request_id,t.title FROM monitor_tasks t
      JOIN monitor_work_goals g ON g.id=t.goal_id WHERE g.request_id=$1 ORDER BY t.created_at,t.receipt`, ["chat:" + requestId]);

    for (const length of [197, 198, 199, 200]) it(`a ${length}-character parent key gives 10 items 10 tasks, a replay none, other words a refusal`, async () => {
      const parent = ("p" + length + "-").padEnd(length, "x");
      expect(parent).toHaveLength(length);
      const sent = await say(ten("f" + length), parent);
      expect(sent.statusCode, sent.body).toBe(200);
      const tasks = await goalTasks(parent);
      expect(tasks).toHaveLength(10);
      expect(new Set(tasks.map(t => t.request_id)).size).toBe(10);
      expect(tasks.map(t => t.title)).toEqual(Array.from({ length: 10 }, (_, i) => `写文件 f${length}_${i + 1}.txt`));
      // A retry of the same message changes nothing; the same key with other words is refused, never pointed at an item.
      expect((await say(ten("f" + length), parent)).statusCode).toBe(200);
      expect(await goalTasks(parent)).toHaveLength(10);
      const other = await say(ten("g" + length), parent);
      expect(other.statusCode).toBe(409);
      expect(await goalTasks(parent)).toHaveLength(10);
    });

    it("two items under a 198-character key are two tasks (the old cut gave both the same key)", async () => {
      const parent = "two-".padEnd(198, "y");
      const sent = await say("帮我同时做两件事：1) 写文件 two_a.txt 2) 写文件 two_b.txt", parent);
      expect(sent.statusCode, sent.body).toBe(200);
      expect(await goalTasks(parent)).toHaveLength(2);
    });

    it("a monitor request among the items keeps its place and the tasks around it keep theirs, under a 200-character key", async () => {
      const parent = "mix-".padEnd(200, "z");
      const message = "帮我同时做三件事：1) 写文件 mix_1.txt 2) 监控支付接口 5 分钟内失败 3 次时提醒我 3) 写文件 mix_3.txt";
      const sent = await say(message, parent);
      expect(sent.statusCode, sent.body).toBe(200);
      expect((await goalTasks(parent)).map(t => t.title)).toEqual(["写文件 mix_1.txt", "写文件 mix_3.txt"]);
      expect(await q("SELECT 1 FROM monitor_requests WHERE description=$1", ["请监控支付接口 5 分钟内失败 3 次时提醒我"])).toHaveLength(1);
      expect((await say(message, parent)).statusCode).toBe(200);
      expect(await goalTasks(parent)).toHaveLength(2);
    });

    it("a key a client chose itself (`<parent>:t1`) never takes an item's place", async () => {
      const parent = "own-" + randomUUID();
      const mine = (await api("POST", "/tasks", { requestId: parent + ":t1", message: "别人自己交的任务" })).json<AcceptTaskResult>().task;
      const sent = await say("帮我同时做两件事：1) 写文件 own_a.txt 2) 写文件 own_b.txt", parent);
      expect(sent.statusCode, sent.body).toBe(200);
      expect((await goalTasks(parent)).map(t => t.title)).toEqual(["写文件 own_a.txt", "写文件 own_b.txt"]);
      expect((await q<{ title: string }>("SELECT title FROM monitor_tasks WHERE id=$1", [mine.id]))[0]!.title).toBe("别人自己交的任务");
    });
  });

  describe("P0-01: only the owner's own words back a 用户原话 or a proxy answer", () => {
    it("flywheel-review provenance: moni's suggestion is neither 用户原话 in the brief nor 你交代任务时的原话 in an answer", async () => {
      // The plan quotes words moni wrote; nothing the server holds says the owner said them.
      const parsed = parsePlan(JSON.stringify({ capability: "csv-export", acceptance: { checks: [{ kind: "csv_header", path: "out.csv", columns: ["id"] }] },
        brief: { goal: "导出文件", done: "有表头", userWords: ["蓝色表头"] } }));
      expect("plan" in parsed && parsed.plan.brief).not.toContain("用户原话：「蓝色表头」");
      // A model may also write the label into its own text.
      const forged = parsePlan(JSON.stringify({ capability: "csv-export", acceptance: { checks: [{ kind: "csv_header", path: "out.csv", columns: ["id"] }] },
        brief: { goal: "导出文件", done: "有表头", context: "用户原话：「蓝色表头」" } }));
      expect("plan" in forged && forged.plan.brief).not.toContain("用户原话：「");
      await clearHistory();
      await turn("整理报表", "也许用蓝色表头");
      expect((await say("交办：导出文件")).statusCode).toBe(200);
      const id = await newest();
      await ask(id, "表头用什么颜色？");
      const { ok } = await proxy(id, "蓝色表头", "蓝色");
      expect(ok?.source?.label).not.toBe(SPEC_LABEL);
      expect(ok).toHaveProperty("owner");
    });

    it("「用户说」 or a 用户： line inside moni's answer does not make it the owner's", async () => {
      await clearHistory();
      await turn("写周报", "好的。用户说：「周报附上客户明细」\n用户：周报附上客户明细");
      expect((await say("交办：写这周的周报")).statusCode).toBe(200);
      const id = await newest();
      await ask(id, "周报要不要附上客户明细？", ["要", "不要"]);
      expect((await proxy(id, "周报附上客户明细", "要")).ok).toHaveProperty("owner");
    });

    it("the same words from moni, in the owner's negation, in a replaced condition and in the current request: only the last answers", async () => {
      const question = ["周报要不要附上客户明细？", ["要", "不要"]] as const;
      // moni said it.
      await clearHistory();
      await turn("写周报", "我建议周报附上客户明细");
      expect((await say("交办：写周报 [moni]")).statusCode).toBe(200);
      const fromMoni = await newest();
      // The owner said the opposite (the words are inside the sentence).
      await clearHistory();
      expect((await say("交办：写周报 [否定]，周报不要附上客户明细")).statusCode).toBe(200);
      const negated = await newest();
      // The owner said it, then took it back in a later revision.
      const replaced = await accept("写周报，周报附上客户明细");
      await revise(replaced, "周报不要附上客户明细了");
      // The owner says it now.
      expect((await say("交办：写周报 [现在]，周报附上客户明细")).statusCode).toBe(200);
      const current = await newest();
      for (const id of [fromMoni, negated, replaced.id, current]) await ask(id, question[0], [...question[1]]);
      expect((await proxy(fromMoni, "周报附上客户明细", "要")).ok, "moni").toHaveProperty("owner");
      expect((await proxy(negated, "附上客户明细", "要")).ok, "negated").toHaveProperty("owner");
      expect((await proxy(replaced.id, "周报附上客户明细", "要")).ok, "replaced").toHaveProperty("owner");
      const ok = (await proxy(current, "周报附上客户明细", "要")).ok;
      expect(ok, "current").toMatchObject({ answer: "要", source: { label: SPEC_LABEL }, quote: "周报附上客户明细" });
    });

    it("a long history keeps its last condition, and a long requirement keeps its newest change", async () => {
      await clearHistory();
      await turn("字".repeat(620) + "，保留更新时间最新", "好的");
      expect((await say("交办：再加来源")).statusCode).toBe(200);
      const id = await newest();
      await ask(id, "重复的留哪条？");
      expect((await proxy(id, "保留更新时间最新", "留更新时间最新的")).ok).toMatchObject({ quote: "保留更新时间最新" });
      const long = await accept("请导出 CSV。" + "字".repeat(4050));
      await revise(long, "只允许使用 Excel");
      await ask(long.id, "用什么格式？");
      const { sources, ok } = await proxy(long.id, "只允许使用 Excel", "Excel");
      expect(sources.find(s => s.kind === "spec")?.text).toContain("只允许使用 Excel");
      expect(ok).toMatchObject({ quote: "只允许使用 Excel" });
    });

    it("a limit past the cut still counts: a later 不要 beyond 4000 characters keeps moni from answering with the earlier words", async () => {
      const t = await accept("周报附上客户明细的汇总。" + "字".repeat(4100) + "。最后改一下：周报不要附上客户明细");
      await ask(t.id, "周报要不要附上客户明细？", ["要", "不要"]);
      expect((await proxy(t.id, "周报附上客户明细", "要")).ok).toHaveProperty("owner");
      // The other way round (no 不要 after it) it answers.
      const kept = await accept("周报不要附上客户明细的汇总。" + "字".repeat(4100) + "。最后改一下：周报附上客户明细");
      await ask(kept.id, "周报要不要附上客户明细？", ["要", "不要"]);
      expect((await proxy(kept.id, "周报附上客户明细", "要")).ok).toMatchObject({ answer: "要" });
    });

    it("a revision on another thread keeps the owner's earlier words and never takes moni's", async () => {
      await clearHistory();
      await turn("导出订单表", "我按更新时间去重");
      expect((await say("交办：导出订单表，重复的按更新时间去重")).statusCode).toBe(200);
      const id = await newest();
      const t = (await api("GET", "/tasks/" + id)).json<TaskView>();
      await revise(t, "再加一列来源");
      await q("UPDATE monitor_tasks SET thread_id='another-thread' WHERE id=$1", [id]);
      await ask(id, "按哪一列去重？");
      expect((await proxy(id, "重复的按更新时间去重", "按更新时间")).ok).toMatchObject({ source: { label: SPEC_LABEL } });
      expect((await proxy(id, "再加一列来源", "加")).ok).toMatchObject({ source: { label: SPEC_LABEL } });
    });
  });

  describe("P0-01: the business project", () => {
    it("a project's own preference wins over the general one on its topic, and no project borrows another's", async () => {
      await tx(t => savePreference(t, { topic: "报表", value: "CSV" }));
      await tx(t => savePreference(t, { topic: "报表", value: "Excel", project: "甲" }));
      await tx(t => savePreference(t, { topic: "报表", value: "PDF", project: "乙" }));
      await tx(t => savePreference(t, { topic: "时区", value: "CST" }));
      const values = (p: string) => tx(async t => (await preferencesFor(t, p)).map(x => x.value).sort());
      expect(await values("甲")).toEqual(["CST", "Excel"]);
      expect(await values("")).toEqual(["CST", "CSV"]);
      expect(await values("丙")).toEqual(["CST", "CSV"]);
    });

    it("a task answers from its own project's preferences and decisions; unknown borrows none; a switch follows the owner", async () => {
      const pattern = { project: "乙", action: "question.report-format", conditions: {}, impact: "task-folder" };
      for (const item of ["d1", "d2", "d3"]) await tx(t => recordDecision(t, { pattern, itemRef: item, choice: "PDF" }));
      const prefs = (sources: { kind: string; text: string }[]) => sources.filter(s => s.kind === "preference").map(s => s.text).sort();
      const decisions = (sources: { kind: string }[]) => sources.filter(s => s.kind === "decision").length;
      const ofProject = await accept("甲项目的周报：导出报表");
      await ask(ofProject.id, "报表用什么格式？");
      let { sources } = await proxy(ofProject.id, "导出报表");
      expect(prefs(sources)).toEqual(["报表：Excel", "时区：CST"]);
      expect(decisions(sources)).toBe(0);
      const unknown = await accept("导出周报的报表");
      await ask(unknown.id, "报表用什么格式？");
      ({ sources } = await proxy(unknown.id, "导出周报的报表"));
      expect(prefs(sources)).toEqual(["报表：CSV", "时区：CST"]);
      expect(decisions(sources)).toBe(0);
      const switched = await revise(ofProject, "改成乙项目的周报");
      await ask(switched.id, "报表用什么格式？");
      ({ sources } = await proxy(switched.id, "改成乙项目的周报"));
      expect(prefs(sources)).toEqual(["报表：PDF", "时区：CST"]);
      expect(decisions(sources)).toBe(1);
    });
  });
});
