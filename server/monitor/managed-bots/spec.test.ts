import { mkdtemp, mkdir, rm, symlink, utimes, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { csvHeader, errorLine, judge, nodeTestSummary, reportFrom, verify } from "./acceptance.ts";
import { sandboxAvailable } from "../sandbox.ts";
import { sourceListing } from "./scope.ts";
import { ALWAYS_DENY, answerPrompt, extractJson, guessedTexts, improvePrompt, MAIN_BOT_GUIDE, NO_SOURCE, parseAnswer, parseImprovement, parsePlan, parseTitle, planPrompt, scriptProblems, SUB_BOT_SPEC_SCHEMA, titlePrompt, validateChecks, validateCommand, validateSpec, type Check, type SubBotSpec } from "./spec.ts";
import type { TaskSource } from "../provenance.ts";

const models = [{ instanceId: "opencode", model: "m1" }, { instanceId: "opencode", model: "m1", intensity: "effort:high" }];

describe("sub-Bot spec (PA-05)", () => {
  it("checks the entry script against its interpreter before freezing acceptance", () => {
    const files = [{name:"check.mjs",content:"import assert from 'node:assert/strict';"}, {name:"read.py",content:"import sys"}];
    const problems = (...command:string[]) => scriptProblems([{kind:"exit_code",command}],files);
    expect(problems("python3","{checks}/check.mjs")[0]).toContain("node {checks}/check.mjs");
    expect(problems("node","{checks}/read.py")[0]).toContain("python3 {checks}/read.py");
    expect(problems("python3","{checks}/read.py","{checks}/check.mjs")).toEqual([]);
  });

  const root = "/srv/moni";
  const ctx = { scope: { folders: [root], tools: ["native:*"] }, models };
  const good = {
    name: "订单导出", duty: "导出订单 CSV", instructions: "按需求导出，完成前核对表头。", capabilities: ["csv-export"],
    model: { instanceId: "opencode", model: "m1" }, tools: { allow: ["native:shell"] }, folder: root,
    trial: { prompt: "在 {workspace} 写 a.csv", checks: [{ kind: "csv_header", path: "a.csv", columns: ["订单号"] }] },
  };

  it("cannot substitute fixture tests for the owner's recurring command", () => {
    const sources = [{ role: "requirement", speaker: "user", body: "定时执行 node check.mjs" }] as TaskSource[];
    const frozen = { kind: "test_report", command: ["node", "--test", "{checks}/sample.mjs"] };
    const direct = { kind: "exit_code", command: ["node", "check.mjs"] };
    const plan = (watchCommand: unknown, live = false, words = sources) => parsePlan(JSON.stringify({
      capability: "live-check", acceptance: { watchCommand, checks: live ? [frozen, direct] : [frozen],
        files: [{ name: "sample.mjs", content: "import test from 'node:test'; test('sample', () => {});" }] },
    }), words, undefined, true);
    expect(plan(undefined)).toMatchObject({ problems: [expect.stringContaining("watchCommand")] });
    expect(plan("node check.mjs")).toMatchObject({ problems: [expect.stringContaining("直接运行")] });
    expect(plan("node check.mjs", true)).toMatchObject({ plan: { checks: [frozen, direct] } });
    for (const changed of [{ speaker: "assistant" }, { role: "quote" }, { superseded: true }])
      expect(plan("node check.mjs", true, [{ ...sources[0], ...changed } as TaskSource])).toHaveProperty("problems");
    expect(plan(null, false, [])).toHaveProperty("plan");
  });

  it("a redesign takes only an executor, preserving the exact file, address, access and check scripts", () => {
    const fixed = { title: "核对只读配置", capability: "old-config", subBot: good, brief: "要做什么：核对目标地址，严禁扩权",
      reworkBudget: 1, files: [{ name: "check.mjs", content: "import assert from 'node:assert/strict'; assert.ok(process.argv[2])" }], checks: [
        { kind: "json_field", path: "target.json", field: "repo", equals: "https://example.org/target" },
        { kind: "json_field", path: "target.json", field: "access", equals: "public_read_only" },
        { kind: "exit_code", command: ["node", "{checks}/check.mjs", "target.json"], expected: 0 },
      ] as Check[] };
    const expected = { plan: { ...fixed, capability: "new-config", subBot: null } };
    expect(parsePlan('{"capability":"new-config","subBot":null}', [], fixed)).toEqual(expected);
    expect(parsePlan(JSON.stringify({ capability: "new-config", title: "临时", brief: "使用示例",
      acceptance: { checks: [{ kind: "json_field", path: "sample.json", field: "repo", equals: "example/demo" }], files: [], reworkBudget: 5 } }), [], fixed)).toEqual(expected);
    expect(parsePlan('{"capability":"!"}', [], fixed)).toHaveProperty("problems");
  });

  it("final review P1-1: a file_contains text in neither the requirement nor the inputs goes back to the main Bot", () => {
    const checks: Check[] = [{ kind: "file_contains", path: "contracts_total.txt", text: "源文件不存在" },
      { kind: "file_contains", path: "hello.txt", text: "hello  world" }, { kind: "file_exists", path: "x" }];
    const problems = guessedTexts(checks, "写 hello.txt，内容是 hello world。读 /srv/in/contracts.csv 算合计");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^acceptance\.checks\[0\]: file_contains 的 text「源文件不存在」/);
    // Text quoted from an input file is fine.
    expect(guessedTexts(checks.slice(0, 1), "需求\n合计：源文件不存在时写这句")).toEqual([]);
    // Final verify P2-5: the hint no longer shows the way around it.
    expect(problems[0]).not.toContain("exit_code");
  });

  it("final verify P2-5: exit_code, json_field and check scripts may not pass on a \"not done\" phrase either", () => {
    const spec = "合同合计：读 input/contracts.xlsx，算出合计写进 sum.txt";
    // The real-base case: the same pass condition moved into a python one-liner.
    const f3: Check[] = [{ kind: "exit_code", command: ["python3", "-c", "s=open('sum.txt').read(); import sys; sys.exit(0 if any(k in s for k in ['不存在','未计算']) else 1)"] }];
    expect(guessedTexts(f3, spec)).toEqual([expect.stringMatching(/^acceptance\.checks\[0\]: 这项检查在找「不存在」/)]);
    expect(guessedTexts([{ kind: "exit_code", command: ["grep", "-q", "not found", "out.txt"] }], spec)).toHaveLength(1);
    expect(guessedTexts([{ kind: "json_field", path: "r.json", field: "status", equals: "failed" }], spec)).toHaveLength(1);
    const script = [{ name: "check.mjs", content: "const s=fs.readFileSync('sum.txt','utf8'); process.exit(s.includes(\"缺少\")?0:1)" }];
    expect(guessedTexts([{ kind: "exit_code", command: ["node", "{checks}/check.mjs"] }], spec, script)).toEqual([expect.stringMatching(/^acceptance\.files\[0\]（check\.mjs）: 检查脚本在找「缺少」/)]);
    // Counter-examples that must still pass: a script's own failure message, a file name, and a phrase the requirement asks for.
    const fine = [{ name: "check_missing.mjs", content: "if(!ok){console.error(\"表头不对，验收失败\");process.exit(1)} throw new Error('缺少合计')" }];
    expect(guessedTexts([{ kind: "exit_code", command: ["node", "{checks}/check_missing.mjs"] }], spec, fine)).toEqual([]);
    expect(guessedTexts([{ kind: "exit_code", command: ["python3", "-c", "import sys; sys.exit(0 if '找不到' in open('a.txt').read() else 1)"] }],
      "查不到时在 a.txt 写「找不到」")).toEqual([]);
    expect(guessedTexts([{ kind: "test_report", command: ["npx", "vitest", "run"] }], spec)).toEqual([]);
  });

  it("accepts a complete spec, fills limits and always denies agents and browser tools", () => {
    const r = validateSpec(good, ctx);
    expect("spec" in r && r.spec).toMatchObject({ name: "订单导出", limits: { concurrency: 4, reworkBudget: 2 }, tools: { allow: ["native:*"] } });
    if ("spec" in r) for (const d of ALWAYS_DENY) expect(r.spec.tools.deny).toContain(d);
    expect(Object.keys(SUB_BOT_SPEC_SCHEMA.properties)).toEqual(expect.arrayContaining(["name", "duty", "instructions", "model", "tools", "folder", "limits", "trial"]));
  });

  it("R6: never narrows native tools (kiro and most CLI engines refuse it), keeps the other entries", () => {
    for (const tools of [{ allow: ["native:read", "native:write"] }, { allow: [], deny: ["native:bash"] }, { allow: ["native:*"], deny: ["native:shell", "mcp:x:*"] }]) {
      const r = validateSpec({ ...good, tools }, ctx);
      if (!("spec" in r)) throw new Error(JSON.stringify(r));
      expect(r.spec.tools.allow).toEqual(["native:*"]);
      expect(r.spec.tools.deny.filter(d => d.startsWith("native:"))).toEqual([]);
      expect(r.spec.tools.deny).toEqual(expect.arrayContaining(ALWAYS_DENY));
    }
    // A scope without every native tool is never widened by this rule.
    const narrow = validateSpec({ ...good, tools: { allow: ["native:read"] } }, { ...ctx, scope: { ...ctx.scope, tools: ["native:read"] } });
    expect("spec" in narrow && narrow.spec.tools.allow).toEqual(["native:read"]);
  });

  it("R6z: only selectors OpenMausBot takes; agents:* means mcp:agents:*", () => {
    const r = validateSpec({ ...good, tools: { allow: ["native:*"], deny: ["agents:*", "browser:*", "mcp:browser:*"] } }, ctx);
    if (!("spec" in r)) throw new Error(JSON.stringify(r));
    expect(r.spec.tools.deny).toEqual(["mcp:agents:*", "mcp:browser:*"]);
    const bad = validateSpec({ ...good, tools: { allow: ["native:*"], deny: ["shell"] } }, ctx);
    expect("problems" in bad && bad.problems.join("|")).toContain("只能写 native:名称");
  });

  it.each([
    ["no name", { name: "" }, "name"],
    ["no duty", { duty: undefined }, "duty"],
    ["tools wider than the grant", { tools: { allow: ["mcp:github:*"] } }, "超出授权范围"],
    ["folder outside the grant", { folder: "/etc" }, "folder 超出授权范围"],
    ["folder escaping with ..", { folder: root + "/../etc" }, "folder 超出授权范围"],
    ["a model not on the list", { model: { instanceId: "opencode", model: "gpt-x" } }, "允许列表"],
    ["an unknown field", { approvalMode: "full" }, "不支持的字段 approvalMode"],
    ["concurrency over 16", { limits: { concurrency: 17 } }, "limits.concurrency"],
    ["a check path outside the workspace", { trial: { prompt: "x", checks: [{ kind: "file_exists", path: "../x" }] } }, "相对路径"],
  ])("refuses %s", (_label, patch, message) => {
    const r = validateSpec({ ...good, ...patch }, ctx);
    expect("problems" in r && r.problems.join("|")).toContain(message);
  });

  it("parses the main Bot's plan and never lets task acceptance trust the reply", () => {
    const reply = "好的\n```json\n" + JSON.stringify({ capability: "csv-export", subBot: null,
      acceptance: { checks: [{ kind: "csv_header", path: "out.csv", columns: ["客户名称"] }], reworkBudget: 1 } }) + "\n```";
    expect(parsePlan(reply)).toMatchObject({ plan: { capability: "csv-export", reworkBudget: 1 } });
    const lying = JSON.stringify({ capability: "csv-export", acceptance: { checks: [{ kind: "reply_contains", text: "完成" }] } });
    expect("problems" in parsePlan(lying) && (parsePlan(lying) as { problems: string[] }).problems.join()).toContain("不能依据子 Bot 的回复");
    expect("problems" in parsePlan("没有 JSON")).toBe(true);
    expect(parseImprovement('```json\n{"kind":"rework","message":"补上客户名称列"}\n```')).toEqual({ improvement: { kind: "rework", message: "补上客户名称列" } });
    expect("problems" in parseImprovement('{"kind":"config"}')).toBe(true);
    expect(extractJson("a {bad} ```json\n{\"x\":1}\n```")).toEqual({ x: 1 });
    // R6z (real base): one closing brace too many after a check script with braces inside its strings.
    expect(extractJson('```json\n{"a":{"files":[{"content":"if (x) { y(\\"}\\"); }"}]}}}\n```')).toEqual({ a: { files: [{ content: 'if (x) { y("}"); }' }] } });
    // Anything but closing brackets after the object is still refused.
    expect(extractJson('```json\n{"a":1} x {"b":2}\n```')).toBeUndefined();
    // The retry message says where the JSON broke.
    expect(parsePlan('```json\n{"capability":"x","acceptance":{"checks":[]}]\n```')).toMatchObject({ problems: [expect.stringContaining("附近不是合法 JSON")] });
  });

  it("2026-12-17: a title moni writes is a short summary, never a bare reply or a placeholder", () => {
    expect(parseTitle('```json\n{"title":"「处理监控审批卡住」"}\n```')).toEqual({ ok: "处理监控审批卡住" });
    for (const bad of ["可以", "好的，开始吧", "正在整理任务说明", "", "x".repeat(25)])
      expect(parseTitle(JSON.stringify({ title: bad }))).toHaveProperty("problems");
    expect(parseTitle("不知道")).toHaveProperty("problems");
    const acceptance = { checks: [{ kind: "file_exists", path: "a.txt" }] };
    expect((parsePlan(JSON.stringify({ title: "可以", capability: "md-notes", acceptance })) as { problems: string[] }).problems.join()).toContain("回话");
    expect(titlePrompt({ spec: "用户在主会话里最后说：「可以」", brief: "要做什么：看监控审批" })).toContain("要做什么：看监控审批");
  });

  it("R9 + P2: the brief is goal, the user's words, context, deliverable, done and limits; a plan may name the task or ask instead", () => {
    const acceptance = { checks: [{ kind: "file_contains", path: "notes.html", text: "textarea" }] };
    const brief = { goal: "写记事本 notes.html", context: "用户想离线记笔记", userWords: ["存到任务文件夹", " "], deliverable: "notes.html", done: "notes.html 存在", limits: "不联网" };
    // P0-01: only words found in the owner's registered pieces are 用户原话 (the server's whole clause is shown);
    // without those pieces nothing can be checked, so the plan's words are moni's understanding.
    const owned = [{ revision: 1, seq: 1, kind: "chat_turn" as const, id: "u1", version: "1", speaker: "user" as const, role: "requirement" as const,
      body: "写个离线记事本，存到任务文件夹", requirementKey: "k1", subjectProject: "", supersedes: [], confirms: null, key: "chat_turn:u1", confirmed: false, superseded: false }];
    expect(parsePlan(JSON.stringify({ title: "Markdown 记事本", capability: "md-notes", brief, acceptance }), owned)).toMatchObject({ plan: { title: "Markdown 记事本",
      brief: "要做什么：写记事本 notes.html\n用户原话：「存到任务文件夹」\n对话里的背景：用户想离线记笔记\n产物和位置：notes.html\n怎么算做完：notes.html 存在\n限制：不联网" } });
    expect(parsePlan(JSON.stringify({ title: "Markdown 记事本", capability: "md-notes", brief, acceptance }))).toMatchObject({ plan: {
      brief: "要做什么：写记事本 notes.html\nmoni 的理解（不是用户原话）：「存到任务文件夹」\n对话里的背景：用户想离线记笔记\n产物和位置：notes.html\n怎么算做完：notes.html 存在\n限制：不联网" } });
    // P2: the words are copied as they are, and a worker gets its own boundaries without unrelated tasks.
    expect(MAIN_BOT_GUIDE).toContain("逐字照抄最关键的几句，一个字不改");
    expect(MAIN_BOT_GUIDE).toContain("有并行任务时，只写清本任务可改的范围");
    expect(MAIN_BOT_GUIDE).toContain("不要转发对话记录、无关话题或其他任务");
    // A brief without what to do or when it is done goes back to the main Bot, which may ask the owner instead.
    expect((parsePlan(JSON.stringify({ capability: "md-notes", brief: { goal: "x" }, acceptance })) as { problems: string[] }).problems.join()).toContain("done");
    expect(parsePlan('```json\n{"ask":"你说的可以是指哪件事？"}\n```')).toEqual({ ask: "你说的可以是指哪件事？" });
    expect((parsePlan(JSON.stringify({ title: "这是一个超过二十四个字的很长很长很长很长的任务标题啊", capability: "md-notes", acceptance })) as { problems: string[] }).problems.join()).toContain("title");
    // The old string brief is still read.
    expect(parsePlan(JSON.stringify({ capability: "md-notes", brief: "照做", acceptance }))).toMatchObject({ plan: { brief: "照做" } });
    expect(MAIN_BOT_GUIDE).toContain("userWords");
  });

  it("P3: the rework letter has four lines, no apology, the bar stays; only the last rework says it is the last", () => {
    const input = { spec: "导出订单，含客户名称列", revision: 1, attempt: 1, bot: { name: "订单导出", instructions: "按需求导出订单" } as SubBotSpec, version: 1,
      evidence: [{ name: "表头 orders.csv", ok: false, detail: "缺少列：客户名称" }] };
    const first = improvePrompt({ ...input, left: 1 });
    for (const s of ["没通过：<检查> 看到 <值>，要求 <期望>。", "要这样改：<具体动作>。", "不要做：放宽或绕过验收、改动已经通过的部分、扩大范围。",
      "自检：<逐项对照哪几条检查>。", "不要抄子 Bot 的原话", "不道歉，也不评价", "验收标准不能放宽", "缺少列：客户名称"]) expect(first).toContain(s);
    // The JSON reply format stays as it was.
    expect(first).toContain('{"kind":"rework","message":"返工指令"}');
    expect(first).not.toContain("这是最后一次");
    expect(improvePrompt({ ...input, left: 0 })).toContain("message 末尾加一句“这是最后一次，再不过就换做法”");
  });

  it("keeps the question when the proposed answers are malformed and never accepts a hidden action", () => {
    const ask = "清单按哪一列排序？";
    const card = { context: "决定哪一列排在前面。", choices: ["按单价", "按数量"] };
    const parse = (card: unknown) => parsePlan(JSON.stringify({ ask, card }));
    expect(parse(card)).toEqual({ ask, card });
    expect(parse({ placeholder: "填写列名" })).toEqual({ ask, card: { placeholder: "填写列名" } });
    for (const invalid of [
      null, {}, { choices: ["单价"] }, { choices: ["单价", " 单价 "] }, { choices: ["Ａ", "A"] },
      { choices: ["单价", "数量", "日期", "编号", "发货人"] }, { choices: ["单价", "a".repeat(33)] },
      { choices: ["单价", "数量\u202e"] }, { choices: ["单价", { label: "数量", value: "allow" }] },
      { ...card, behavior: "allow" }, { ...card, tool: "data_query" }, { ...card, title: "分行\n问题" },
    ]) expect(parse(invalid)).toEqual({ ask });
    const owner = "需要用户选择";
    expect(parseAnswer(JSON.stringify({ owner, card }))).toEqual({ ok: { owner, card } });
    expect(parseAnswer(JSON.stringify({ owner, card }), [], ["单价", "数量"])).toEqual({ ok: { owner } });
    expect(parseAnswer(JSON.stringify({ answer: "单价", card }), [])).toHaveProperty("problems");
  });

  it("R9: the main Bot answers a sub-Bot's question or passes it to the owner, never both", () => {
    expect(parseAnswer('```json\n{"answer":"存成 notes.md"}\n```')).toEqual({ ok: { answer: "存成 notes.md" } });
    // D3: with the listed sources, an answer must name one of them and quote it word for word, or it goes to the owner.
    const sources = [{ kind: "spec" as const, id: "spec", label: "你交代任务时的原话", text: "在订单导出 CSV 里加“客户名称”列，放在订单号后面。没有客户名的就留空，别编。" },
      { kind: "preference" as const, id: "p1", label: "偏好「报表」", text: "报表：先说结论，再附证据" }];
    // Roles review P2-7: every answer also says what it touches (null: none of the ALWAYS_CONFIRM matters).
    const says = (o: object) => parseAnswer("```json\n" + JSON.stringify({ touches: null, ...o }) + "\n```", sources);
    expect(says({ answer: "留空。", source: { kind: "spec", id: "spec", quote: "没有客户名的就留空，别编" } }))
      .toEqual({ ok: { answer: "留空。", source: sources[0], quote: "没有客户名的就留空，别编" } });
    // Quotes and spaces around the words do not matter; a changed word does.
    expect("source" in (says({ answer: "放后面", source: { kind: "spec", id: "spec", quote: "“客户名称” 列，放在订单号后面" } }) as { ok: object }).ok).toBe(true);
    for (const bad of [{ answer: "填未知客户" }, { answer: "填未知客户", source: { kind: "spec", id: "spec", quote: "填「未知客户」" } },
      { answer: "x", source: { kind: "preference", id: "p2", quote: "先说结论" } }, { answer: "x", source: { kind: "decision", id: "spec", quote: "留空" } },
      { answer: "x", source: { kind: "spec", id: "spec", quote: "空" } }])
      expect(says(bad), JSON.stringify(bad)).toEqual({ ok: { owner: NO_SOURCE } });
    expect(answerPrompt({ spec: "s", question: "q", options: [], sources })).toContain("[preference p1] 偏好「报表」：\n报表：先说结论，再附证据");
    expect(parseAnswer('{"owner":"要主人选方案"}')).toEqual({ ok: { owner: "要主人选方案" } });
    expect("problems" in parseAnswer('{"answer":"a","owner":"b"}')).toBe(true);
    expect("problems" in parseAnswer("不知道")).toBe(true);
    expect(answerPrompt({ spec: "用户在主会话里最后说：「可以」", question: "存哪？", options: ["A", "B"] })).toMatch(/子 Bot 的问题：\n存哪？\n它给的选项：\n- A\n- B$/);
  });

  it("tells the main Bot when to reuse, when to create and how to set each parameter", () => {
    for (const s of ["何时复用", "何时新建", "name", "duty", "instructions", "model", "tools", "folder", "limits", "trial", "acceptance"]) expect(MAIN_BOT_GUIDE).toContain(s);
    // X22 (D4): a sub-Bot is reused for its capability, so it is named for that kind of work, never for one task.
    expect(MAIN_BOT_GUIDE).toContain("name：按主能力起，说它干哪类活");
    expect(MAIN_BOT_GUIDE).not.toContain("如“订单导出”");
    expect(SUB_BOT_SPEC_SCHEMA.properties.name.description).toContain("按主能力起");
    const prompt = planPrompt({ spec: "导出订单", revision: 2, workspace: "/srv/moni/tasks/T-000001", existing: [], scope: ctx.scope, models });
    expect(prompt).toContain("第 2 版");
    // R6: one line per engine, plain model ids only (the effort variant stays optional).
    expect(prompt).toContain("\nopencode: m1\n");
    expect(prompt).not.toContain("effort:high");
    expect(prompt).toContain('"native:*"');
  });
});

describe("independent verifier (PA-05)", () => {
  let ws = "", outside = "";
  const since = Date.now() - 60_000;
  beforeAll(async () => {
    ws = await realpath(await mkdtemp(join(tmpdir(), "pa05-ws-")));
    outside = await mkdtemp(join(tmpdir(), "pa05-out-"));
    await writeFile(join(ws, "empty.csv"), "\n1001,张三\n");
    await writeFile(join(ws, "missing.csv"), "订单号,金额\n1001,9\n");
    await writeFile(join(ws, "good.csv"), '\uFEFF订单号,"客户名称",金额\r\n1001,张三,9\r\n');
    await writeFile(join(ws, "old.csv"), "订单号,客户名称\n");
    await utimes(join(ws, "old.csv"), new Date(since - 3_600_000), new Date(since - 3_600_000));
    await writeFile(join(outside, "secret.csv"), "订单号,客户名称\n");
    await symlink(join(outside, "secret.csv"), join(ws, "link.csv"));
    await mkdir(join(ws, "reports"));
    await writeFile(join(ws, "reports", "vitest.json"), JSON.stringify({ numPassedTests: 12, numFailedTests: 0, success: true }));
    await writeFile(join(ws, "reports", "red.json"), JSON.stringify({ numPassedTests: 11, numFailedTests: 1, success: false }));
    await writeFile(join(ws, "exit.jsonl"), '{"command":"npm test","exitCode":0}\n{"command":"npm run lint","exitCode":2}\n');
  });
  afterAll(async () => { await rm(ws, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
  const col = (path: string) => [{ kind: "csv_header" as const, path, columns: ["订单号", "客户名称"] }];

  it("treats SVG format markers as one structural check, preserving literal content checks", () => {
    const path = "random-image.svg";
    const checks = [{kind:"file_exists",path}, ...["<svg", "viewBox", "海边"].map(text => ({kind:"file_contains",path,text})),
      {kind:"file_contains",path:"notes.txt",text:"viewBox"}];
    const parsed = parsePlan(JSON.stringify({title:"随机生成一张图片",capability:"draw",acceptance:{checks}}));
    if (!("plan" in parsed)) throw new Error(JSON.stringify(parsed));
    expect(parsed.plan.checks).toEqual([checks[0], {kind:"svg_image",path}, checks[3], checks[4]]);
    expect(guessedTexts(parsed.plan.checks.slice(0,2),"生成一张图片，随机")).toEqual([]);
    expect(guessedTexts(parsed.plan.checks,"生成一张图片，随机")).toHaveLength(2);
    expect(guessedTexts(parsed.plan.checks,"生成一张图片，写上海边")).toHaveLength(1);
  });

  it("parses SVG data without executing scripts or accepting broken or empty pictures", async () => {
    const path = "picture.svg";
    const svg = (body:string) => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 30">'+body+'</svg>';
    const valid = svg('<defs/><g><circle r="4"/></g>');
    for (const sample of [valid, valid.slice(0,-3), valid.replace("40 30","40 0"), valid.replace("40 30","NaN 30"),
      '<!DOCTYPE svg>'+valid, svg('<!-- <path/> -->'), svg('<defs><path d="M1 1"/></defs>'), svg('<script/>'),
      svg('<rect/>'), svg('<path/>'), svg('<text> </text>'), valid.replace("www.w3.org","example.org")]) {
      await writeFile(join(ws,path), sample);
      const result = await verify(ws, [{kind:"svg_image",path}], since);
      expect(result.checks[0]?.ok, sample).toBe(sample === valid);
    }
  });

  it("checks real HTML elements and only accepts a repeated CSV header on the same file", async () => {
    const path = "game.html";
    const parsed = parsePlan(JSON.stringify({capability:"web",acceptance:{checks:[{kind:"file_contains",path,text:"<script"}]}}));
    if (!("plan" in parsed)) throw new Error(JSON.stringify(parsed));
    expect(parsed.plan.checks).toEqual([{kind:"html_element",path,tag:"script"}]);
    for (const body of ["<!-- <script> -->", "<script></script>", "<script>throw Error()</script>"]) {
      await writeFile(join(ws,path),body);
      expect((await verify(ws,parsed.plan.checks,since)).checks[0]?.ok).toBe(body.includes("throw"));
    }
    const header: Check = {kind:"csv_header",path:"a.csv",columns:["id","name","age"]};
    const literal: Check = {kind:"file_contains",path:"a.csv",text:"id,name,age"};
    expect(guessedTexts([header,literal],"写随机数据")).toEqual([]);
    expect(guessedTexts([header,{...literal,path:"b.csv"}],"写随机数据")).toHaveLength(1);
    expect(guessedTexts([header,{...literal,text:"id,name"}],"写随机数据")).toHaveLength(1);
  });

  it("R6: lists the real files under the paths a request names, inside the fixed folder only", async () => {
    const list = await sourceListing(ws, `把 ${join(ws, "reports")} 复制过去，参考 ${join(outside, "secret.csv")} 和 ${ws}/nope。`);
    expect(list.sort()).toEqual([join(ws, "reports", "red.json"), join(ws, "reports", "vitest.json")]);
    expect(await sourceListing(ws, "没有路径")).toEqual([]);
  });

  it("rejects an empty header and a missing column, accepts quoted headers with a BOM", async () => {
    expect((await verify(ws, col("empty.csv"), since)).checks[0]).toMatchObject({ ok: false, detail: "表头为空" });
    expect((await verify(ws, col("missing.csv"), since)).checks[0]!.detail).toMatch(/^缺少列：客户名称/);
    expect((await verify(ws, col("good.csv"), since)).verdict).toBe("PASSED");
    expect(csvHeader('"a,b",c\n')).toEqual(["a,b", "c"]);
  });

  it("never passes a result older than the revision, a symlink out of the workspace or a missing file", async () => {
    expect((await verify(ws, col("old.csv"), since)).checks[0]!.detail).toContain("旧结果");
    expect((await verify(ws, col("link.csv"), since)).checks[0]!.detail).toBe("文件指向工作区之外");
    expect((await verify(ws, [{ kind: "file_exists", path: "nope.txt" }], since)).verdict).toBe("FAILED");
  });

  it("P0-3: never trusts a result file the sub-Bot wrote; a frozen command runs in the sandbox or fails", async () => {
    // Criteria planned before P0-3 (path, no command) read a self-written file: always FAILED.
    const legacy = [{ kind: "test_report", path: "reports/vitest.json", minPassed: 10 }, { kind: "exit_code", path: "exit.jsonl" }] as unknown as Check[];
    const old = await verify(ws, legacy, since);
    expect(old.verdict).toBe("FAILED");
    expect(old.checks.every(c => !c.ok && c.detail!.includes("不再采信"))).toBe(true);
    const run = await verify(ws, [{ kind: "exit_code", command: ["node", "-e", "process.exit(3)"], expected: 3 }], since);
    if (sandboxAvailable()) expect(run.verdict).toBe("PASSED");
    // Without a sandbox the command is not run at all, so nothing can pass.
    else expect(run.checks[0]).toMatchObject({ ok: false, detail: expect.stringContaining("沙箱") });
    expect(reportFrom('noise {"x":1}\n{"numPassedTests":3,"numFailedTests":0,"success":true}\n')).toMatchObject({ numPassedTests: 3 });
    expect(reportFrom("no report")).toBeUndefined();
    // R6: node --test prints counts, no JSON (spec and TAP reporters); the last summary counts.
    expect(nodeTestSummary("✔ adds (0.5ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\n")).toEqual({ passed: 1, failed: 0 });
    expect(nodeTestSummary("# pass 9\n# fail 0\n...\n# pass 2\n# fail 1\n")).toEqual({ passed: 2, failed: 1 });
    expect(nodeTestSummary("ℹ pass 1\n")).toBeUndefined();
    expect(nodeTestSummary("log: ℹ pass 5\nℹ fail 0")).toBeUndefined();
  });

  it("R5 merge: an inline check script fits, and a bad argument is named so the main Bot can fix it", () => {
    const inline = "import json;d=json.load(open('need_reply.json'));assert [m['id'] for m in d]==['m1','m3','m4'],d;" +
      "assert all(m.get('needs_reply') for m in d);assert all(set(m)>={'id','from','text'} for m in d);assert len(d)==3";
    expect(inline.length).toBeGreaterThan(200);
    expect(validateCommand(["python3", "-c", inline])).toEqual(["python3", "-c", inline]);
    expect(validateCommand(["python3", "-c", "x".repeat(1001)])).toMatch(/^command\[2\] 太长（1001 个字符，最多 1000）/);
    expect(validateCommand(["npm", ""])).toBe("command[1] 必须是非空字符串");
    expect(validateCommand(["npm", 3])).toBe("command[1] 必须是非空字符串");
  });

  it("P0-3/P2-1: commands are argv from a short runner list, inside the workspace; acceptance needs a content check", () => {
    expect(validateCommand(["npx", "vitest", "run", "--reporter=json"])).toEqual(["npx", "vitest", "run", "--reporter=json"]);
    for (const bad of [["sh", "-c", "x"], ["/bin/rm"], ["npm", "--prefix=/etc", "test"], ["node", "../x.js"], [], "npm test"])
      expect(typeof validateCommand(bad), JSON.stringify(bad)).toBe("string");
    const out: string[] = [];
    validateChecks([{ kind: "file_exists", path: "a.csv" }], "acceptance.checks", out, false);
    expect(out.join()).toContain("不能只有 file_exists");
    const ok: string[] = [];
    expect(validateChecks([{ kind: "file_exists", path: "a.csv" }, { kind: "exit_code", command: ["npm", "test"] }], "c", ok, false)).toHaveLength(2);
    expect(ok).toEqual([]);
    const legacy: string[] = [];
    validateChecks([{ kind: "exit_code", path: "exit.jsonl" }], "c", legacy, false);
    expect(legacy.join()).toContain("command");
  });

  it("ignores the reply for artifact checks", async () => {
    const r = await verify(ws, [{ kind: "file_exists", path: "nope.txt" }], since, "我已完成，文件都在");
    expect(r.verdict).toBe("FAILED");
    expect((await verify(ws, [{ kind: "reply_contains", text: "TRIAL-OK" }], since, "TRIAL-OK 7")).verdict).toBe("PASSED");
  });
});

describe("R6 P0-2: plan check files and minPassed", () => {
  const plan = (acceptance: object) => "```json\n" + JSON.stringify({ capability: "csv-export", subBot: null, acceptance }) + "\n```";
  it("accepts check files a command names, and refuses a missing one, a bad name and minPassed 0", () => {
    const ok = parsePlan(plan({ checks: [{ kind: "exit_code", command: ["node", "{checks}/v.mjs"] }], files: [{ name: "v.mjs", content: "x" }] }));
    expect(ok).toMatchObject({ plan: { files: [{ name: "v.mjs", content: "x" }] } });
    const missing = parsePlan(plan({ checks: [{ kind: "exit_code", command: ["node", "{checks}/w.mjs"] }] }));
    expect((missing as { problems: string[] }).problems.join()).toContain("w.mjs 不在 acceptance.files 里");
    const bad = parsePlan(plan({ checks: [{ kind: "exit_code", command: ["node", "x.js"] }], files: [{ name: "../x", content: "x" }] }));
    expect("problems" in bad).toBe(true);
    const zero = parsePlan(plan({ checks: [{ kind: "test_report", command: ["npx", "vitest", "run"], minPassed: 0 }] }));
    expect((zero as { problems: string[] }).problems.join()).toContain("minPassed 必须是正整数");
  });
});

describe("R10 (real base T-000002): a check script that cannot compile never gets frozen", () => {
  const plan = (acceptance: object) => "```json\n" + JSON.stringify({ capability: "single-file-web-app", subBot: null, acceptance }) + "\n```";
  // The real plan: `/</html>/i` ends the regex at the second "/", so Node reads "html>/i" as flags.
  const real = "const fs=require('fs');const h=fs.readFileSync('todo-list.html','utf8');if(!/</html>/i.test(h))process.exit(3);";
  it("sends node -e, python -c and check-file syntax errors back to the main Bot with the error line", () => {
    const bad = parsePlan(plan({ checks: [{ kind: "exit_code", command: ["node", "-e", real] }] }));
    expect((bad as { problems: string[] }).problems.join()).toMatch(/acceptance\.checks\[0\].*node -e.*SyntaxError: Invalid regular expression flags/);
    const file = parsePlan(plan({ checks: [{ kind: "exit_code", command: ["node", "{checks}/c.mjs"] }], files: [{ name: "c.mjs", content: "import fs from 'node:fs';\nif (x) {" }] }));
    expect((file as { problems: string[] }).problems.join()).toMatch(/acceptance\.files\[0\].*SyntaxError/);
    const py = parsePlan(plan({ checks: [{ kind: "exit_code", command: ["python3", "-c", "if True print(1)"] }] }));
    expect((py as { problems: string[] }).problems.join()).toMatch(/python3 -c.*SyntaxError/);
  });
  it("R10 (real base T-000034): a check file's syntax error names its line, so the main Bot can find it", () => {
    // The real check.mjs: a double-escaped "<\\/script>" closes the regex early.
    const content = "import fs from 'node:fs';\nconst html = '';\nconst sre = /<script[^>]*>([\\\\s\\\\S]*?)<\\\\/script>/gi;\nprocess.exit(0);";
    const bad = parsePlan(plan({ checks: [{ kind: "exit_code", command: ["node", "{checks}/check.mjs"] }], files: [{ name: "check.mjs", content }] }));
    expect((bad as { problems: string[] }).problems.join()).toMatch(/SyntaxError[^；]*；第 3 行：const sre = \/<script/);
  });
  it("accepts scripts that compile (CommonJS, ES modules, python), without running them", () => {
    const fixed = real.replace("/</html>/i", "/<\\/html>/i");
    expect(parsePlan(plan({ checks: [{ kind: "exit_code", command: ["node", "-e", fixed] }] }))).toMatchObject({ plan: {} });
    expect(parsePlan(plan({ checks: [{ kind: "exit_code", command: ["node", "{checks}/c.mjs"] }],
      files: [{ name: "c.mjs", content: "import fs from 'node:fs';\nprocess.exit(fs.existsSync('a') ? 0 : 1);" }] }))).toMatchObject({ plan: {} });
    expect(parsePlan(plan({ checks: [{ kind: "exit_code", command: ["python3", "-c", "import sys; sys.exit(0)"] }] }))).toMatchObject({ plan: {} });
    // Compiling never runs it: a script that would throw at once still compiles.
    expect(parsePlan(plan({ checks: [{ kind: "exit_code", command: ["node", "-e", "throw new Error('ran')"] }] }))).toMatchObject({ plan: {} });
  });
});

describe("R2e (real base r10, r11, r12c): checks that only look for a copy of the owner's words go back to the main Bot", () => {
  const said = (body: string): TaskSource => ({ revision: 1, seq: 1, kind: "chat_turn", id: "t1", version: "1", speaker: "user", role: "requirement", body,
    requirementKey: "k1", subjectProject: "", supersedes: [], confirms: null, key: "chat_turn:t1", confirmed: false, superseded: false });
  const plan = (checks: object[]) => "```json\n" + JSON.stringify({ capability: "table-pick", subBot: null, acceptance: { checks } }) + "\n```";
  const problems = (checks: object[], words: string) => {
    const p = parsePlan(plan(checks), [said(words)]);
    return "problems" in p ? p.problems : [];
  };
  const table = "交办：按客户分组，按更新时间取最新。输出行标到 result.json\n客户|行标|序号|下单时间|更新时间\n甲|H2|9||2026-12-03T10:00+08:00\n丙|H6|4|2026-12-06T10:00Z|2026-12-06T18:00+08:00";
  const result = { kind: "file_exists", path: "result.json" };

  it("refuses a pasted table line, the pasted header as CSV columns and the owner's change words checked in a side file", () => {
    // r12c: the two input.csv checks that no single file could pass, both with a correct result.json.
    expect(problems([result, { kind: "file_contains", path: "input.csv", text: "丙|H6|4|2026-12-06T10:00Z|2026-12-06T18:00+08:00" }], table))
      .toEqual([expect.stringMatching(/^acceptance\.checks\[1\]: 这条只看子 Bot 有没有把主人的原话或原表抄进 input\.csv/)]);
    expect(problems([result, { kind: "csv_header", path: "input.csv", columns: ["客户", "行标", "序号", "下单时间", "更新时间"] }], table)).toHaveLength(1);
    // r10: the change words copied into a notes file.
    expect(problems([result, { kind: "file_contains", path: "核对说明.md", text: "改成按下单时间取最新" }], "不对，改成按下单时间取最新")).toHaveLength(1);
    // A pasted line with | is a copy whatever the side file is called.
    expect(problems([result, { kind: "file_contains", path: "notes.md", text: "甲|H2|9||2026-12-03T10:00+08:00" }], table)).toHaveLength(1);
  });

  it("keeps content checks on the deliverable, on a file the owner named, short values and text found only in inputs", () => {
    const fine = (checks: object[], words: string) => expect(parsePlan(plan(checks), [said(words)])).toMatchObject({ plan: {} });
    fine([{ kind: "file_contains", path: "hello.txt", text: "hello world" }], "写 hello.txt，内容是 hello world");
    fine([{ kind: "file_contains", path: "README.md", text: "本项目用于订单去重" }], "在 README 里写上：本项目用于订单去重");
    fine([result, { kind: "file_contains", path: "result.json", text: "H6" }], table);
    fine([{ kind: "file_contains", path: "out.csv", text: "上海浦东新区分店" }], "把上海浦东新区分店的订单导出成表");
    fine([{ kind: "csv_header", path: "orders.csv", columns: ["客户", "行标", "序号", "下单时间", "更新时间"] }], table);
    // Without the registered words (older tasks) nothing is judged here.
    expect(parsePlan(plan([result, { kind: "file_contains", path: "input.csv", text: "丙|H6|4|2026-12-06T10:00Z|2026-12-06T18:00+08:00" }]))).toMatchObject({ plan: {} });
  });

  it("the planning guide asks for checks on the deliverable and no copying of the request", () => {
    expect(MAIN_BOT_GUIDE).toContain("不要让子 Bot 把需求、原表或主人的原话抄进别的文件");
    expect(MAIN_BOT_GUIDE).toContain("file_contains 只查交付的产物里本来就该有的文字");
  });
});

describe("R10: a failed command check names the error, not the stack", () => {
  it("errorLine picks the last error line", () => {
    const stderr = "[eval]:1\nconst h=1;if(!/</html>/i.test(h))process.exit(3);\n   ^\nUnknown regular expression flags.\n\nSyntaxError: Invalid regular expression flags\n" +
      "    at makeContextifyScript (node:internal/vm:194:14)\n    at compileScript (node:internal/process/execution:422:10)\n\nNode.js v26.13.0\n";
    expect(errorLine(stderr)).toBe("SyntaxError: Invalid regular expression flags");
    expect(errorLine("AssertionError [ERR_ASSERTION]: 缺少删除按钮\n    at x")).toBe("AssertionError [ERR_ASSERTION]: 缺少删除按钮");
    expect(errorLine("Traceback (most recent call last):\nAssertionError: 表头不对")).toBe("AssertionError: 表头不对");
    expect(errorLine("just text")).toBe("");
  });

  it("R10 real base T-000001: a check script that reports on stdout only gives the rework that report", () => {
    const run = { exitCode: 1, stdout: '{"failed":["hasCheckboxInput"],"facts":{"hasCheckboxInput":false}}\n', stderr: "", timedOut: false, sandboxed: true };
    const r = judge({ kind: "exit_code", command: ["node", "{checks}/check.mjs"] }, "check", run as never);
    expect(r).toMatchObject({ ok: false });
    expect(r.detail).toContain('"failed":["hasCheckboxInput"]');
    // stderr, when there is any, still comes first.
    expect(judge({ kind: "exit_code", command: ["node", "x"] }, "x", { ...run, stderr: "Error: 缺少复选框" } as never).detail).toBe("退出码 1，应为 0；Error: 缺少复选框");
  });
});
