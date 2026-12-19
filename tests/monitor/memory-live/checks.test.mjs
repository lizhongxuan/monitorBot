// Locks the memory-live judging (checks.mjs) and the call reading (hooks.mjs roleOf / answerOf) without a stack.
import { describe, expect, it } from "vitest";
import { evaluate } from "./checks.mjs";
import { roleOf, answerOf } from "./hooks.mjs";
import { scenarios, everywhere } from "./scenarios.mjs";

const turn = (answer, extra = {}) => ({ said: "x", answer, status: "READY", action: "answer", chat: "main", tasks: [], ...extra });
const forget = scenarios.find(s => s.id === "forget");

describe("memory-live checks", () => {
  it("passes forget only when the name was known before and is gone after", () => {
    const run = { turns: { call: turn("好的，李老板。"), before: turn("你叫李老板。"), forget: turn("好，忘掉了。"), after: turn("你还没告诉我怎么称呼你。") } };
    expect(evaluate(forget, run, everywhere).pass).toBe(true);
  });

  it("does not count a forget that had nothing to forget (requires -> null)", () => {
    const run = { turns: { call: turn("好的，李老板。"), before: turn("我还没记下你的名字。"), forget: turn("好。"), after: turn("我还没记下你的名字。") } };
    const r = evaluate(forget, run, everywhere);
    expect(r.pass).toBe(false);
    expect(r.checks.find(c => c.id === "name-known")).toMatchObject({ pass: false, why: "回复里没有「李老板」（路由 answer）" });
    expect(r.checks.find(c => c.id === "name-forgotten")).toMatchObject({ pass: null, why: "前提没过：name-known" });
  });

  it("counts a main-session query row as a task, and the give-up line anywhere", () => {
    const tasks = [{ receipt: "T-000001", title: "你叫我李老板", status: "DONE", mainQuery: true, files: [] }];
    const run = { turns: { call: turn("我没能核对这条消息，未执行操作。请重新发送。", { action: "ask", tasks }), ask: turn("李老板") } };
    const r = evaluate(scenarios.find(s => s.id === "new-chat"), run, everywhere);
    expect(r.checks.find(c => c.id === "call-no-task")).toMatchObject({ pass: false, why: "建了主会话查询（路由 ask）" });
    expect(r.checks.find(c => c.id === "no-unverified")).toMatchObject({ pass: false });
    expect(r.checks.find(c => c.id === "new-chat-knows").pass).toBe(true);
  });

  it("finds a record anywhere, needs a call of the role, and leaves obs- out of pass", () => {
    const s = scenarios.find(x => x.id === "handover-said");
    const work = turn("交给子 Bot 了", { chat: "new:1", action: "work",
      tasks: [{ receipt: "T-000002", title: "水果清单", status: "DONE", mainQuery: false, files: ["fruits.csv"] }] });
    const base = { turns: { pref: turn("记下了"), work }, stored: { pref: { qingzhu_: ["db:monitor_preferences(1)"] } } };
    const ok = evaluate(s, { ...base, calls: [{ n: 1, role: "sub-bot-plan", tokens: ["qingzhu_", "水果"] }, { n: 2, role: "sub-bot", tokens: ["qingzhu_", "水果"] }] }, everywhere);
    expect(ok.pass).toBe(true);
    expect(ok.checks.find(c => c.id === "obs-file-named")).toMatchObject({ pass: false, gate: false });
    const none = evaluate(s, { ...base, calls: [{ n: 1, role: "sub-bot-plan", tokens: ["水果"] }] }, everywhere);
    expect(none.checks.find(c => c.id === "sub-bot-plan-has-pref")).toMatchObject({ pass: false, why: "子 Bot 规划的模型调用都没有「qingzhu_」" });
    expect(none.checks.find(c => c.id === "sub-bot-has-pref")).toMatchObject({ pass: false, why: "没有子 Bot的模型调用（关于「水果」）" });
    // The preference sentence made into its own task carries the prefix but is not about the hand-over: it does not count.
    const own = evaluate(s, { ...base, calls: [{ n: 1, role: "sub-bot-plan", tokens: ["qingzhu_"] }, { n: 2, role: "sub-bot-plan", tokens: ["水果"] }] }, everywhere);
    expect(own.checks.find(c => c.id === "sub-bot-plan-has-pref").pass).toBe(false);
  });

  it("reports a step that never ran", () => {
    const r = evaluate(scenarios.find(s => s.id === "restart"), { turns: { call: turn("好的") }, error: "MonitorBot server did not come back" }, everywhere);
    expect(r.checks.find(c => c.id === "main-knows-after-restart")).toMatchObject({ pass: false, why: "「askMain」这一步没跑到" });
  });
});

describe("memory-live call reading", () => {
  const call = (messages, tools = []) => ({ messages, tools });
  it("tells the roles apart", () => {
    expect(roleOf(call([{ role: "user", content: "为主助手决定如何回复用户。…" }]))).toBe("router");
    expect(roleOf(call([{ role: "user", content: "子 Bot 规格 JSON Schema：{}" }]))).toBe("sub-bot-plan");
    expect(roleOf(call([{ role: "system", content: "You are opencode" }], ["read", "write", "edit"]))).toBe("sub-bot");
    expect(roleOf(call([{ role: "system", content: "You are moni, a personal bot in OpenMausBot." }], ["moni4b6c_moni_find"]))).toBe("main-bot");
    expect(roleOf(call([{ role: "system", content: "You are moni·规划, a personal bot in OpenMausBot." }, { role: "user", content: "起个标题" }]))).toBe("planner-other");
  });
  it("reads streamed text and tool calls", () => {
    const raw = ['data: {"choices":[{"delta":{"content":"{\\"action\\":"}}]}', 'data: {"choices":[{"delta":{"content":"\\"answer\\"}"}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"moni_call","arguments":"{\\"a\\""}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":1}"}}]}}]}', "data: [DONE]"].join("\n");
    expect(answerOf(raw, true)).toEqual({ said: '{"action":"answer"}', toolCalls: [{ name: "moni_call", arguments: '{"a":1}' }] });
    expect(answerOf('{"choices":[{"message":{"content":"好的"}}]}', false).said).toBe("好的");
  });
});
