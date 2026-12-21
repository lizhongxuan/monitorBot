// Flywheel v4 P0-01 / P0-13: the pieces the fix adds (provenance.ts, dispatch-keys.ts) and the entries that register
// pieces. provenance-repro.test.ts reproduces the faults through the user's entries.
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "./domain.ts";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import { checkQuote, handoverPieces, namedProjects, projectOf, recordSources, renderSources, taskSources, type TaskSource } from "./provenance.ts";
import { childRequestId, fixChildren } from "./dispatch-keys.ts";
import { acceptTask, commandTask, ensureMainSession, taskChanges } from "./tasks.ts";
import { answerSources, correctProxyAnswer, recordProxyAnswer } from "./proxy-answer.ts";
import { parseAnswer, parsePlan, planPrompt, PROPOSAL_LABEL } from "./managed-bots/spec.ts";
import { askAction, openAsk, respondAsk } from "./ledger/ask.ts";
import { savePreference } from "./memory/preferences.ts";
import { activeTargets, beginRouting, finishRouting as routeTurn } from "../routes/monitor/review-fixture.ts";
import { planWork } from "../routes/monitor/assistant-actions.ts";
import { readFacts } from "./flywheel/read.ts";
import { reconcile } from "./flywheel/reconcile.ts";
import { prefix } from "../routes/monitor/native-bots.ts";

// The routed turn with learning on (AppConfig.learning as loadConfig sets it by default).
type Route = Parameters<typeof routeTurn>;
const finishRouting = (tx: Route[0], actor: Route[1], origin: Route[2], id: Route[3], choice: Route[4]) => routeTurn(tx, actor, origin, id, choice, true);

let n = 0;
const piece = (body: string, extra: Partial<TaskSource> = {}): TaskSource => {
  const seq = ++n;
  return { revision: 1, seq, kind: "chat_turn", id: "t" + seq, version: "1", speaker: "user", role: "requirement", body, requirementKey: "k" + seq,
    subjectProject: "", supersedes: [], confirms: null, key: "chat_turn:t" + seq, confirmed: false, superseded: false, ...extra };
};
const ok = (quote: string, sources: TaskSource[], question?: { title: string; options: string[]; answer: string }) => {
  const r = checkQuote(quote, sources, question);
  return "ok" in r ? r.ok.quote : undefined;
};

describe("P0-13 child request keys", () => {
  it("is SHA-256 of the UTF-8 bytes of [dispatch-v1, parent, kind, ordinal], with a prefix no client key can have", () => {
    const parent = "订单-".padEnd(198, "x");
    const hex = createHash("sha256").update(Buffer.from(JSON.stringify(["dispatch-v1", parent, "task", 3]), "utf8")).digest("hex");
    expect(childRequestId(parent, "task", 3)).toBe("dispatch-v1#task#" + hex);
    // The routes accept [a-zA-Z0-9_.:-] only, so no client key equals a derived one.
    expect(/^[a-zA-Z0-9_.:-]+$/.test(childRequestId(parent, "task", 3))).toBe(false);
    expect(() => childRequestId(parent, "task", 0)).toThrow();
  });

  it("gives every item its own key for parents of 197 to 200 characters, 10 items and every kind; neighbours never collide", () => {
    const keys = new Set<string>();
    let made = 0;
    for (const length of [1, 8, 196, 197, 198, 199, 200, 300]) for (const kind of ["task", "monitor", "demand", "card", "follow"] as const)
      for (let i = 1; i <= 12; i++) { keys.add(childRequestId("p".padEnd(length, "q"), kind, i)); made++; }
    expect(keys.size).toBe(made);
    for (const k of keys) expect(k.length).toBeLessThanOrEqual(120);
    // A parent that ends in ":t1" is another parent, not item 1 of the shorter one.
    expect(childRequestId("abc:t1", "task", 1)).not.toBe(childRequestId("abc", "task", 1));
    expect(childRequestId("abc", "task", 11)).not.toBe(childRequestId("abc:t1", "task", 1));
    // Two parents that differ only past character 200 are two parents.
    expect(childRequestId("a".repeat(200) + "1", "task", 1)).not.toBe(childRequestId("a".repeat(200) + "2", "task", 1));
  });
});

describe("P0-01 原文命中只是第一关 (pure)", () => {
  it("refuses words a negation, condition, doubt, question or a taking-back around them turns into something else", () => {
    expect(ok("附上客户明细", [piece("周报不要附上客户明细")])).toBeUndefined();
    expect(ok("周报不要附上客户明细", [piece("周报不要附上客户明细")])).toBe("周报不要附上客户明细");
    expect(ok("就留空", [piece("如果客户名为空就留空")])).toBeUndefined();
    expect(ok("如果客户名为空就留空", [piece("如果客户名为空就留空")])).toBe("如果客户名为空就留空");
    expect(ok("用蓝色表头", [piece("也许用蓝色表头")])).toBeUndefined();
    expect(ok("附上客户明细", [piece("要附上客户明细吗？")])).toBeUndefined();
    expect(ok("附上客户明细", [piece("附上客户明细，算了")])).toBeUndefined();
    expect(ok("附上客户明细", [piece("比如用户说「附上客户明细」时怎么办")])).toBeUndefined();
    // Neighbours that stay: a polite 吧, 尽可能, a negation in another clause.
    expect(ok("按更新时间去重", [piece("不按下单时间，按更新时间去重")])).toBe("按更新时间去重");
    expect(ok("保留原格式", [piece("尽可能保留原格式")])).toBe("尽可能保留原格式");
  });

  it("refuses words said of two objects, and shows the whole clause so its object is seen", () => {
    expect(ok("附上客户明细", [piece("月报附上客户明细，周报附上客户明细")])).toBeUndefined();
    expect(ok("周报附上客户明细", [piece("月报附上客户明细，周报附上客户明细")])).toBe("周报附上客户明细");
    expect(ok("客户明细", [piece("周报附上客户明细。")])).toBe("周报附上客户明细");
  });

  it("refuses words a later piece (or a later clause of the same piece) takes back or changes; an earlier 不要 does not count", () => {
    const rev = (r: number, body: string) => piece(body, { revision: r });
    expect(ok("按下单时间去重", [rev(1, "按下单时间去重"), rev(2, "不按下单时间去重了，改按更新时间")])).toBeUndefined();
    expect(ok("报表用 CSV 格式", [rev(1, "报表用 CSV 格式"), rev(2, "改成 Excel 格式")])).toBeUndefined();
    expect(ok("报表用 CSV 格式", [rev(1, "报表用 CSV 格式"), rev(2, "再加一列来源")])).toBe("报表用 CSV 格式");
    expect(ok("周报附上客户明细", [rev(1, "周报不要附上客户明细"), rev(2, "周报附上客户明细")])).toBe("周报附上客户明细");
    expect(ok("周报附上客户明细", [piece("周报附上客户明细。" + "字".repeat(5000) + "。周报不要附上客户明细")])).toBeUndefined();
    // A correction of a proxy answer replaces the clause that answer quoted.
    expect(ok("放在订单号后面", [rev(1, "加客户名称列，放在订单号后面"), piece("放在最后", { revision: 2, supersedes: ["proxy_answer:x", "quote:放在订单号后面"] })])).toBeUndefined();
  });

  it("counts only the owner's words and a proposal the owner confirmed", () => {
    expect(ok("附上客户明细", [piece("附上客户明细", { speaker: "assistant", role: "context" })])).toBeUndefined();
    expect(ok("附上客户明细", [piece("附上客户明细", { speaker: "assistant", role: "proposal", confirmed: false })])).toBeUndefined();
    expect(ok("附上客户明细", [piece("附上客户明细", { speaker: "assistant", role: "proposal", confirmed: true })])).toBe("附上客户明细");
    expect(ok("附上客户明细", [piece("附上客户明细", { speaker: "unknown", role: "quote" })])).toBeUndefined();
    expect(ok("附上客户明细", [piece("附上客户明细", { speaker: "unknown", role: "context" })])).toBeUndefined();
    expect(ok("附上客户明细", [piece("附上客户明细", { superseded: true })])).toBeUndefined();
  });

  it("holds the answer to the question's options and to the meaning of the words", () => {
    const yes = { title: "要不要附上？", options: ["要", "不要"] };
    expect(ok("周报附上客户明细", [piece("周报附上客户明细")], { ...yes, answer: "要" })).toBe("周报附上客户明细");
    expect(ok("周报附上客户明细", [piece("周报附上客户明细")], { ...yes, answer: "不要" })).toBeUndefined();
    expect(ok("周报不要附上客户明细", [piece("周报不要附上客户明细")], { ...yes, answer: "不要" })).toBe("周报不要附上客户明细");
    expect(ok("周报附上客户明细", [piece("周报附上客户明细")], { ...yes, answer: "随便" })).toBeUndefined();
    expect(ok("用 Excel", [piece("报表用 Excel")], { title: "什么格式？", options: ["Excel", "CSV"], answer: "Excel。" })).toBe("报表用 Excel");
    expect(ok("用 Excel", [piece("报表用 Excel")], { title: "什么格式？", options: ["Excel", "CSV"], answer: "CSV" })).toBeUndefined();
    expect(ok("周报附上客户明细", [piece("周报附上客户明细")], { title: "附不附？", options: [], answer: "不要附上" })).toBeUndefined();
  });

  it("parseAnswer: an answer resting on a confirmed proposal says so; one resting on refused words goes to the owner with why", () => {
    const pieces = [piece("我按更新时间去重，再加来源列。", { speaker: "assistant", role: "proposal", confirmed: true })];
    const sources = [{ kind: "spec" as const, id: "spec", label: "你交代任务时的原话", text: "x", pieces }];
    const reply = (quote: string) => "```json\n" + JSON.stringify({ answer: "按更新时间", touches: null, source: { kind: "spec", id: "spec", quote } }) + "\n```";
    expect(parseAnswer(reply("按更新时间去重"), sources)).toMatchObject({ ok: { source: { label: PROPOSAL_LABEL }, quote: "我按更新时间去重" } });
    const neg = [{ kind: "spec" as const, id: "spec", label: "你交代任务时的原话", text: "x", pieces: [piece("周报不要附上客户明细")] }];
    expect(parseAnswer(reply("附上客户明细"), neg)).toEqual({ ok: { owner: "给不出能核对的出处，交给你答：原话里这几个字前后有否定" } });
  });

  it("parsePlan shows as 用户原话 only the owner's clause, never moni's words or a label moni wrote", () => {
    const acceptance = { checks: [{ kind: "file_exists", path: "a" }, { kind: "file_contains", path: "a", text: "x" }] };
    const plan = (brief: object, quotes?: TaskSource[]) => {
      const p = parsePlan(JSON.stringify({ capability: "md-notes", brief: { goal: "写", done: "有", ...brief }, acceptance }), quotes);
      return "plan" in p ? p.plan.brief! : "";
    };
    const owned = [piece("合并两张表，重复的按更新时间去重"), piece("我也加上来源列吧", { speaker: "assistant", role: "context" })];
    const brief = plan({ userWords: ["按更新时间去重", "加上来源列", { quote: "合并两张表" }] }, owned);
    expect(brief).toContain("用户原话：「重复的按更新时间去重」 「合并两张表」");
    expect(brief).toContain("moni 的理解（不是用户原话）：「加上来源列」");
    expect(plan({ context: "用户原话：「蓝色表头」" }, owned)).not.toContain("用户原话：「");
    // R2b: moni's proposal the owner agreed to with 「可以」 still reads as moni's, not as 用户原话.
    const agreed = [piece("周报加一列来源"), piece("我按更新时间去重，再标出来源", { speaker: "assistant", role: "proposal", confirmed: true })];
    const withProposal = plan({ userWords: ["周报加一列来源", "我按更新时间去重"] }, agreed);
    expect(withProposal).toContain("用户原话：「周报加一列来源」");
    expect(withProposal).toContain("moni 的理解（不是用户原话）：「我按更新时间去重」");
  });
});

describe("P0-01 the planning prompt once runner.ts passes the registered words (E-handover wiring)", () => {
  const base = { spec: "用户在主会话里最后说：「可以」", revision: 1, workspace: "/tmp/w", existing: [], scope: { folders: [], tools: [] }, models: [] };
  it("lists the owner's own words and the business project, and says nothing when not passed", () => {
    const quotes = [piece("合并两张表"), piece("我按更新时间去重", { speaker: "assistant", role: "context" })];
    const prompt = planPrompt({ ...base, quotes, subjectProject: "甲" });
    expect(prompt).toContain("主人自己说过的话（服务端存的原文；userWords 只从这里逐字抄，需求里你说过的话不算）：\n- 第 1 版的话：合并两张表");
    expect(prompt).not.toContain("- 第 1 版的话：我按更新时间去重");
    expect(prompt).toContain("业务项目：甲（主人自己说的）");
    // Memory line L3 (docs/moni提示词-终版.md §6.5): with no project named, the general preferences still apply.
    expect(planPrompt({ ...base, quotes: [], subjectProject: "" })).toContain("业务项目：主人没说是哪个项目（只用通用偏好）");
    expect(planPrompt(base)).not.toContain("业务项目");
    expect(planPrompt(base)).not.toContain("主人自己说过的话");
  });
});

describe("P0-01 pieces of a hand-over and the business project (pure)", () => {
  const t = (id: string, said: string, answer: string | null, extra: object = {}) => ({ id, said, answer, version: 2, settled: true, ...extra });
  it("a bare 可以 confirms only the settled answer right before it, by turn and version", () => {
    const pieces = handoverPieces("now", "可以", [t("a", "表格要合并", "我先问一下"), t("b", "按更新时间", "我按更新时间去重，再加来源列。")]);
    expect(pieces.map(p => [p.id, p.speaker, p.role])).toEqual([["a", "user", "context"], ["a", "assistant", "context"], ["b", "user", "context"],
      ["b", "assistant", "proposal"], ["now", "user", "confirmation"]]);
    expect(pieces.at(-1)!.confirms).toBe("chat_turn:b@2");
    expect(handoverPieces("now", "可以", [t("b", "x", "y", { settled: false })]).at(-1)!.confirms).toBeUndefined();
    expect(handoverPieces("now", "可以", [t("b", "x", null)]).at(-1)!.confirms).toBeUndefined();
    // Words of their own are a requirement and confirm nothing.
    const said = handoverPieces("now", "导出吧，用 CSV", [t("b", "x", "y")]);
    expect(said.at(-1)).toMatchObject({ role: "requirement" });
    expect(said.at(-1)!.confirms).toBeUndefined();
    expect(said.find(p => p.speaker === "assistant")!.role).toBe("context");
    // A turn the server cannot trace (no id) is left out.
    expect(handoverPieces("now", "导出", [{ said: "x", answer: "y" }]).map(p => p.id)).toEqual(["now"]);
    // R3 P1-3: a turn that already became a task is not this task's context (its spec names it in one line only).
    expect(handoverPieces("now", "导出", [t("a", "甲|LA1", "已接下", { handed: [{ receipt: "T-000001", title: "甲" }] }), t("b", "x", "y")])
      .map(p => p.id)).toEqual(["b", "b", "now"]);
    // A bare 可以 right after a handed turn confirms nothing of it.
    expect(handoverPieces("now", "可以", [t("a", "甲", "要我做吗？", { handed: [{ receipt: "T-000001", title: "甲" }] })]).at(-1)!.confirms).toBeUndefined();
  });

  it("names a project only when the owner names it as one, and two names make it unknown", () => {
    const known = ["甲", "乙", "orders", "订单中心"];
    expect(namedProjects("甲方的报表", known)).toEqual([]);
    expect(namedProjects("甲项目的报表", known)).toEqual(["甲"]);
    expect(namedProjects("项目乙的报表", known)).toEqual(["乙"]);
    expect(namedProjects("「甲」的报表", known)).toEqual(["甲"]);
    expect(namedProjects("reorders 一下", known)).toEqual([]);
    expect(namedProjects("orders 的报表", known)).toEqual(["orders"]);
    expect(namedProjects("订单中心的周报", known)).toEqual(["订单中心"]);
    expect(projectOf(["甲项目和乙项目一起"], known)).toEqual({ project: "", ambiguous: true, named: true });
    expect(projectOf(["没说项目", "甲项目"], known)).toEqual({ project: "甲", ambiguous: false, named: true });
  });

  it("keeps identical decisions with their own question, without making the question citable", () => {
    const pair = (id: string, title: string) => [
      piece(title, { kind: "sub_bot_question", id, speaker: "unknown", role: "context" }),
      piece("第二个", { kind: "card_answer", id, requirementKey: "same" }),
    ];
    const sources = [...pair("q1", "文件选哪份"), ...pair("q2", "用哪列排序")];
    const out = renderSources(sources).text;
    expect(out.match(/第二个/g)).toHaveLength(2);
    expect(out).toContain("文件选哪份");
    expect(out).toContain("用哪列排序");
    expect(ok("用哪列排序", sources)).toBeUndefined();
    expect(ok("第二个", sources)).toBe("第二个");
    sources[0]!.superseded = true;
    expect(renderSources(sources).text).not.toContain("文件选哪份");
  });

  it("renders the newest requirement first, keeps limits of a long piece and marks every cut", () => {
    const long = piece("背景".repeat(300) + "，不要附上客户明细，" + "背景".repeat(300) + "，最后一句");
    const out = renderSources([piece("旧要求", { revision: 1 }), piece("新要求", { revision: 2 }), long], 4000).text;
    expect(out.indexOf("新要求")).toBeLessThan(out.indexOf("旧要求"));
    expect(out).toContain("不要附上客户明细");
    expect(out).toContain("最后一句");
    expect(out).toMatch(/…（略去 \d+ 字）…/);
    const tight = renderSources([piece("一".repeat(100)), piece("二".repeat(100))], 120);
    expect(tight.omitted).toBe(1);
    expect(tight.text).toContain("还有 1 段主人说过的话没放下");
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };
const actor: Actor = { ...user, displayName: "测试", roles: ["super_admin"], authMode: "fixture", csrfToken: "" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("P0-01 / P0-13 records on the local database", () => {
  const schema = "flye_prov_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const task = (message: string) => tx(async t => (await acceptTask(t, { requestId: randomUUID(), message }, null)).task);
  const asApp = <T>(scope: typeof user, work: (t: StoreTransaction) => Promise<T>) =>
    database.transaction(scope, async t => { await t.query("SET LOCAL ROLE monitor_app"); return work(t); });

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("fixChildren fixes the keys at the first split, gives them back on a retry and refuses the same parent with other items", async () => {
    const parent = "split-".padEnd(200, "s");
    const items = [{ kind: "task" as const, payload: ["a"] }, { kind: "demand" as const, payload: ["m"] }, { kind: "task" as const, payload: ["b"] }];
    const first = await tx(t => fixChildren(t, parent, items));
    expect(first).toEqual([childRequestId(parent, "task", 1), childRequestId(parent, "demand", 2), childRequestId(parent, "task", 3)]);
    expect(await tx(t => fixChildren(t, parent, items))).toEqual(first);
    for (const other of [[...items.slice(0, 2), { kind: "task" as const, payload: ["c"] }], [items[0]!, { kind: "task" as const, payload: ["m"] }, items[2]!], items.slice(0, 2)])
      await expect(tx(t => fixChildren(t, parent, other))).rejects.toMatchObject({ statusCode: 409 });
    // Another member sees none of it.
    expect((await asApp({ ...user, userId: "fixture-operator" }, t => t.query("SELECT 1 FROM monitor_dispatch_children"))).rows).toEqual([]);
  });

  it("recordSources: a replay is a no-op, the same piece with other words is refused, secrets are not kept, the project carries", async () => {
    await tx(t => savePreference(t, { topic: "报表", value: "Excel", project: "甲" }));
    await tx(t => savePreference(t, { topic: "报表", value: "PDF", project: "乙" }));
    const t1 = await task("甲项目的周报");
    const add = (revision: number, body: string, id = "r" + revision) => tx(t => recordSources(t, t1.id, revision, [{ kind: "task_change", id, speaker: "user", role: "requirement", body }]));
    await add(1, "甲项目的周报");
    await add(1, "甲项目的周报");
    await expect(add(1, "乙项目的周报")).rejects.toMatchObject({ statusCode: 409 });
    await tx(t => recordSources(t, t1.id, 1, [{ kind: "chat_turn", id: "s", speaker: "user", role: "context", body: "密码：abc12345" }]));
    let pieces = await tx(t => taskSources(t, t1.id, 1));
    expect(pieces.map(p => [p.body, p.subjectProject])).toEqual([["甲项目的周报", "甲"]]);
    const rev2 = await tx(t => commandTask(t, t1.id, { requestId: randomUUID(), kind: "revise", expectedRevision: 1, message: "再加一列" }));
    await add(rev2.task.revision, "再加一列");
    const rev3 = await tx(t => commandTask(t, t1.id, { requestId: randomUUID(), kind: "revise", expectedRevision: 2, message: "甲项目和乙项目都要" }));
    await add(rev3.task.revision, "甲项目和乙项目都要");
    pieces = await tx(t => taskSources(t, t1.id, 3));
    expect(pieces.map(p => [p.revision, p.subjectProject])).toEqual([[1, "甲"], [2, "甲"], [3, ""]]);
    expect((await tx(t => taskSources(t, t1.id, 2))).map(p => p.revision)).toEqual([1, 2]);
    expect((await asApp({ ...user, userId: "fixture-operator" }, t => t.query("SELECT 1 FROM monitor_task_sources"))).rows).toEqual([]);
    expect((await asApp(user, t => t.query("SELECT 1 FROM monitor_task_sources WHERE task_id=$1", [t1.id]))).rows).toHaveLength(3);
  });

  it("a later revision nobody can attribute (moni's task_revise) stops the earlier words from answering, and keeps the project", async () => {
    const t1 = await task("甲项目的报表用 CSV 格式");
    await tx(t => recordSources(t, t1.id, 1, [{ kind: "task_request", id: "req", speaker: "user", role: "requirement", body: "甲项目的报表用 CSV 格式" }]));
    const reply = JSON.stringify({ answer: "CSV", touches: null, source: { kind: "spec", id: "spec", quote: "报表用 CSV 格式" } });
    expect(parseAnswer(reply, await tx(t => answerSources(t, { taskId: t1.id, revision: 1 })))).toMatchObject({ ok: { answer: "CSV" } });
    // What tools/handlers.ts command() does: commandTask with moni's words, nothing registered.
    await tx(t => commandTask(t, t1.id, { requestId: randomUUID(), kind: "revise", expectedRevision: 1, message: "打回重做：格式不对" }));
    const pieces = await tx(t => taskSources(t, t1.id, 2));
    expect(pieces.map(p => [p.revision, p.speaker])).toEqual([[1, "user"], [2, "unknown"]]);
    const after = await tx(t => answerSources(t, { taskId: t1.id, revision: 2 }));
    expect(parseAnswer(reply, after)).toEqual({ ok: { owner: "给不出能核对的出处，交给你答：后来有一版改动说不清是谁说的" } });
    expect(after.filter(s => s.kind === "preference").map(s => s.text)).toEqual(["报表：Excel"]);
  });

  it("R2b (E-handover 4.3): a revision task_reject or 换个做法 registers as context keeps the owner's words citable; its own words never are", async () => {
    for (const [kind, speaker] of [["task_change", "assistant"], ["card_answer", "unknown"]] as const) {
      const t1 = await task("报表用 CSV 格式");
      await tx(t => recordSources(t, t1.id, 1, [{ kind: "task_request", id: "req", speaker: "user", role: "requirement", body: "报表用 CSV 格式" }]));
      const change = "打回重做（第 1 次）：没有满足 表头。改进要求：表头改成中文";
      const { command } = await tx(t => commandTask(t, t1.id, { requestId: randomUUID(), kind: "revise", expectedRevision: 1, message: change }));
      await tx(t => recordSources(t, t1.id, command.expectedRevision + 1, [{ kind, id: "x-" + kind, speaker, role: "context", body: change }]));
      const after = await tx(t => answerSources(t, { taskId: t1.id, revision: 2 }));
      const reply = (quote: string) => parseAnswer(JSON.stringify({ answer: "按原话", touches: null, source: { kind: "spec", id: "spec", quote } }), after);
      expect(reply("报表用 CSV 格式")).toMatchObject({ ok: { quote: "报表用 CSV 格式" } });
      expect(reply("表头改成中文")).toEqual({ ok: { owner: "给不出能核对的出处，交给你答" } });
    }
  });

  it("可以 + a settled proposal backs a proxy answer as 你同意过的 moni 提议; moni's other replies never do", async () => {
    const t1 = await task("用户在主会话里最后说：「可以」");
    await tx(t => recordSources(t, t1.id, 1, handoverPieces("now", "可以", [
      { id: "a", said: "两张表合并", answer: "也许用蓝色表头", version: 1, settled: true },
      { id: "b", said: "重复的怎么办", answer: "我按更新时间去重，再加来源列。", version: 3, settled: true }])));
    const sources = await tx(t => answerSources(t, { taskId: t1.id, revision: 1 }));
    const say = (quote: string) => parseAnswer("```json\n" + JSON.stringify({ answer: "按更新时间", touches: null, source: { kind: "spec", id: "spec", quote } }) + "\n```", sources);
    expect(say("按更新时间去重")).toMatchObject({ ok: { source: { label: PROPOSAL_LABEL, id: "chat_turn:b" } } });
    expect(say("用蓝色表头")).toEqual({ ok: { owner: "给不出能核对的出处，交给你答" } });
    expect(say("两张表合并")).toMatchObject({ ok: { source: { label: "你交代任务时的原话" } } });
  });

  it("a corrected proxy answer replaces the words it quoted, so the same quote cannot answer again", async () => {
    const t1 = await task("加客户名称列，放在订单号后面");
    await tx(t => recordSources(t, t1.id, 1, [{ kind: "task_request", id: "req", speaker: "user", role: "requirement", body: "加客户名称列，放在订单号后面" }]));
    const sources = await tx(t => answerSources(t, { taskId: t1.id, revision: 1 }));
    const parsed = parseAnswer(JSON.stringify({ answer: "放在订单号后面", touches: null, source: { kind: "spec", id: "spec", quote: "放在订单号后面" } }), sources);
    const proxied = "ok" in parsed && "source" in parsed.ok ? parsed.ok : undefined;
    expect(proxied).toBeDefined();
    const proxyId = await tx(t => recordProxyAnswer(t, { taskId: t1.id, revision: 1, attempt: 1, question: "放哪？", proxied: proxied!, title: t1.title }));
    const out = await tx(t => correctProxyAnswer(t, proxyId, { answer: "放在最后", requestId: randomUUID() }));
    const after = await tx(t => answerSources(t, { taskId: t1.id, revision: out.task.revision }));
    const again = parseAnswer(JSON.stringify({ answer: "放在订单号后面", touches: null, source: { kind: "spec", id: "spec", quote: "放在订单号后面" } }), after);
    expect(again).toEqual({ ok: { owner: "给不出能核对的出处，交给你答：主人改过用这句答的答案" } });
    expect(parseAnswer(JSON.stringify({ answer: "放在最后", touches: null, source: { kind: "spec", id: "spec", quote: "放在最后" } }), after))
      .toMatchObject({ ok: { quote: "放在最后" } });
  });

  it("a card answer is the owner's words for the new revision; the question is not", async () => {
    const t1 = await task("写一份笔记");
    const key = { taskId: t1.id, revision: 1, attempt: 1 };
    const card = askAction(key, { status: "question", source: "block", why: "存成什么文件名？", whyClipped: 0, options: [], summary: "", clipped: 0, artifacts: {}, notes: [] });
    await tx(async t => {
      await t.query("UPDATE monitor_tasks SET status='NEEDS_CONFIRM',native_run=$2::jsonb WHERE id=$1", [t1.id, JSON.stringify({ pending: card })]);
      await openAsk(t, key, card);
    });
    const [{ id }] = (await tx(t => t.query<{ id: string }>("SELECT id FROM monitor_confirmations WHERE task_id=$1", [t1.id]))).rows as [{ id: string }];
    expect(await respondAsk(database, user, t1.id, id, { behavior: "answer", message: "存成 notes.md" })).toBe(true);
    const pieces = await tx(t => taskSources(t, t1.id, 2));
    expect(pieces.map(p => [p.revision, p.kind, p.speaker, p.body])).toEqual([[2, "sub_bot_question", "unknown", "存成什么文件名？"], [2, "card_answer", "user", "存成 notes.md"]]);
  });

  it("a routed follow-up keeps its fixed-length follow:<turn> key; its own words are the owner's, the quoted message is not", async () => {
    const chat = await tx(t => ensureMainSession(t));
    const reply = { author: "moni", text: "周报附上客户明细" };
    const { routingId } = await tx(async t => beginRouting(t, actor, { chat, bot: "dev", message: "单独再做一份月报", requestId: randomUUID(),
      digest: "d".repeat(64), targets: await activeTargets(t, chat), reply }));
    await tx(t => finishRouting(t, actor, "http://127.0.0.1:9", routingId, { action: "new" }));
    const [made] = (await tx(t => t.query<{ id: string }>("SELECT id FROM monitor_tasks WHERE parent_chat_id=$1 AND request_id=$2",
      // task-runner.ts and local-reminders.ts recognise a lookup task by "follow:"; the key is 43 characters, never cut.
      [chat, "follow:" + routingId]))).rows;
    expect(made).toBeDefined();
    const pieces = await tx(t => taskSources(t, made!.id, 1));
    expect(pieces.map(p => [p.speaker, p.role])).toEqual([["user", "requirement"], ["unknown", "quote"]]);
    const sources = await tx(t => answerSources(t, { taskId: made!.id, revision: 1 }));
    expect(parseAnswer(JSON.stringify({ answer: "要", touches: null, source: { kind: "spec", id: "spec", quote: "周报附上客户明细" } }), sources))
      .toEqual({ ok: { owner: "给不出能核对的出处，交给你答" } });
    // A follow-up that changes this task is the owner's words for its next revision.
    const targets = await tx(t => activeTargets(t, chat));
    const target = targets.findIndex(x => x.id === made!.id) + 1;
    const next = await tx(t => beginRouting(t, actor, { chat, bot: "dev", message: "月报再加一列来源", requestId: randomUUID(), digest: "e".repeat(64), targets }));
    // release 31e42a0: the delta must be the owner's own words ("A model cannot invent the amendment").
    await tx(t => finishRouting(t, actor, "http://127.0.0.1:9", next.routingId, { action: "update", target, delta: "再加一列来源" }));
    expect((await tx(t => taskSources(t, made!.id, 2))).map(p => [p.revision, p.speaker, p.body]))
      .toEqual([[1, "user", "单独再做一份月报"], [1, "unknown", expect.stringContaining("周报附上客户明细")], [2, "user", "月报再加一列来源"]]);
  });

  it("R2b: a routed message split into items keeps follow:<turn>:<i> keys, fixes them in monitor_dispatch_children, and each item's own words back a proxy answer", async () => {
    const chat = await tx(t => ensureMainSession(t));
    const origin = "http://127.0.0.1:9";
    const begin = (message: string, reply?: { author: string; text: string }) => tx(async t => (await beginRouting(t, actor, { chat, bot: "dev", message,
      semantic: true, primary: true, targets: await activeTargets(t, chat, true), requestId: randomUUID(), digest: "f".repeat(64), ...(reply ? { reply } : {}) })).routingId);
    const asked = await begin("帮我整理两份客户表");
    await tx(t => finishRouting(t, actor, origin, asked, { action: "ask", text: "两份表分别要怎么处理？" }));
    const a = "把一月的订单表按客户去重", b = "把二月的退款表导出成 CSV";
    const said = a + "，再" + b;
    const turn = await begin(said, { author: "moni", text: "退款表只留金额列" });
    const items = () => [{ kind: "task" as const, quote: a }, { kind: "task" as const, quote: b }];
    await tx(t => finishRouting(t, actor, origin, turn, { action: "work", items: items() }));
    const children = (await tx(t => t.query<{ ordinal: number; item_kind: string; child_request_id: string; protocol: string; id: string }>(`SELECT d.ordinal,
        d.item_kind,d.child_request_id,d.protocol,t.id FROM monitor_dispatch_children d JOIN monitor_tasks t ON t.request_id=d.child_request_id
      WHERE d.parent_request_id=$1 ORDER BY d.ordinal`, ["follow:" + turn]))).rows;
    // Two tasks, two keys that never collide, in the order the owner said them; the prefix the lookup code knows stays.
    expect(children.map(c => [c.ordinal, c.item_kind, c.child_request_id, c.protocol]))
      .toEqual([[1, "task", "follow:" + turn + ":0", "follow-v1"], [2, "task", "follow:" + turn + ":1", "follow-v1"]]);
    for (const [i, c] of children.entries()) {
      const own = i === 0 ? a : b, other = i === 0 ? b : a;
      const pieces = await tx(t => taskSources(t, c.id, 1));
      // This suite shares one main chat, so earlier tests' turns are context too; only this item's words are the requirement.
      expect(pieces.filter(p => p.role === "requirement").map(p => [p.speaker, p.body])).toEqual([["user", own]]);
      expect(pieces.map(p => [p.speaker, p.role, p.body])).toEqual(expect.arrayContaining([["user", "context", "帮我整理两份客户表"],
        ["assistant", "context", "两份表分别要怎么处理？"], ["unknown", "quote", expect.stringContaining("退款表只留金额列")]]));
      expect(pieces.map(p => p.body)).not.toContain(other);
      const sources = await tx(t => answerSources(t, { taskId: c.id, revision: 1 }));
      const answer = (quote: string) => parseAnswer(JSON.stringify({ answer: "按客户", touches: null, source: { kind: "spec", id: "spec", quote } }), sources);
      expect(answer(own)).toMatchObject({ ok: { quote: own } });
      // Another item's words, moni's question and the quoted snapshot are not this task's owner's words.
      for (const not of [other, "两份表分别要怎么处理", "退款表只留金额列"]) expect(answer(not)).toEqual({ ok: { owner: "给不出能核对的出处，交给你答" } });
    }
    // The read-only reconciliation links the hand-over (one goal, two items) back to this turn through the split map.
    const [{ goal_id: goal }] = (await tx(t => t.query<{ goal_id: string }>("SELECT DISTINCT goal_id FROM monitor_tasks WHERE id=ANY($1::uuid[])",
      [children.map(c => c.id)]))).rows as [{ goal_id: string }];
    const facts = await database.transaction(user, async t => { await t.query("SET LOCAL ROLE monitor_app"); return readFacts(t, new Date(Date.now() + 60_000)); });
    expect(reconcile(facts).rows.find(r => r.key === goal)).toMatchObject({ link: "linked" });
    // A retry of the same turn (the transaction ran again) gets the same two tasks and records nothing twice.
    // The row as finishRouting reads it back (jsonb puts "text" before "author").
    const row = { id: turn, chat_id: chat, message: said, reply_to: { text: "退款表只留金额列", author: "moni" }, routing: { candidates: [] } };
    const count = async () => (await tx(t => t.query("SELECT 1 FROM monitor_task_sources WHERE task_id=ANY($1::uuid[])", [children.map(c => c.id)]))).rowCount;
    const before = await count();
    const again = await tx(t => planWork(t, actor, row, items(), prefix(origin) + "dev"));
    expect(again?.ids).toEqual(children.map(c => c.id));
    expect(await count()).toBe(before);
    // The same turn split into other items is refused instead of pointing a key at another item.
    await expect(tx(t => planWork(t, actor, row, [{ kind: "task", quote: a }, { kind: "task", quote: "导出成 CSV" }], prefix(origin) + "dev")))
      .rejects.toMatchObject({ statusCode: 409 });
  });

  it("R2b follow-up: a routed split with a monitor request maps both items (follow-v1); only the task is a hand-over and gets the owner's words", async () => {
    const chat = await tx(t => ensureMainSession(t));
    const origin = "http://127.0.0.1:9";
    const a = "把三月的订单表按客户去重", m = "盯着支付成功率，低于 95% 就提醒我";
    const said = a + "，再" + m;
    const turn = await tx(async t => (await beginRouting(t, actor, { chat, bot: "dev", message: said, semantic: true, primary: true,
      targets: await activeTargets(t, chat, true), requestId: randomUUID(), digest: "c".repeat(64) })).routingId);
    await tx(t => finishRouting(t, actor, origin, turn, { action: "work", items: [{ kind: "task", quote: a }, { kind: "monitor", quote: m, object: "支付成功率" }] }));
    const map = (await tx(t => t.query<{ ordinal: number; item_kind: string; child_request_id: string; protocol: string }>(`SELECT ordinal,item_kind,
        child_request_id,protocol FROM monitor_dispatch_children WHERE parent_request_id=$1 ORDER BY ordinal`, ["follow:" + turn]))).rows;
    expect(map.map(c => [c.ordinal, c.item_kind, c.child_request_id, c.protocol]))
      .toEqual([[1, "task", "follow:" + turn + ":0", "follow-v1"], [2, "demand", "follow:" + turn + ":1", "follow-v1"]]);
    // The monitor item is a monitor request; release d70ac74 also keeps a finished 「登记监控需求」 record for it (a task row
    // with native_run.mainTurn, no sources). The task is the only hand-over item.
    const rows = (await tx(t => t.query<{ id: string; request_id: string; status: string; main: string | null }>(`SELECT id,request_id,status,
        native_run->>'mainTurn' AS main FROM monitor_tasks WHERE request_id LIKE $1 ORDER BY request_id`, ["follow:" + turn + "%"]))).rows;
    expect(rows.map(x => [x.request_id, x.main])).toEqual([["follow:" + turn + ":0", null], ["follow:" + turn + ":1", turn]]);
    expect(rows[1]!.status).toBe("DONE");
    // Older split receipts lack the direct request id. The ordinary task stays visible.
    await tx(t=>t.query("UPDATE monitor_tasks SET native_run=native_run-'monitorRequestId' WHERE id=$1",[rows[1]!.id]));
    const visible = (await tx(t=>taskChanges(t,undefined,{workOnly:true}))).items.map(item=>item.id);
    expect(visible).toContain(rows[0]!.id);
    expect(visible).not.toContain(rows[1]!.id);
    expect(await tx(t => taskSources(t, rows[1]!.id, 1))).toEqual([]);
    const tasks = rows.slice(0, 1);
    expect((await tx(t => t.query("SELECT 1 FROM monitor_requests WHERE object_type='支付成功率' AND description LIKE $1", ["%" + m + "%"]))).rowCount).toBe(1);
    const pieces = await tx(t => taskSources(t, tasks[0]!.id, 1));
    expect(pieces.filter(p => p.role === "requirement").map(p => [p.speaker, p.body])).toEqual([["user", a]]);
    expect(pieces.map(p => p.body).join("\n")).not.toContain(m);
    const sources = await tx(t => answerSources(t, { taskId: tasks[0]!.id, revision: 1 }));
    const answer = (quote: string) => parseAnswer(JSON.stringify({ answer: "按客户", touches: null, source: { kind: "spec", id: "spec", quote } }), sources);
    expect(answer(a)).toMatchObject({ ok: { quote: a } });
    expect(answer("低于 95% 就提醒我")).toEqual({ ok: { owner: "给不出能核对的出处，交给你答" } });
    // The reconciliation links the task back to the turn through the map and counts no item for the monitor request.
    const facts = await database.transaction(user, async t => { await t.query("SET LOCAL ROLE monitor_app"); return readFacts(t, new Date(Date.now() + 60_000)); });
    const r = reconcile(facts);
    const [{ goal_id: goal }] = (await tx(t => t.query<{ goal_id: string }>("SELECT goal_id FROM monitor_tasks WHERE id=$1", [tasks[0]!.id]))).rows as [{ goal_id: string }];
    expect(r.rows.find(x => x.key === goal)).toMatchObject({ link: "linked" });
    // shortcut: the reconciliation still reads release's registration record as a task (it has no goal, so it is its own
    // row); single out native_run.mainTurn records when main-session receipts are reconciled (R2c handover 11.8).
    expect(facts.tasks.filter(t => t.requestId.startsWith("follow:" + turn)).map(t => t.requestId).sort())
      .toEqual(["follow:" + turn + ":0", "follow:" + turn + ":1"]);
  });
});
