import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MonitorApiError } from "./api";
import { shiftCounts, countTasks } from "./sessions";
import {
  CONFLICT_TEXT, RETRY_TEXT, UNCONFIRMED_STOP, acceptanceView, confirmBody, confirmCards, createCommandRunner, stoppedReason,
  taskControls, timeLeft, type SeenCard,
} from "./task-control";
import { plainFallback, plainProblems } from "./ledger-contract";
import { TASK_STATUSES, type TaskCommandBody, type TaskConfirmation, type TaskStatus, type TaskView } from "./task-contract";

const at = (m: number) => new Date(Date.UTC(2026, 11, 15, 2, m)).toISOString();
let n = 0;
function task(status: TaskStatus, extra: Partial<TaskView> = {}): TaskView {
  n++;
  return { id: "t" + n, receipt: "T-00000" + n, title: "任务 " + n, status, acceptance: "NONE", revision: 1, attempt: 1,
    owner: { kind: "sub", botId: "b1", name: "代码助手" }, sessionId: "s" + n, parentSessionId: "main", dependsOn: [],
    summary: "", request: "", createdAt: at(0), updatedAt: at(n), ...extra };
}
const card = (id = "c1", expiresAt = at(30), extra: Partial<TaskConfirmation> = {}): TaskConfirmation =>
  ({ id, revision: 1, expiresAt, action: { id: "a-" + id, turnId: "u1", kind: "permission", tool: "shell", input: "git merge", canAllow: true }, ...extra });

describe("按钮状态机", () => {
  it("每个状态的暂停和继续与服务端规则一致", () => {
    const expected: Record<TaskStatus, [string, boolean, string]> = {
      QUEUED: ["pause", true, "暂停这件"], RUNNING: ["pause", true, "暂停这件"], NEEDS_CONFIRM: ["pause", true, "暂停这件"],
      PAUSING: ["pause", false, "暂停中…"], PAUSED: ["resume", true, "继续这件"], UNKNOWN: ["pause", false, "暂停这件"],
      // R6 P2-3: acceptance can be paused (the result is dropped).
      CHECKING: ["pause", true, "暂停这件"], DONE: ["pause", false, "暂停这件"], FAILED: ["pause", false, "暂停这件"],
      CANCELLED: ["resume", false, "已取消"],
    };
    for (const s of TASK_STATUSES) {
      const c = taskControls({ status: s }, null);
      expect([c.primary.kind, c.primary.enabled, c.primary.label], s).toEqual(expected[s]);
      expect(c).not.toHaveProperty("revise");
    }
  });
  it("定时提醒只显示当前安排，暂停时保留已改的时间",()=>{
    const monitor={dailyAt:"20:15",dailyReminder:true,watching:true,everyMinutes:1440,runs:0};
    const running=taskControls({status:"DONE",monitor},null);
    expect(running.primary).toMatchObject({kind:"pause",label:"暂停",enabled:true});
    expect(running.note).toBe("每天 20:15（北京时间）在原对话提醒你。");
    const paused=taskControls({status:"PAUSED",monitor:{...monitor,watching:false,paused:true}},null);
    expect(paused.primary).toMatchObject({kind:"resume",label:"恢复",enabled:true});
    expect(paused.note).toContain("20:15");
    expect(taskControls({status:"CANCELLED",monitor:{...monitor,watching:false,paused:true}},null).primary.enabled).toBe(false);
  });
  it("命令进行中时全部按钮禁用，暂停显示正在暂停", () => {
    const c = taskControls({ status: "RUNNING" }, "pause");
    expect(c.primary).toMatchObject({ enabled: false, label: "暂停中…" });
    // O6/P8: before the receipt the note says 暂停中, and never 执行端 (G1).
    expect(taskControls({ status: "PAUSING" }, null).note).toBe("暂停中，停下了告诉你。");
    expect(taskControls({ status: "PAUSED" }, "resume").primary).toMatchObject({ enabled: false, label: "正在继续…" });
    // X26: the pause/resume note never narrates 「子会话」 (an internal mechanism word).
    expect(taskControls({ status: "PAUSED" }, null).note).not.toContain("子会话");
  });
  it("暂停没有回执的 UNKNOWN 如实写未确认是否已停止，其他 UNKNOWN 写待核对", () => {
    expect(taskControls({ status: "UNKNOWN" }, null, { kind: "pause", status: "UNKNOWN" }).note).toContain(UNCONFIRMED_STOP);
    // X26: the user-facing note never says 「执行端」.
    expect(taskControls({ status: "UNKNOWN" }, null, { kind: "pause", status: "UNKNOWN" }).note).not.toContain("执行端");
    expect(taskControls({ status: "UNKNOWN" }, null).note).not.toContain(UNCONFIRMED_STOP);
    expect(taskControls({ status: "UNKNOWN" }, null).note).toContain("待核对");
  });
});

describe("命令：只发一次、持久化重试、409", () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k),
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("连点三次只发一个请求", async () => {
    const t = task("RUNNING");
    let release!: () => void;
    const send = vi.fn((_id: string, body: TaskCommandBody) => new Promise<never>((resolve) => {
      release = () => (resolve as (v: unknown) => void)({ task: { ...t, status: "PAUSING" }, command: { id: "c", taskId: t.id, kind: body.kind,
        status: "ACCEPTED", expectedRevision: 1, requestedAt: at(1), ackedAt: null } });
    }));
    const runner = createCommandRunner({ send, get: vi.fn(), key: id => "k:" + id });
    const first = runner.run(t, "pause");
    const second = await runner.run(t, "pause");
    const third = await runner.run(t, "revise", "改一下");
    expect(second).toEqual({ ok: false, skipped: true });
    expect(third).toEqual({ ok: false, skipped: true });
    expect(runner.busy(t.id)).toBe("pause");
    release();
    expect((await first).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toMatchObject({ kind: "pause", expectedRevision: 1 });
    expect(runner.busy(t.id)).toBeNull();
    expect(store.size).toBe(0);
  });
  it("回复丢失后重试沿用同一个 requestId，成功后清掉", async () => {
    const t = task("RUNNING");
    const send = vi.fn()
      .mockRejectedValueOnce(new MonitorApiError(503, "busy"))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({ task: t, command: {} });
    const runner = createCommandRunner({ send, get: vi.fn(), key: id => "k:" + id });
    expect(await runner.run(t, "pause")).toMatchObject({ ok: false, retry: true, text: RETRY_TEXT });
    expect(store.has("k:" + t.id)).toBe(true);
    await runner.run(t, "pause");
    expect((await runner.run(t, "pause")).ok).toBe(true);
    const ids = send.mock.calls.map(c => (c[1] as TaskCommandBody).requestId);
    expect(new Set(ids).size).toBe(1);
    expect(store.has("k:" + t.id)).toBe(false);
  });
  it("换了内容或版本就换 requestId", async () => {
    const t = task("DONE");
    const send = vi.fn().mockRejectedValue(new MonitorApiError(502, ""));
    const runner = createCommandRunner({ send, get: vi.fn(), key: () => "k" });
    await runner.run(t, "revise", "加一列");
    await runner.run(t, "revise", "加两列");
    await runner.run({ ...t, revision: 2 }, "revise", "加两列");
    const ids = send.mock.calls.map(c => (c[1] as TaskCommandBody).requestId);
    expect(new Set(ids).size).toBe(3);
  });
  it("409 给出清楚提示，并读回最新任务", async () => {
    const t = task("RUNNING");
    const latest = { ...t, revision: 2, status: "QUEUED" as const };
    const send = vi.fn().mockRejectedValue(new MonitorApiError(409, "任务已有更新，请核对最新版本后再操作。"));
    const get = vi.fn().mockResolvedValue(latest);
    const runner = createCommandRunner({ send, get, key: () => "k" });
    const out = await runner.run(t, "pause");
    expect(out).toMatchObject({ ok: false, conflict: true, retry: false, task: latest });
    expect(out.ok === false && !out.skipped && out.text).toContain(CONFLICT_TEXT);
    expect(get).toHaveBeenCalledWith(t.id);
    expect(store.has("k")).toBe(false);
  });
});

describe("计数随命令更新", () => {
  it("一个任务从运行移到暂停，其他不变", () => {
    const a = task("RUNNING"), b = task("RUNNING");
    const before = countTasks([a, b]);
    const after = shiftCounts(before, a, { ...a, status: "PAUSED" });
    expect(after).toMatchObject({ total: 2, running: 1, paused: 1 });
  });
});

describe("确认卡片", () => {
  const now = Date.parse(at(10));
  it("有效期倒计时，到点算过期", () => {
    expect(timeLeft(at(25), now)).toMatchObject({ expired: false });
    expect(timeLeft(at(25), now).text).toMatch(/^还剩 15 分钟/);
    expect(timeLeft(at(10), now).expired).toBe(true);
    expect(timeLeft("x", now).text).toContain("后端未提供");
  });
  it("ALWAYS_CONFIRM 类别标为醒目，普通权限不标", () => {
    const merge = task("NEEDS_CONFIRM", { confirmation: card("c1", at(30), { category: "code_merge", target: "feat/x → release" }) });
    const plain = task("NEEDS_CONFIRM", { confirmation: card("c2") });
    const [m, p] = confirmCards([merge, plain], new Map(), now);
    expect(m).toMatchObject({ kind: "live", critical: "合并代码", expired: false });
    expect(p).toMatchObject({ kind: "live", critical: null });
  });
  it("N9 一个任务有多张未决卡片时逐张列出、各自作答", () => {
    const multi = task("NEEDS_CONFIRM", {
      confirmation: card("v1", at(20), { category: "question" }),
      confirmations: [card("v1", at(20), { category: "question" }), card("g1", at(30), { category: "expand_scope", target: "只读 /tmp" })],
    });
    const out = confirmCards([multi], new Map(), now);
    expect(out.map(o => o.kind === "live" && o.confirmation.id)).toEqual(["v1", "g1"]);
    expect(out[1]).toMatchObject({ kind: "live", critical: "扩大权限" });
  });
  it("屏上卡片过期、作废、被处理后留下原因", () => {
    const seen = (t: TaskView, c: TaskConfirmation): [string, SeenCard] => [t.id, { taskId: t.id, title: t.title, receipt: t.receipt, revision: 1, confirmation: c }];
    const expiredC = card("e1", at(5));
    const expired = task("NEEDS_CONFIRM");
    const revised = task("QUEUED", { revision: 2 });
    const told = task("RUNNING", { lastConfirmation: { state: "voided", reason: "执行端换了卡片", at: at(9) } });
    const map = new Map([seen(expired, expiredC), seen(revised, card("r1")), seen(told, card("v1"))]);
    const out = confirmCards([expired, revised, told], map, now);
    expect(out.map(o => o.kind === "ended" && [o.label, o.reason])).toEqual([
      ["已过期", "过期的确认不能再用。"],
      ["已作废", "需求已更新为第 2 版，旧确认不能再用。"],
      ["已作废", "执行端换了卡片"],
    ]);
  });
  it("服务端请求（扩权等）在任何状态都显示；已同意、已拒绝不写后端未提供", () => {
    const scope = task("RUNNING", { confirmation: card("s1", at(30), { category: "expand_scope", target: "读写 /data/x，8 小时" }) });
    const plain = task("RUNNING", { confirmation: card("p1") }); // an executor card no longer waited on
    expect(confirmCards([scope, plain], new Map(), now)).toEqual([expect.objectContaining({ kind: "live", critical: "扩大权限" })]);
    const seen = (t: TaskView): [string, SeenCard] => [t.id, { taskId: t.id, title: t.title, receipt: t.receipt, revision: 1, confirmation: card("a" + t.id) }];
    const ok = task("RUNNING", { lastConfirmation: { state: "approved", at: at(9) } });
    const no = task("RUNNING", { lastConfirmation: { state: "rejected", at: at(9) } });
    const out = confirmCards([ok, no], new Map([seen(ok), seen(no)]), now);
    expect(out.map(o => o.kind === "ended" && [o.label, o.reason])).toEqual([["已同意", "你已同意这次操作。"], ["已拒绝", "你已拒绝这次操作。"]]);
  });
  it("待确认却没有卡片时如实写后端未提供", () => {
    const [o] = confirmCards([task("NEEDS_CONFIRM")], new Map(), now);
    expect(o).toMatchObject({ kind: "ended", label: "已失效" });
    expect(o!.kind === "ended" && o!.reason).toContain("后端未提供");
  });
  it("同一任务的新卡仍可回答，已处理的每张卡按处理时间倒序保留，刷新后不依赖本地记录", () => {
    const t = task("NEEDS_CONFIRM", { revision: 2, confirmation: card("a3"), reviews: [
      { id: "a1", revision: 1, createdAt: at(2), decidedAt: at(5), behavior: "answer", question: true, headline: "格式？", answer: "Excel" },
      { id: "a2", revision: 2, createdAt: at(6), decidedAt: at(7), behavior: "deny", headline: "读取文件" },
    ] });
    const seen = new Map(["a1","a2","a3"].map(id => [id, { taskId: t.id, title: t.title, receipt: t.receipt, revision: 1, confirmation: card(id) }]));
    const cards = confirmCards([t], seen, now);
    expect(cards).toMatchObject([{ kind: "live", confirmation: { id: "a3" } },
      { kind: "reviewed", review: { id: "a2", behavior: "deny" } },
      { kind: "reviewed", review: { id: "a1", headline: "格式？", answer: "Excel" } }]);
    expect(confirmCards([t], new Map(), now)).toEqual(cards);
    expect(confirmCards([], seen, now)).toEqual([]);
  });
  it("同意、拒绝和回答的请求体", () => {
    expect(confirmBody(card(), true)).toEqual({ behavior: "allow" });
    expect(confirmBody(card(), false)).toEqual({ behavior: "deny" });
    const q = { ...card(), action: { id: "q", turnId: "u", kind: "question" as const, title: "用哪个分支？", detail: "", options: [] } };
    expect(confirmBody(q, true, " main ")).toEqual({ behavior: "answer", message: "main" });
  });
});

describe("验收展示", () => {
  it("未验收不显示已交付；当前版本通过才是已交付；旧版本证据只归档", () => {
    expect(acceptanceView(task("DONE"))).toMatchObject({ label: "已完成，未验收", delivered: false });
    const evidence = { revision: 1, verdict: "PASSED" as const, checks: [{ name: "样例", ok: true }], checkedAt: at(3) };
    expect(acceptanceView(task("DONE", { acceptance: "PASSED", acceptanceEvidence: evidence }))).toMatchObject({ delivered: true, label: "已交付 · 验收通过", evidence });
    const old = acceptanceView(task("RUNNING", { revision: 2, acceptanceEvidence: evidence }));
    expect(old).toMatchObject({ delivered: false, label: "未验收", staleEvidence: evidence });
    expect(old.evidence).toBeUndefined();
    expect(acceptanceView(task("DONE", { acceptance: "FAILED" }))).toMatchObject({ tone: "red", delivered: false });
  });
});

describe("任务说明", () => {
  it("the plain line falls back to the sub-Bot's first sentence, and moni's line is one short line", () => {
    expect(plainFallback("没有日历权限。系统设置里也找不到入口")).toBe("没有日历权限。");
    expect(plainFallback("")).toBe("子 Bot 没说原因，验收也没通过。");
    expect(plainFallback("长".repeat(120))).toHaveLength(89);
    expect(plainProblems("没有订单库的读权限，先开权限或按现状结束。")).toEqual([]);
    expect(plainProblems("短")).toHaveLength(1);
    expect(plainProblems("第一行\n第二行很长很长")).toHaveLength(1);
    expect(plainProblems("看 https://x.example 这里")).toHaveLength(1);
  });
});

describe("unfinished task conversations", () => {
  const stopped = (title: string, options = ["再返工一次","按现状结束"]) => task("NEEDS_CONFIRM", { title,
    confirmation: card("stopped", at(30), { action: { id: "moni-rework:" + title, kind: "question", turnId: "u1",
      title: "子 Bot 说做不下去", detail: "子 Bot 说：没有日历权限。", options } }) });
  it("reports the reason once, outside approval and clarification cards", () => {
    const t = stopped("同步日历");
    expect(stoppedReason(t.confirmation)).toBe("没有日历权限。");
    expect(confirmCards([t], new Map(), Date.parse(at(1)))).toEqual([]);
    const permission = card("approval");
    expect(confirmCards([{...t, confirmations:[t.confirmation!,permission]}], new Map(), Date.parse(at(1)))).toMatchObject([{confirmation:permission}]);
  });
});
