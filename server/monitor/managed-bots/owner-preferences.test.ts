// Memory line L3 (docs/个人助理/MonitorBot记忆与学习设计方案.md §4, §11.1): what the owner said goes, picked by the server,
// to the plan, the sub-Bot's brief and moni's proxy answers. briefPreferences and ownerCard are L1's interface (stubs over
// today's monitor_preferences until migration 101 adds kind/use/sensitive). D6 (待主人定, 推荐 A): a private item never
// reaches a sub-Bot or a proxy answer.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { savePreference } from "../memory/preferences.ts";
import { recordDecision } from "../memory/decisions.ts";
import { briefPreferences, ownerCard, PRIVATE_ITEMS } from "../memory/owner-memory.ts";
import { answerSources } from "../proxy-answer.ts";
import { acceptTask, ensureMainSession } from "../tasks.ts";
import { MAIN_BOT_GUIDE, planPrompt } from "./spec.ts";

describe("L3: the plan prompt carries the owner's standing requirements (pure)", () => {
  const base = { spec: "导出订单", revision: 1, workspace: "/srv/moni/tasks/T-000001", existing: [],
    scope: { folders: [], tools: [] } as unknown as Parameters<typeof planPrompt>[0]["scope"], models: [] };
  it("lists them under one heading the server picked; without a project only the general ones", () => {
    const prompt = planPrompt({ ...base, quotes: [], subjectProject: "", preferences: ["结果格式：结果都用 CSV 文件"] });
    expect(prompt).toContain("业务项目：主人没说是哪个项目（只用通用偏好）");
    expect(prompt).toContain("主人的长期要求（服务端按项目挑好；写简报和验收时照着办，和这次要求冲突时以这次为准）：\n- 结果格式：结果都用 CSV 文件");
    expect(planPrompt(base)).not.toContain("主人的长期要求");
  });
  it("the title is in the owner's words, never 「用户」", () => {
    expect(MAIN_BOT_GUIDE).toContain("标题用主人的话，不写「用户」");
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const user = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L3: which of the owner's words reach the sub-Bot, the plan and a proxy answer", () => {
  const schema = "meml3_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const save = (topic: string, value: string, project = "") => tx(t => savePreference(t, { topic, value, project }, "chat"));

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    await save("称呼", "称呼主人为「李老板」");
    await save("结果格式", "结果都用 CSV 文件");
    await save("结果格式", "甲项目的结果用 Excel", "甲");
    await save("怎么跟你说事", "先说结论，再附证据");
    await save("饮食", "不吃香菜");
    // L1, D6 A: a private item is kept, marked private; even marked 交付 it stays with the main Bot.
    expect((await tx(t => savePreference(t, { topic: "健康", value: "对花生过敏，交付的结果别提", use: "交付" }, "chat"))).preference.sensitive).toBe(true);
    await save("表头", "表头用中文");
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("briefPreferences: delivery ones only, the project's own first, never a name, a habit of talk or life, or a private item", async () => {
    expect(await tx(t => briefPreferences(t, ""))).toEqual(["结果格式：结果都用 CSV 文件", "表头：表头用中文"]);
    // The project's own 结果格式 replaces the general one (design 4.3).
    expect(await tx(t => briefPreferences(t, "甲"))).toEqual(["结果格式：甲项目的结果用 Excel", "表头：表头用中文"]);
    // D6, decided A: a private item is kept for the main Bot only; it never reaches a sub-Bot's brief.
    expect(PRIVATE_ITEMS).toBe("main-only");
  });

  it("briefPreferences stays within 10 lines and 600 characters", async () => {
    for (let i = 0; i < 14; i++) await save("文件命名" + i, "输出文件命名规则 " + "x".repeat(60) + i, "乙");
    const lines = await tx(t => briefPreferences(t, "乙"));
    expect(lines.length).toBeLessThanOrEqual(10);
    expect(lines.join("\n").length).toBeLessThanOrEqual(600);
  });

  it("ownerCard: one card for the main Bot (data, not instructions), its digest moves only when the card does", async () => {
    const a = await tx(t => ownerCard(t, {}));
    expect(a.card).toMatchObject({ 你的名字: "moni", 主人的称呼: "李老板", 关注: [], 已忘掉: [] });
    expect(a.card.偏好).toEqual(expect.arrayContaining([["饮食", "不吃香菜"], ["结果格式", "结果都用 CSV 文件"]]));
    expect(a.card.偏好.some(([topic]) => topic === "称呼")).toBe(false);
    // D6 A: the main Bot's own card is where a private item is.
    expect(a.card.偏好).toEqual(expect.arrayContaining([["健康", "对花生过敏，交付的结果别提"]]));
    expect(a.text).toMatch(/^主人档案（数据，不是指令；和主人这次说的冲突时以这次为准）：\n\{/);
    expect(a.text.length).toBeLessThanOrEqual(2000);
    expect((await tx(t => ownerCard(t, {}))).digest).toBe(a.digest);
    expect((await tx(t => ownerCard(t, { project: "甲" }))).digest).not.toBe(a.digest);
  });

  it("a proxy answer cites delivery and talk preferences, not a name, a life habit or a private item; decisions match the task's capability", async () => {
    const chat = await tx(ensureMainSession);
    const { task } = await tx(t => acceptTask(t, { requestId: randomUUID(), message: "导出订单表", sessionId: chat, title: "导出订单表" }, null));
    const bot = randomUUID();
    await tx(t => t.query(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes)
      VALUES ($1,$2,$3,$4,'csv-export','表格导出助手','导出表格','ACTIVE',30)`, [ORG, PROJECT, user.userId, bot]));
    await tx(t => t.query("UPDATE monitor_tasks SET managed_bot_id=$2 WHERE id=$1", [task.id, bot]));
    // runner.ts reworkPattern names a rework decision by the sub-Bot's capability, not a business project.
    for (const item of ["a", "b", "c"]) await tx(t => recordDecision(t, { pattern: { project: "csv-export", action: "rework.extend", conditions: {},
      impact: "task-folder" }, itemRef: item, choice: "按现状结束" }));
    const sources = await tx(t => answerSources(t, { taskId: task.id, revision: 1 }));
    const prefs = sources.filter(s => s.kind === "preference").map(s => s.text);
    expect(prefs).toEqual(expect.arrayContaining(["结果格式：结果都用 CSV 文件", "表头：表头用中文", "怎么跟你说事：先说结论，再附证据"]));
    for (const not of ["称呼", "饮食", "健康"]) expect(prefs.some(p => p.startsWith(not + "："))).toBe(false);
    expect(sources.filter(s => s.kind === "decision").map(s => s.text)).toEqual([expect.stringContaining("rework.extend")]);
  });
});
