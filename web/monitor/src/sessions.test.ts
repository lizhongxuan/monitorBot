import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COUNT_KEYS } from "../../../server/monitor/tasks.ts";
import { assistantApi, validateAssistantName } from "./assistant";
import { beginMessage, finishMessage, readDraft, saveDraft } from "./draft-storage";
import { appendLine, ARRANGING, batchLabel, briefHead, briefView, handoffView, buildSubRows, conversationRows, countTasks, doneHead, failedTaskIds, failedTasksAt, failedTasksHash, fromLegacy, goalBatches, groupRows, hashTask, hashWork, matchRow, mergeTasks, NOT_ARRANGED, recentRows, rowBot, rowLine, rowMeta, sayInMainPrefix, statusMeta, subBots, taskHash, taskRows, taskStepText, type SubRow } from "./sessions";
import type { ChatSummary } from "./chat-contract";
import { TASK_STATUSES, type SessionView, type TaskStatus, type TaskView } from "./task-contract";

const at = (m: number) => new Date(Date.UTC(2026, 11, 15, 2, m)).toISOString();
let n = 0;
function task(status: TaskStatus, extra: Partial<TaskView> = {}): TaskView {
  n++;
  return { id: "t" + n, receipt: "T-" + n, title: "任务 " + n, status, acceptance: "NONE", revision: 1, attempt: 1,
    owner: { kind: "sub", botId: "b1", name: "代码助手" }, sessionId: "s" + n, parentSessionId: "main", dependsOn: [],
    summary: "", request: "", createdAt: at(0), updatedAt: at(n), ...extra };
}
const chat = (id: string, status: ChatSummary["status"] = "READY", updated = at(1)): ChatSummary => ({ id, title: "旧 " + id, status, updatedAt: updated });

describe("F3 round 2: 等你决定 跨窗口计数轮询", () => {
  it("主 Bot 的查询和旧任务不占用会话列表，手动会话和已分派的子 Bot 记录仍可打开", () => {
    const owner = { kind: "main", botId: null, name: "moni" } as const;
    const worker = task("RUNNING");
    const tasks = [worker, task("DONE", { owner, sessionId: null }), task("QUEUED", { owner, sessionId: "old" })];
    const manual: SessionView = { id: "manual", title: "新会话", kind: "sub", owner, direct: true, taskId: null,
      receipt: null, parentId: "main", status: "DONE", updatedAt: worker.updatedAt, createdAt: worker.createdAt };
    const rows = buildSubRows({ tasks, sessions: [manual], legacy: [], mainId: "main", mainName: "moni" });
    expect(conversationRows(rows).map(r => r.id).sort()).toEqual(["manual", worker.sessionId].sort());
    expect(taskRows(rows).map(r => r.taskId).sort()).toEqual(tasks.map(t => t.id).sort());
  });

  it("计数轮询间隔不超过 5 秒（配 5 秒的任务列表轮询，满足 P12 的 5 秒内）", async () => {
    const { PENDING_POLL_MS } = await import("./pending-contract");
    expect(PENDING_POLL_MS).toBeLessThanOrEqual(5_000);
  });
});

describe("计数分类", () => {
  it("分派前按当前工作项显示和计数，待回复及已结束的任务优先", () => {
    const latest = { actor: "moni", title: "制定步骤", line: "", at: at(5), status: "running" as const };
    const work = { total: 3, latest };
    const planning = task("QUEUED", { sessionId: null, work, updatedAt: at(3), summary: "已受理，排队中" });
    const entries = buildSubRows({ tasks: [planning, task("QUEUED"), task("RUNNING", { work }),
      task("PAUSED", { work }), task("NEEDS_CONFIRM", { work }), task("DONE", { work })],
      sessions: [], legacy: [], mainId: "main", mainName: "moni" });
    const active = (rows: SubRow[]) => rows.filter(r => rowMeta(r).running);
    expect(active(taskRows(entries))).toHaveLength(2);
    expect(taskRows(entries, [], "运行中")).toEqual(active(taskRows(entries)));
    expect(taskRows(entries, [], "排队")).toHaveLength(1);
    expect(taskRows(entries, [], "制定步骤").find(r => r.taskId === planning.id)?.updatedAt).toBe(latest.at);
    const pending = [{ part: "tasks", kind: "task", id: planning.id, taskId: planning.id, title: planning.title, updatedAt: at(8) }] as const;
    expect(active(taskRows(entries, pending))).toHaveLength(1);
    expect(rowMeta(taskRows(entries, pending).find(r => r.taskId === planning.id)!).label).toBe("待回复");
    for (const status of ["waiting", "failed", "done", "ask"] as const) {
      const meta = rowMeta({ status: "QUEUED", work: { total: 3, latest: { ...latest, status } } });
      expect(meta.label).toBe(status === "ask" ? "待回复" : "排队");
      expect(meta.running).toBeFalsy();
    }
    expect(planning.status).toBe("QUEUED");
  });
  it("运行、排队、待核对、待确认、暂停分开计数，暂停中按运行算", () => {
    const tasks = [task("RUNNING"), task("PAUSING"), task("QUEUED"), task("QUEUED"), task("UNKNOWN"),
      task("NEEDS_CONFIRM"), task("PAUSED"), task("CHECKING"), task("DONE"), task("FAILED")];
    expect(countTasks(tasks)).toEqual({ total: 10, running: 2, queued: 2, needsConfirm: 1, checking: 1, unknown: 1, paused: 1, done: 1, failed: 1, cancelled: 0 });
    expect(countTasks([])).toMatchObject({ total: 0, running: 0, unknown: 0 });
  });
  it("每种状态与服务端 GET /tasks 的计数归类一致", () => {
    for (const status of TASK_STATUSES) {
      const counts = countTasks([task(status)]);
      expect(counts.total).toBe(1);
      expect(counts[COUNT_KEYS[status]]).toBe(1);
    }
  });
});

describe("子会话分组、排序与筛选", () => {
  it("一任务一会话，主会话不进列表，旧对话只读去重", () => {
    const t1 = task("RUNNING", { sessionId: "chat-a" });
    const t2 = task("QUEUED", { sessionId: null });
    const rows = buildSubRows({
      tasks: [t1, t2], mainId: "main", mainName: "moni",
      sessions: [{ id: "chat-a", kind: "sub", title: "旧标题", owner: t1.owner, taskId: t1.id, receipt: t1.receipt, parentId: "main", status: "QUEUED", createdAt: at(0), updatedAt: at(0), direct: false },
        { id: "chat-m", kind: "sub", title: "另开的", owner: { kind: "main", botId: null, name: "moni" }, taskId: "t-m", receipt: "T-m", parentId: "main", status: "RUNNING", createdAt: at(0), updatedAt: at(9), direct: false }],
      legacy: [chat("main"), chat("chat-a"), chat("old", "WORKING")],
    });
    expect(rows.map(r => r.id).sort()).toEqual(["chat-a", "chat-m", "old", "task:" + t2.id].sort());
    const a = rows.find(r => r.id === "chat-a")!;
    expect(a).toMatchObject({ status: "RUNNING", title: t1.title, readOnly: false, exec: "代码助手" });
    expect(rows.find(r => r.id === "chat-m")).toMatchObject({ readOnly: true, exec: "moni", ownerKind: "main" });
    expect(rows.find(r => r.id === "old")).toMatchObject({ readOnly: true, ownerKind: "legacy", status: "RUNNING" });
    expect(rows.find(r => r.id === "task:" + t2.id)?.chatId).toBeNull();
  });
  it("the first handoff stays with the original assignment after a revision", () => {
    const first = "要做什么：写随机数据\n产物和位置：random.csv\n怎么算做完：共 10 行";
    const view = handoffView(task("DONE", { revision: 2, originalBrief: first, brief: "要做什么：加一列", request: "加一列" }));
    expect(view).toEqual({ goal: "写随机数据", output: "random.csv", details: ["怎么算做完：共 10 行"], content: first });
    expect(handoffView(task("DONE", { brief: first.replace("random.csv", "工作区内的 random.csv，UTF-8") }), ["random.csv"]))
      .toMatchObject({ output: "random.csv", details: ["产物和位置：工作区内的 random.csv，UTF-8", "怎么算做完：共 10 行"] });
    expect(handoffView(task("DONE", { revision: 2, originalRequest: "第一版", brief: "第二版" })).goal).toBe("第一版");
  });
  it("R9：子 Bot 绑定前不写「moni 交代给 moni」，执行者是白话「正在安排」；说明一行在外、全文可展开", () => {
    const rows = (t: TaskView) => buildSubRows({ tasks: [t], sessions: [], legacy: [], mainId: null, mainName: "moni" })[0]!;
    const queued = rows(task("QUEUED", { owner: { kind: "main", botId: null, name: "moni" } }));
    expect(queued.exec).toBe("正在安排");
    expect(briefHead(queued, "moni")).toBe("moni 正在安排");
    expect(briefHead(rows(task("FAILED", { owner: { kind: "main", botId: null, name: "moni" } })), "moni")).toBe("moni 没能安排");
    const bound = rows(task("RUNNING", { brief: "要做什么：写记事本\n怎么算做完：notes.html 存在", request: "用户在主会话里最后说：「可以」\n…" }));
    expect(briefHead(bound, "moni")).toBe("moni 交代给 代码助手");
    expect(briefView(bound)).toEqual({ line: "写记事本", full: "要做什么：写记事本\n怎么算做完：notes.html 存在", label: "看完整任务说明" });
    expect(briefView(rows(task("QUEUED", { title: "导出", request: "导出订单" })))).toEqual({ line: "导出订单", label: "看交代时的原文" });
    // The words the owner sees are 待回复, never 待你确认 / 待确认.
    expect(statusMeta.NEEDS_CONFIRM.label).toBe("待回复");
  });
  it("R6z：验收中等着扩权卡的任务在列表里算待回复", () => {
    const waiting = task("CHECKING", { confirmation: { id: "c1" } as NonNullable<TaskView["confirmation"]> });
    const [row] = buildSubRows({ tasks: [waiting], sessions: [], legacy: [], mainId: null, mainName: "moni" });
    expect(rowMeta(row!)).toMatchObject({ label: "待回复", group: "ask" });
    expect(rowMeta(buildSubRows({ tasks: [task("CHECKING")], sessions: [], legacy: [], mainId: null, mainName: "moni" })[0]!).label).toBe("验收中");
  });
  it("R3 P2-3：验收后被改过、还没选用哪份的任务，列表写「验收后被改过」，放在待回复里", () => {
    const changed = task("DONE", { changedAfterPass: true });
    const [row] = buildSubRows({ tasks: [changed], sessions: [], legacy: [], mainId: null, mainName: "moni" });
    expect(rowMeta(row!)).toMatchObject({ label: "验收后被改过", tone: "amber", group: "ask" });
    expect(groupRows([row!], "", "all").ask).toHaveLength(1);
    expect(matchRow(row!, "改过")).toBe(true);
    // Picked (or never changed): 已完成 as before.
    expect(rowMeta(buildSubRows({ tasks: [task("DONE")], sessions: [], legacy: [], mainId: null, mainName: "moni" })[0]!).label).toBe("已完成");
  });
  it("R3b P3-4：它的卡在「等你决定」里时，任务栏仍写「验收后被改过」，第二行不写「独立验收通过」（设计稿 07d49a1）", () => {
    const passed = { actor: "moni", title: "独立验收通过（3 项检查）", line: "独立验收通过（3 项检查）", at: "2026-12-18T10:00:00Z", status: "done" };
    const changed = task("DONE", { changedAfterPass: true, work: { total: 4, latest: passed } } as never);
    const [row] = buildSubRows({ tasks: [changed], sessions: [], legacy: [], mainId: null, mainName: "moni" });
    const waiting = { part: "tasks", taskId: row!.taskId, updatedAt: "2026-12-18T10:01:00Z" } as never;
    const [listed] = taskRows([row!], [waiting]);
    expect(listed!.asks).toBe(true);
    expect(rowMeta(listed!)).toMatchObject({ label: "验收后被改过", tone: "amber", group: "ask" });
    expect(rowLine(listed!)).toBe("moni · 验收后被改过，问你用哪份");
    // Another task waiting on a card is still 等你决定, with its own newest line.
    const [other] = taskRows(buildSubRows({ tasks: [task("RUNNING", { work: { total: 1, latest: { ...passed, title: "正在执行", status: "running" } } } as never)],
      sessions: [], legacy: [], mainId: null, mainName: "moni" }), [{ ...(waiting as object), taskId: "t-other" } as never]);
    expect(rowLine(other!)).toBe("moni · 正在执行");
  });
  it("主 Bot 改名后执行者同步", () => {
    const own = task("RUNNING", { owner: { kind: "main", botId: null, name: "moni" } });
    expect(buildSubRows({ tasks: [own], sessions: [], legacy: [], mainId: null, mainName: "小助" })[0]!.exec).toBe("小助");
  });
  it("先按状态再按最近更新排序，分组和筛选正确", () => {
    const rows = buildSubRows({ tasks: [task("DONE"), task("QUEUED"), task("RUNNING"), task("NEEDS_CONFIRM"), task("RUNNING"), task("FAILED")],
      sessions: [], legacy: [], mainId: null, mainName: "moni" });
    expect(rows.map(r => r.status)).toEqual(["NEEDS_CONFIRM", "RUNNING", "RUNNING", "QUEUED", "FAILED", "DONE"]);
    const running = rows.filter(r => r.status === "RUNNING");
    expect(Date.parse(running[0]!.updatedAt)).toBeGreaterThan(Date.parse(running[1]!.updatedAt));
    const all = groupRows(rows, "", "all");
    expect([all.ask.length, all.run.length, all.done.length, all.shown]).toEqual([1, 3, 2, 6]);
    expect(groupRows(rows, "", "done").run).toHaveLength(0);
    expect(groupRows(rows, "排队", "all").shown).toBe(1);
    expect(groupRows(rows, "代码助手", "run").shown).toBe(3);
    expect(groupRows(rows, "不存在", "all").shown).toBe(0);
  });
  it("只列任务，待决定事项只更新所属任务，搜索保留更新时间顺序", () => {
    const live = task("RUNNING", { updatedAt: at(3) });
    const rows = buildSubRows({ tasks: [live, task("DONE", { updatedAt: at(9) }), task("PAUSED", { updatedAt: at(1) })],
      sessions: [], legacy: [], mainId: null, mainName: "moni" });
    const items = [
      { part: "tasks", kind: "task", id: live.id, taskId: live.id, title: live.title, updatedAt: at(6) },
      { part: "anomalies", kind: "event", id: "evt", taskId: null, title: "测试报告过期", updatedAt: at(7) },
      { part: "main", kind: "revoke", id: "rv", taskId: null, title: "撤回哪一次", updatedAt: "" },
      { part: "monitors", kind: "gap", id: "gap", taskId: null, title: "缺少来源", updatedAt: at(8) },
    ] as const;
    expect(taskRows(rows, items, "").map(e => e.updatedAt)).toEqual([at(9), at(6), at(1)]);
    expect(taskRows(rows, items, "待回复").map(e => e.updatedAt)).toEqual([at(6)]);
    expect(taskRows(rows, items, "代码助手")).toHaveLength(3);
  });
  it("20+ 子会话与子 Bot 汇总", () => {
    const many = Array.from({ length: 24 }, (_, i) => task(i % 3 ? "RUNNING" : "DONE", { owner: { kind: "sub", botId: "b" + (i % 2), name: i % 2 ? "测试看护" : "代码助手" } }));
    const rows = buildSubRows({ tasks: many, sessions: [], legacy: [], mainId: null, mainName: "moni" });
    expect(rows).toHaveLength(24);
    const bots = subBots(rows);
    expect(bots.map(b => b.total)).toEqual([12, 12]);
    expect(bots.reduce((s, b) => s + b.live, 0)).toBe(16);
  });
  it("增量合并保留较新的记录", () => {
    const old = task("RUNNING", { id: "x", updatedAt: at(5) });
    expect(mergeTasks([old], [{ ...old, status: "DONE", updatedAt: at(6) }])[0]!.status).toBe("DONE");
    expect(mergeTasks([old], [{ ...old, status: "QUEUED", updatedAt: at(4) }])[0]!.status).toBe("RUNNING");
  });
  it("旧对话状态映射，桩会话能建立行", () => {
    expect(fromLegacy("WAITING_APPROVAL")).toBe("NEEDS_CONFIRM");
    expect(fromLegacy("SUBMIT_UNKNOWN")).toBe("UNKNOWN");
    expect(fromLegacy(null)).toBe("DONE");
    const session = (id: string, kind: "main" | "sub", taskId: string | null): SessionView => ({ id, kind, title: id,
      owner: { kind: "main", botId: null, name: "moni" }, taskId, receipt: null, parentId: kind === "sub" ? "m" : null,
      status: "RUNNING", createdAt: at(0), updatedAt: at(1), direct: false });
    const queued = task("QUEUED", { sessionId: null }), running = task("RUNNING", { sessionId: "s-run" });
    const rows = buildSubRows({ tasks: [queued, running], sessions: [session("m", "main", null), session("s-run", "sub", running.id)],
      legacy: [chat("m"), chat("s-run")], mainId: "m", mainName: "moni" });
    // The main session never becomes a row; a session, its task and its /chats entry are one row.
    expect(rows.map(r => r.id).sort()).toEqual(["s-run", "task:" + queued.id]);
  });
  it("2026-12-17：左栏「+」开的会话能直接说话，归 moni；每行只写会话名、时间、所属 Bot", () => {
    const view = (id: string, direct: boolean): SessionView => ({ id, kind: "sub", title: id, owner: { kind: "main", botId: null, name: "moni" },
      taskId: null, receipt: null, parentId: null, status: "DONE", createdAt: at(0), updatedAt: at(1), direct });
    const queued = task("FAILED", { owner: { kind: "main", botId: null, name: "moni" } }), bound = task("RUNNING");
    const rows = buildSubRows({ tasks: [queued, bound], sessions: [view("own", true), view("old", false)], legacy: [], mainId: "m", mainName: "moni" });
    const own = rows.find(r => r.id === "own")!, old = rows.find(r => r.id === "old")!;
    expect(own).toMatchObject({ readOnly: false, direct: true, ownerKind: "main", exec: "moni" });
    expect(old).toMatchObject({ readOnly: true, ownerKind: "legacy" });
    expect(old.direct).toBeUndefined();
    // 「没安排上子 Bot」 is a state, not a Bot: the row says the task is still moni's.
    expect(rowBot(rows.find(r => r.taskId === queued.id)!, "moni")).toBe("moni");
    expect(rowBot(rows.find(r => r.taskId === bound.id)!, "moni")).toBe("代码助手");
    expect(rowBot(own, "小助")).toBe("小助");
    expect(rowBot(old, "moni")).toBe("moni");
  });
  it("在主会话里说：追加到已有草稿", () => {
    expect(appendLine("", sayInMainPrefix("订单导出"))).toBe("关于子会话「订单导出」：");
    expect(appendLine("先说一句  ", "关于")).toBe("先说一句\n关于");
  });
});

describe("持久化与改名", () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k),
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("草稿和 requestId 存在 localStorage，重开后重试仍用原编号", () => {
    const key = "scope:input:main";
    saveDraft(key, "整理周报");
    const first = beginMessage(key, "整理周报", false);
    expect(store.get(key)).toBe("整理周报");
    expect(store.get(key + ":pending")).toBe("chat:" + first);
    // A relaunch only keeps localStorage: the same text retries with the same ID.
    expect(beginMessage(key, "整理周报", false)).toBe(first);
    expect(finishMessage(key, first, "整理周报")).toBe(true);
    expect(readDraft(key)).toBe("");
  });
  it("发送和下一句独立保存，迟到的回执只删除原请求", async () => {
    const { saveOutgoing, readOutgoing, clearOutgoing } = await import("./draft-storage");
    const key = "scope:input:main";
    const body = { message: "原消息", requestId: crypto.randomUUID(), chatId: crypto.randomUUID() };
    saveOutgoing(key, body);
    saveDraft(key, "下一句");
    expect(readOutgoing(key)).toEqual(body);
    clearOutgoing(key, "other");
    expect(readOutgoing(key)).toEqual(body);
    clearOutgoing(key, body.requestId);
    expect(readOutgoing(key)).toBeUndefined();
    expect(readDraft(key)).toBe("下一句");
  });
  it("同一主会话可有多个未回执的请求，乱序清理不丢草稿或其他消息", async () => {
    const { saveOutgoing, readOutbox, clearOutgoing } = await import("./draft-storage");
    const key = "scope:input:main";
    const first = { message: "第一句", requestId: crypto.randomUUID() };
    const second = { message: "第二句", requestId: crypto.randomUUID() };
    saveDraft(key + ":outgoing", JSON.stringify(first));
    saveOutgoing(key, second);
    saveDraft(key, "下一句");
    expect(readOutbox(key)).toEqual([first, second]);
    clearOutgoing(key, second.requestId);
    expect(readOutbox(key)).toEqual([first]);
    clearOutgoing(key, first.requestId);
    expect(readOutbox(key)).toEqual([]);
    expect(readDraft(key)).toEqual("下一句");
  });
  it("旧版 sessionStorage 草稿升级后仍能读到", () => {
    vi.stubGlobal("sessionStorage", { getItem: (k: string) => k === "old" ? "旧草稿" : null, removeItem: () => undefined });
    expect(readDraft("old")).toBe("旧草稿");
    saveDraft("old", "旧草稿");
    expect(store.get("old")).toBe("旧草稿");
  });
  it("名字校验", () => {
    expect(validateAssistantName("  小助 ")).toBe("小助");
    expect(validateAssistantName("")).toEqual({ error: "请填写名字。" });
    expect(validateAssistantName("a".repeat(33))).toHaveProperty("error");
    expect(validateAssistantName("代码助手", ["代码助手"])).toHaveProperty("error");
    expect(validateAssistantName("a\u0007")).toHaveProperty("error");
  });
  it("改名只以服务端为准，本机只缓存服务端返回的名字", async () => {
    localStorage.removeItem("monitorBot:assistantName");
    const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ name: "moni" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    expect((await assistantApi.get()).name).toBe("moni");
    fetch.mockImplementation(async () => new Response(JSON.stringify({ name: "小助" }), { status: 200 }));
    expect((await assistantApi.save("小助")).name).toBe("小助");
    expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toEqual({ name: "小助" });
    expect(assistantApi.cached()).toBe("小助");
    // A route that is missing or failing never pretends the rename was saved.
    fetch.mockImplementation(async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }));
    await expect(assistantApi.save("阿福")).rejects.toThrow();
    await expect(assistantApi.get()).rejects.toThrow();
    expect(assistantApi.cached()).toBe("小助");
  });
});

describe("PA-21 这次交办", () => {
  const g = (id: string, total: number) => ({ goal: { id, title: "交办 " + id, total } });
  it("只有 2 件及以上才算一组；N/M 用服务端的总数，没结束的组在前", () => {
    const tasks = [task("DONE", g("a", 3)), task("FAILED", g("a", 3)), task("RUNNING", g("b", 2)), task("DONE", g("b", 2)),
      task("DONE", g("solo", 1)), task("RUNNING"), task("DONE", g("c", 2)), task("DONE", g("c", 2))];
    const rows = buildSubRows({ tasks, sessions: [], legacy: [], mainId: "main", mainName: "moni" });
    expect(rows.find(r => r.goal?.id === "solo")).toBeUndefined();
    const batches = goalBatches(rows);
    expect(batches.map(b => b.id)).toEqual(["b", "a", "c"]);
    expect(batches.find(b => b.id === "a")).toMatchObject({ total: 3, done: 1, failed: 1, live: 0 });
    expect(batchLabel(batches.find(b => b.id === "a")!)).toBe("这次交办 · 1/3 完成 · 1 件没完成");
    expect(batchLabel(batches.find(b => b.id === "c")!)).toBe("这次交办 · 2/2 完成");
    // The list filter shows one hand-over only.
    expect(groupRows(rows, "", "all", "b").shown).toBe(2);
    expect(groupRows(rows, "", "all").shown).toBe(rows.length);
  });
  it("最终复查 P1-1：验收通过但子 Bot 说没做成的，单独计数，不算完成", () => {
    const blocked = { source: "block", status: "blocked", why: "源文件不存在" } as unknown as NonNullable<TaskView["report"]>;
    const tasks = [task("DONE", g("f", 3)), task("DONE", g("f", 3)), task("DONE", { ...g("f", 3), report: blocked })];
    const [b] = goalBatches(buildSubRows({ tasks, sessions: [], legacy: [], mainId: "main", mainName: "moni" }));
    expect(b).toMatchObject({ done: 2, said: 1, failed: 0 });
    expect(batchLabel(b!)).toBe("这次交办 · 2/3 完成 · 1 件子 Bot 说没做成");
  });
  it("复验 P2-4：左侧「已完成」和右栏一样数，说没做成的单独标", () => {
    const blocked = { source: "block", status: "blocked", why: "源文件不存在" } as unknown as NonNullable<TaskView["report"]>;
    const tasks = [task("DONE", g("f", 3)), task("DONE", g("f", 3)), task("DONE", { ...g("f", 3), report: blocked }), task("FAILED")];
    const rows = buildSubRows({ tasks, sessions: [], legacy: [], mainId: "main", mainName: "moni" });
    const said = rows.find(r => r.report)!;
    expect(rowMeta(said)).toMatchObject({ label: "子 Bot 说没做成", tone: "red", group: "done" });
    const done = groupRows(rows, "", "all").done;
    expect(done).toHaveLength(4);
    expect(doneHead(done)).toEqual({ done: 2, note: " · 1 件子 Bot 说没做成 · 1 件没完成" });
    expect(doneHead(done.filter(r => r.status === "DONE" && !r.report))).toEqual({ done: 2, note: "" });
  });
  it("单个任务的命令回包不带 goal 时保留列表里的 goal", () => {
    const listed = task("RUNNING", { ...g("a", 2), updatedAt: at(1) });
    const answered = { ...listed, status: "PAUSED" as const, updatedAt: at(2) };
    delete (answered as Partial<TaskView>).goal;
    expect(mergeTasks([listed], [answered])[0]).toMatchObject({ status: "PAUSED", goal: { id: "a" } });
  });
});

describe("D2 定法 8：细查只有一个常驻子会话", () => {
  it("every triage task is one section of 核查助手 · 细查记录; other tasks keep their own rows", () => {
    const sessions: SessionView[] = ["tri-1", "tri-2"].map((id, i) => ({ id, kind: "sub", title: "细查：x" + i, taskId: "tr" + i, receipt: null,
      owner: { kind: "sub", name: "核查助手" }, status: "DONE", updatedAt: at(1) } as unknown as SessionView));
    const rows = buildSubRows({ mainId: "main", mainName: "moni", legacy: [], sessions, tasks: [
      task("DONE", { id: "tr0", sessionId: "tri-1", triage: true, owner: { kind: "sub", botId: "b5", name: "核查助手" } }),
      task("RUNNING", { id: "tr1", sessionId: "tri-2", triage: true, owner: { kind: "sub", botId: "b5", name: "核查助手" } }),
      task("RUNNING", { sessionId: "code-1" }),
    ] });
    const triage = rows.filter(r => r.triage);
    expect(triage).toEqual([expect.objectContaining({ id: "triage", title: "核查助手 · 细查记录", exec: "核查助手", status: "RUNNING", sections: 2,
      summary: "共 2 段细查", chatId: null, taskId: null })]);
    expect(rows.map(r => r.id).sort()).toEqual(["code-1", "triage"]);
    // Standing: between triages it stays under 进行中, never in the folded 已完成.
    expect(rowMeta({ ...triage[0]!, status: "DONE" })).toMatchObject({ label: "常驻 · 没在查", group: "run" });
    expect(rowMeta({ ...triage[0]!, status: "RUNNING" })).toMatchObject({ label: "运行中", group: "run" });
  });
});

describe("design round 11: the task list, the left list and the task page address", () => {
  const row = (id: string, extra: Partial<SubRow> = {}): SubRow => ({ id, chatId: id, taskId: null, receipt: null, title: id, exec: "代码助手",
    ownerKind: "sub", status: "RUNNING", summary: "", updatedAt: at(1), readOnly: true, ...extra });
  it("only tasks appear in task lists; the left list keeps the triage log and old chats", () => {
    const rows = [row("old", { ownerKind: "legacy", updatedAt: at(9) }), row("t1", { taskId: "x1", updatedAt: at(2) }), row("triage", { triage: true, updatedAt: at(5) })];
    expect(taskRows(rows).map(r => r.id)).toEqual(["t1"]);
    expect(recentRows(rows).map(r => r.id)).toEqual(["old", "triage", "t1"]);
  });
  it("says where a task is now, as the design's taskStep", () => {
    expect(taskStepText(row("a", { status: "DONE", summary: "已完成" }))).toBe("已做完");
    expect(taskStepText(row("a", { status: "PAUSED", summary: "已暂停" }))).toBe("暂停中，进度已保存");
    expect(taskStepText(row("a", { summary: "已加列，正在跑导出测试 2/3" }))).toBe("已加列，正在跑导出测试 2/3");
    expect(taskStepText(row("a", { steps: [{ at: 0, label: "运行命令", target: "npm test", result: "成功" } as never] }))).toBe("运行命令 · npm test");
    expect(taskStepText(row("a"))).toBe("还没开始");
  });
  it("#tasks/t/<id> opens one task; other addresses do not", () => {
    const id = "00000000-0000-4000-8000-000000000003";
    expect(taskHash(id)).toBe("#tasks/t/" + id);
    expect(hashTask(taskHash(id))).toBe(id);
    expect(hashTask("#tasks/ask")).toBeUndefined();
    expect(hashTask("#tasks/t/../x")).toBeUndefined();
  });
  it("#tasks/t/<id>/w/<item> opens one work item of that task", () => {
    const id = "00000000-0000-4000-8000-000000000003";
    const hash = taskHash(id, "step:1:2:5");
    expect(hash).toBe(`#tasks/t/${id}/w/step%3A1%3A2%3A5`);
    expect(hashTask(hash)).toBe(id);
    expect(hashWork(hash)).toBe("step:1:2:5");
    expect(hashWork(taskHash(id))).toBeUndefined();
    expect(hashWork(`#tasks/t/${id}/w/%E0%A4%A`)).toBeUndefined();
    expect(hashTask(`#tasks/t/${id}/w/a/b`)).toBeUndefined();
  });
  it("the list row's middle line: who and the item running now; an ended task says its last result", () => {
    const latest = { actor: "代码助手", title: "写入文件", line: "src/export/orders.ts", at: "2026-12-17T10:52:00Z", status: "running" as const };
    expect(rowLine(row("a", { status:"DONE", publicLookup:true, exec:"资料助手", work:{total:5,
      latest:{...latest, actor:"moni", status:"done", line:"查询结果已返回主对话"}} }))).toBe("资料助手 · 查询结果已返回主对话");
    expect(rowLine(row("a", { status: "NEEDS_CONFIRM", stopped: true, work: { total: 9,
      latest: { ...latest, actor: "moni", status: "failed", title: "已停止自动返工", line: "缺少读取权限" } } }))).toBe("moni · 缺少读取权限");
    expect(rowLine(row("a", { status: "RUNNING", work: { total: 9, latest } }))).toBe("代码助手 · 写入文件");
    expect(rowLine(row("a", { status: "FAILED", work: { total: 8, latest: { ...latest, actor: "moni", title: "没做成，告诉你了", line: "6 次都没排出能执行的安排", status: "failed" } } })))
      .toBe("moni · 6 次都没排出能执行的安排");
    expect(rowLine(row("a", { status: "RUNNING", exec: ARRANGING }))).toBe("正在安排 · 还没开始");
  });
  // AGENTS.md「内部编号和技术术语留在详情」：任务列表这一层不出现「子 Bot」「主 Bot」这类技术词（详情里的 Bot 名另算，U2）。
  it("the task list never shows the internal words 子 Bot / 主 Bot (plain words and the sub-Bot's name only)", () => {
    const leak = /子\s*Bot|主\s*Bot/;
    expect(ARRANGING).not.toMatch(leak);
    expect(NOT_ARRANGED).not.toMatch(leak);
    const one = (t: TaskView) => buildSubRows({ tasks: [t], sessions: [], legacy: [], mainId: null, mainName: "moni" })[0]!;
    const main = { kind: "main", botId: null, name: "moni" } as const;
    const queued = one(task("QUEUED", { owner: main }));
    expect(queued.exec).not.toMatch(leak);
    expect(briefHead(queued, "moni")).not.toMatch(leak);
    expect(rowLine(queued)).not.toMatch(leak);
    expect(briefHead(one(task("FAILED", { owner: main })), "moni")).not.toMatch(leak);
    // The failed-plan row's line is plain words, never "主 Bot 6 次…".
    expect(rowLine(row("a", { status: "FAILED", work: { total: 1, latest: { actor: "moni", title: "没做成，告诉你了", line: "6 次都没排出能执行的安排，这件事还没开始做。", status: "failed", at: at(9) } } }))).not.toMatch(leak);
  });
});


it("从服务状态只打开该次检查前 24 小时失败的任务", () => {
  const snapshot = failedTasksAt(failedTasksHash(at(0)))!;
  expect(snapshot).toBe(Date.parse(at(0)));
  expect(failedTasksAt("#tasks/failed/invalid")).toBeNull();
  const rows = [task("FAILED", {updatedAt:at(-1440)}), task("FAILED", {updatedAt:at(-1441)}),
    task("DONE", {updatedAt:at(-5)}), task("FAILED", {updatedAt:at(1)}), task("FAILED", {updatedAt:at(0)})];
  expect([...failedTaskIds(rows, snapshot)]).toEqual([rows[0]!.id, rows[4]!.id]);
});
