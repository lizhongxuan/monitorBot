// R5 line U: the UI acceptance fixes that are pure logic.
import { describe, expect, it } from "vitest";
import { everyMinutes, splitDelegation } from "../../../server/routes/monitor/demo/delegation.ts";
import { delegationAnswer } from "../../../server/routes/monitor/chat.ts";
import { buildHealthResponse } from "../../../server/routes/monitor/health.ts";
import { splitCommand, validateChecks } from "../../../server/monitor/managed-bots/spec.ts";
import { UNISOLATED, verify } from "../../../server/monitor/managed-bots/acceptance.ts";
import { watchDetail } from "../../../server/monitor/managed-bots/runner.ts";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLabel } from "./audit-labels";
import { actionLabel, impactLabel, itemLabel, scopeLabel } from "./MemorySettings";
import { engineName, mainProfile } from "./BotSettings";
import { acceptanceView, taskControls, timeLeft } from "./task-control";
import { botLoad, buildSubRows, groupRows, rowMeta, subBots } from "./sessions";
import { failedTotal, issueTitle } from "./health-model";
import type { TaskStatus, TaskView } from "./task-contract";

const S1 = "S1 订单导出：读 /Users/me/data/orders.csv，导出为 orders_export.csv";
describe("UI P0-1 一句话交办多件事", () => {
  it("编号列表拆成多项，监控项变成监控并带间隔", () => {
    const d = splitDelegation(`帮我同时做三件事：1) ${S1}；2) S2 消息筛选：把需要我回复的筛出来；3) 每 15 分钟监控本机测试结果`)!;
    expect(d.items.map(i => i.kind)).toEqual(["task", "task", "monitor"]);
    expect(d.items[0]!.spec).toBe(S1);
    expect(d.items[2]).toMatchObject({ everyMinutes: 15 });
    expect(splitDelegation("帮我做两件事\n1. 导出订单\n2. 持续监控构建")!.items.map(i => i.kind)).toEqual(["task", "monitor"]);
    expect(splitDelegation("请分别处理：①整理周报 ②盯着线上测试")!.items).toHaveLength(2);
  });
  it("列表里的业务数据监控登记成监控需求，本机检查仍是监控任务", () => {
    const d = splitDelegation("帮我同时做三件事：1) 导出订单；2) 监控支付接口 5 分钟内失败 3 次时提醒我；3) 每 10 分钟监控本机 npm test")!;
    expect(d.items.map(i => i.kind)).toEqual(["task", "demand", "monitor"]);
    expect(d.items[1]).not.toHaveProperty("everyMinutes");
    // A monitor word the request parser does not take stays a monitor task (no silent drop).
    expect(splitDelegation("帮我做两件事：1) 导出订单 2) 持续关注报表")!.items.map(i => i.kind)).toEqual(["task", "monitor"]);
    const text = delegationAnswer([{ receipt: "T-000001", title: "导出订单" }, { title: "监控支付接口", demand: "已登记监控需求「支付接口」。" }]);
    expect(text).toContain("好，2 件同时做：");
    expect(text).toContain("2. 「监控支付接口」 · 已登记监控需求");
    expect(text).toMatch(/每件做好告诉你。监控需求在「监控」页审核后启用。$/);
    expect(delegationAnswer([{ title: "监控支付接口", demand: "已登记。" }])).toMatch(/^好的，这件事我登记成了监控需求：\n「监控支付接口」 · 已登记。\n监控需求在「监控」页审核后启用/);
  });
  it("说明背景时每一项都带上", () => {
    const d = splitDelegation("在 R17 项目里帮我做两件事：1) 加导出 2) 加筛选")!;
    expect(d.items[0]!.spec).toContain("背景：在 R17 项目里");
  });
  it("提问、举例、单项和乱序编号不拆", () => {
    expect(splitDelegation("这两件事有什么区别？1) 导出 2) 筛选")).toBeUndefined();
    expect(splitDelegation("例如：1) 导出 2) 筛选")).toBeUndefined();
    // R7: one piece of hands-on work is a task too (r7.test.ts); this only checks lists are not split here.
    expect(splitDelegation("帮我导出订单")!.items).toHaveLength(1);
    expect(splitDelegation("帮我做：2) 导出 3) 筛选")).toBeUndefined();
    expect(splitDelegation("版本 1.2 和 2.3 哪个好")).toBeUndefined();
    expect(splitDelegation("你好")).toBeUndefined();
  });
  it("「交代一件事」开头的单项也交办；说清本机检查的监控也交办", () => {
    expect(splitDelegation("帮我安排一件事：把订单导出成 CSV")!.items).toEqual([expect.objectContaining({ kind: "task", spec: "把订单导出成 CSV" })]);
    expect(splitDelegation("监控本机的 npm test 结果")!.items[0]!.kind).toBe("monitor");
    expect(splitDelegation("监控支付接口 5 分钟失败 3 次")).toBeUndefined();
    // R6 (real base): the interval in front of the verb, as in the list item, also hands over a monitor.
    expect(splitDelegation("每 2 分钟监控本机测试结果：在 calc 里跑 npm test，失败时提醒我。")!.items[0]).toMatchObject({ kind: "monitor", everyMinutes: 2 });
    expect(splitDelegation("每 5 分钟监控支付接口失败次数")).toBeUndefined();
    expect(everyMinutes("每隔 2 小时")).toBe(120);
    expect(everyMinutes("每 0 分钟")).toBeUndefined();
  });
  it("回复逐项列出要做的事，监控说明间隔，不出编号和子会话（G1、G9）", () => {
    const text = delegationAnswer([{ receipt: "T-000001", title: "S1 订单导出" },
      { receipt: "T-000002", title: "监控本机测试", monitor: { everyMinutes: 10, watching: false, runs: 0 } }]);
    expect(text).toBe("好，2 件同时做：\n1. 「S1 订单导出」\n2. 「监控本机测试」 · 跑通后每 10 分钟检查一次，有变化就提醒你\n每件做好告诉你。");
    expect(text).not.toMatch(/T-\d|子会话|子 Bot/);
  });
});

describe("UI P0-1 监控提醒文字", () => {
  it("说命令和结果，不带沙箱说明和多余标点", () => {
    expect(watchDetail([{ name: "npm --prefix calc test 退出码为 0", ok: false, detail: UNISOLATED + "；退出码 1，应为 0" }]))
      .toBe("npm --prefix calc test：退出码 1，应为 0");
    expect(watchDetail([{ name: "a", ok: true }, { name: "b", ok: true }])).toBe("2 项检查通过");
  });
});

describe("UI P1-1 主 Bot 安排格式修正", () => {
  it("一个字符串的命令拆成参数，带 shell 符号的不拆", () => {
    expect(splitCommand("npm test")).toEqual(["npm", "test"]);
    expect(splitCommand("npm test | tee x")).toBe("npm test | tee x");
    const out: string[] = [];
    expect(validateChecks([{ kind: "exit_code", command: "npx vitest run" }], "c", out, false)).toEqual([{ kind: "exit_code", command: ["npx", "vitest", "run"] }]);
    expect(out).toEqual([]);
  });
});

describe("UI P1-5 全角半角", () => {
  it("file_contains 把全角问号当成同一个字", async () => {
    const dir = await mkdtemp(join(tmpdir(), "r5ui-"));
    try {
      await writeFile(join(dir, "need_reply.json"), '{"text":"明天能到吗？"}');
      expect((await verify(dir, [{ kind: "file_contains", path: "need_reply.json", text: "?" }], 0)).verdict).toBe("PASSED");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("返工中不显示红色的验收未通过", () => {
    const base = { revision: 1, acceptance: "FAILED" as const };
    expect(acceptanceView({ ...base, status: "RUNNING" })).toMatchObject({ tone: "gray", label: expect.stringContaining("正在返工") });
    expect(acceptanceView({ ...base, status: "FAILED" })).toMatchObject({ tone: "red", label: "验收未通过" });
  });
});

describe("UI P1-2 确认卡片有效期", () => {
  it("跨天带日期，长时间按小时说", () => {
    const now = new Date(2026, 11, 15, 17, 25).getTime();
    const end = new Date(2026, 11, 16, 17, 23).toISOString();
    expect(timeLeft(end, now).text).toBe("还剩 23 小时 58 分钟（明天 17:23 前有效）");
    expect(timeLeft(new Date(2026, 11, 15, 17, 55).toISOString(), now).text).toBe("还剩 30 分钟（17:55 前有效）");
    expect(timeLeft(new Date(2026, 11, 18, 9, 0).toISOString(), now).text).toContain("12月18日 09:00 前有效");
    expect(timeLeft(new Date(2026, 11, 14, 9, 0).toISOString(), now)).toEqual({ expired: true, text: "已于 昨天 09:00 过期" });
  });
});

describe("UI P1-3 / P1-6 系统健康", () => {
  it("助手服务离线是故障，失败任务算进失败数", () => {
    const h = buildHealthResponse({}, [], { assistant: "offline", failedTasks24h: 2 });
    expect(h.status).toBe("error");
    expect(h.issues.map(i => i.id)).toEqual(expect.arrayContaining(["assistant-offline", "failed-tasks"]));
    expect(issueTitle(h.issues.find(i => i.id === "assistant-offline")! as never)).toBe("本机助手服务离线");
    expect(failedTotal({ ...h.metrics, failedOperations24h: 1 } as never)).toBe("3");
    expect(buildHealthResponse({}, [], { assistant: "online" }).issues.some(i => i.id === "assistant-offline")).toBe(false);
  });
});

let n = 0;
const task = (status: TaskStatus, extra: Partial<TaskView> = {}): TaskView => ({ id: "t" + ++n, receipt: "T-" + n, title: "任务" + n, status,
  acceptance: "NONE", revision: 1, attempt: 1, owner: { kind: "sub", botId: "b", name: "消息筛选" }, sessionId: "s" + n, parentSessionId: "m",
  dependsOn: [], summary: "", request: "", createdAt: "2026-12-15T00:00:00Z", updatedAt: "2026-12-15T00:00:00Z", ...extra });

describe("UI P2-7 状态一致", () => {
  it("常驻监控保留在会话分组，子 Bot 只统计实际执行的任务", () => {
    const rows = buildSubRows({ tasks: [task("PAUSED"), task("DONE", { monitor: { everyMinutes: 10, watching: true, runs: 1, lastOk: true } })],
      sessions: [], legacy: [], mainId: null, mainName: "moni" });
    expect(subBots(rows)).toEqual([{ name: "消息筛选", live: 0, paused: 1, total: 2 }]);
    expect(botLoad({ live: 0, paused: 1 })).toBe("1 项任务已暂停");
    // Roles review P1-7: a paused task has its own 已暂停 group (design TASK_GROUPS), so 进行中 lists only what runs.
    expect(groupRows(rows, "", "all").run.map(r => rowMeta(r).label)).toEqual(["监控中"]);
    expect(groupRows(rows, "", "all").pause.map(r => rowMeta(r).label)).toEqual(["已暂停"]);
  });
  it("待确认、排队、待核对、暂停中和验收中均不显示正在执行", () => {
    const rows = buildSubRows({ tasks: [task("NEEDS_CONFIRM"), task("QUEUED"), task("UNKNOWN"), task("CHECKING"), task("PAUSING")],
      sessions: [], legacy: [], mainId: null, mainName: "moni" });
    expect(botLoad(subBots(rows)[0]!)).toBe("");
    const running = {...rows[0]!, status:"RUNNING" as const};
    expect(botLoad(subBots([running])[0]!)).toBe("1 项任务运行中");
    expect(botLoad(subBots([{...running, asks:true}])[0]!)).toBe("");
    expect(botLoad(subBots([{...running, triage:true, taskId:null}])[0]!)).toBe("");
  });
  it("R3 N3: a watching check whose last run failed is labelled 异常, like its reminder", () => {
    const rows = buildSubRows({ tasks: [task("DONE", { monitor: { everyMinutes: 5, watching: true, runs: 2, lastOk: false } })],
      sessions: [], legacy: [], mainId: null, mainName: "moni" });
    expect(groupRows(rows, "", "all").run.map(r => rowMeta(r))).toEqual([expect.objectContaining({ label: "监控 · 异常", tone: "red" })]);
  });
  it("监控的按钮是暂停监控 / 继续监控", () => {
    expect(taskControls({ status: "DONE", monitor: { everyMinutes: 5, watching: true, runs: 1 } }, null).primary).toMatchObject({ kind: "pause", enabled: true, label: "暂停监控" });
    expect(taskControls({ status: "PAUSED", monitor: { everyMinutes: 5, watching: false, paused: true, runs: 1 } }, null).primary).toMatchObject({ kind: "resume", label: "继续监控" });
    // R6 P2-10: paused before its first pass, it is re-done, not "继续监控".
    expect(taskControls({ status: "PAUSED", monitor: { everyMinutes: 5, watching: false, runs: 0 } }, null).primary).toMatchObject({ kind: "resume", label: "继续这件" });
  });
});

describe("UI P2-2 / P2-3 / P2-4 不露英文和内部编号", () => {
  it("模型服务、习惯决定和操作记录都说中文", () => {
    expect(engineName("Other (OpenAI-compatible)")).toBe("OpenAI 兼容");
    expect(actionLabel("rework.extend")).toBe("返工次数用完后，要不要再返工一次");
    expect(impactLabel("task-folder")).toBe("只动任务自己的文件夹");
    expect(scopeLabel("test-monitor")).toBe("适用「test-monitor」这类任务");
    expect(itemLabel("7e3d17fe-1111-4222-8333-444455556666:r1")).toBe("一项任务的第 1 版");
    for (const code of ["memory.preference.deleted", "managed_bot.reclaimed", "assistant.rename", "task.watch.changed", "combination.rollback", "zzz.unknown"])
      expect(auditLabel(code)).not.toMatch(/[a-z]{3,}/);
    expect(auditLabel("chat.demand")).toBe("对话登记需求");
  });
});

describe("R6 P1-2 / P2-4: only an explicit hand-over of several things is split", () => {
  it("never splits a question or an answer-type request about a list (the review's real runs)", () => {
    for (const m of ["请总结下面两点：1. 优点 2. 缺点", "请解释一下这两个报错：1) TypeError 2) ReferenceError", "帮我翻译：1. hello 2. world",
      "请对比：①React ②Vue", "请帮我列出：1. 风险 2. 对策", "麻烦介绍一下：1) A 2) B"]) expect(splitDelegation(m), m).toBeUndefined();
  });
  it("still splits an explicit hand-over", () => {
    expect(splitDelegation("帮我同时做两件事：1) 导出订单 2) 整理周报")!.items).toHaveLength(2);
    expect(splitDelegation("下面几个任务交给你：1) 导出订单 2) 整理周报")!.items).toHaveLength(2);
  });
  it("reads two-digit numbers and refuses more than MAX_ITEMS instead of merging", () => {
    const ten = "帮我做十件事：" + Array.from({ length: 10 }, (_, i) => `${i + 1}) 事${i + 1}`).join(" ");
    const d = splitDelegation(ten)!;
    expect(d.items).toHaveLength(10);
    expect(d.items[8]!.title).toBe("事9");
    const many = "帮我做十三件事：" + Array.from({ length: 13 }, (_, i) => `${i + 1}) 事${i + 1}`).join(" ");
    expect(splitDelegation(many)).toEqual({ items: [], tooMany: 13 });
  });
});

describe("R6 P2-11: Bot settings never guess the main Bot", () => {
  it("uses the recorded one, or the only one, and nothing when several are bound and none is recorded", () => {
    const a = { id: "a" }, b = { id: "b" };
    expect(mainProfile([a, b], "b")).toBe(b);
    expect(mainProfile([a], undefined)).toBe(a);
    expect(mainProfile([a, b], undefined)).toBeUndefined();
    expect(mainProfile([a, b], "gone")).toBeUndefined();
  });
});
