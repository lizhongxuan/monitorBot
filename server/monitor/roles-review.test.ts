// Roles review (2026-12-16) fixes that need no database: D3's two checks (P2-7), the task list's groups and old
// addresses (P1-7), the ring (P1-8) and the review count (P1-5).
import { describe, expect, it } from "vitest";
import { parseAnswer, TOUCHES_OWNER, type AnswerSource } from "./managed-bots/spec.ts";
import { alwaysConfirmTopic } from "./proxy-answer.ts";
import { coalesced, confirmLine, listenChannelWake } from "./channels.ts";
import { emptyRail, groupRows, hashGroup, NO_TASKS, rowMeta, SUB_GROUPS, type SubRow } from "../../web/monitor/src/sessions.ts";
import { ring, ringPending, ringSeen, ringTitle, toRing } from "../../web/monitor/src/ring.ts";
import { pendingSplit, reviewableCount, reviewCount } from "../../web/monitor/src/pending-contract.ts";
import type { ReminderView } from "../../web/monitor/src/reminder-contract.ts";

const sources: AnswerSource[] = [{ kind: "spec", id: "spec", label: "你交代任务时的原话", text: "导出订单表，列用中文名，发到我邮箱之前先给我看" }];

describe("P2-7: an ALWAYS_CONFIRM matter is caught by either check", () => {
  it("moni must say what the question touches; naming one sends it to the owner, leaving it out is a problem to fix", () => {
    const ok = JSON.stringify({ answer: "列用中文名", touches: null, source: { kind: "spec", id: "spec", quote: "列用中文名" } });
    expect(parseAnswer(ok, sources)).toMatchObject({ ok: { answer: "列用中文名" } });
    const touched = JSON.stringify({ answer: "合并吧", touches: "合并代码", source: { kind: "spec", id: "spec", quote: "列用中文名" } });
    expect(parseAnswer(touched, sources)).toEqual({ ok: { owner: TOUCHES_OWNER } });
    const silent = JSON.stringify({ answer: "列用中文名", source: { kind: "spec", id: "spec", quote: "列用中文名" } });
    expect(parseAnswer(silent, sources)).toMatchObject({ problems: [expect.stringContaining("touches")] });
  });

  it("the word lists also read the answer, and catch the ways a merge or a release is said", () => {
    expect(alwaysConfirmTopic("要不要继续？\n好的，推到 main 上")).toBe("合并代码");
    expect(alwaysConfirmTopic("可以打 tag 了吗")).toBe("上线发布");
    expect(alwaysConfirmTopic("超过多少才提醒你？")).toBe("改提醒条件");
    expect(alwaysConfirmTopic("列名用中文还是英文？")).toBeUndefined();
  });
});

const row = (id: string, status: SubRow["status"]): SubRow => ({ id, chatId: id, taskId: id, receipt: null, title: "任务 " + id, exec: "子 Bot",
  ownerKind: "sub", status, summary: "", updatedAt: "2026-12-16T10:00:00Z", readOnly: true });

describe("P1-7: the task list's groups (design TASK_GROUPS)", () => {
  it("four groups in the design's order; a paused task is in 已暂停, never in 进行中", () => {
    expect(SUB_GROUPS.map(([, l]) => l)).toEqual(["待回复", "进行中", "已暂停", "已完成"]);
    const rows = [row("a", "NEEDS_CONFIRM"), row("b", "RUNNING"), row("c", "PAUSED"), row("d", "DONE")];
    const g = groupRows(rows, "", "all");
    expect([g.ask, g.run, g.pause, g.done].map(x => x.map(r => r.id))).toEqual([["a"], ["b"], ["c"], ["d"]]);
    expect(rowMeta(row("c", "PAUSED")).group).toBe("pause");
  });

  it("an old #tasks/<filter> address opens the list at that group", () => {
    expect(hashGroup("#tasks/done")).toBe("done");
    expect(hashGroup("#tasks/pause")).toBe("pause");
    expect(hashGroup("#tasks/all")).toBeUndefined();
    expect(hashGroup("#settings/mine")).toBeUndefined();
  });
});

const reminder = (id: string, over: Partial<ReminderView> = {}): ReminderView => ({ id, kind: "NOTICE", state: "GENERATED", title: "t", body: "",
  eventId: null, notificationId: null, task: null, createdAt: "2026-12-16T10:00:00Z", shownAt: null, readAt: null, showAttempts: 0, lastShowError: null, ...over });

describe("P1-8: 响 is the tab title and (when allowed) a system notice; quiet ones never ring", () => {
  it("only new, unshown and not quiet reminders ring, once", () => {
    const items = [reminder("alert", { kind: "ALERT" }), reminder("quiet", { quiet: true }), reminder("seen", { state: "SHOWN" }), reminder("old")];
    expect(toRing(items, new Set(["old"])).map(i => i.id)).toEqual(["alert"]);
    expect(ringTitle("MonitorBot", 2)).toBe("(2) MonitorBot");
    expect(ringTitle("MonitorBot", 0)).toBe("MonitorBot");
  });
});

describe("P1-N1: a 等你决定 card rings like an alert (the one pending total)", () => {
  it("a page in the background shows (1) when the total grows; the first read and a drop ring nothing; looking again puts the title back", () => {
    const rows = (...ids: string[]) => ids.map(id => ({ kind: "task" as const, id }));
    const two = rows("a", "b"), three = rows("a", "b", "c");
    const doc = { visibilityState: "hidden", title: "MonitorBot" };
    const had = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = doc;
    try {
      expect(ringPending(undefined, two)).toBe(0);
      expect(doc.title).toBe("MonitorBot");
      expect(ringPending(two, three)).toBe(1);
      expect(doc.title).toBe("(1) MonitorBot");
      expect(ringPending(three, two)).toBe(1);
      // A reminder and a card add to the same count.
      ring([reminder("alert-n1", { kind: "ALERT" })], new Set());
      expect(doc.title).toBe("(2) MonitorBot");
      doc.visibilityState = "visible";
      ringSeen();
      expect(doc.title).toBe("MonitorBot");
      expect(ringPending(two, three)).toBe(0); // in view: no count
    } finally { (globalThis as { document?: unknown }).document = had; }
  });
});

describe("P2-N1: a confirmation card reaches 飞书 in plain words", () => {
  it("question, permission and a server-side request each read as the page card does, never as the code", () => {
    expect(confirmLine({ code: "question", pending: { kind: "question", title: "列名用中文还是英文？", detail: "子 Bot 在问你。\n第二行" } }))
      .toMatch(/^列名用中文还是英文？\n子 Bot 在问你。\n打开 MonitorBot/);
    const write = confirmLine({ code: "tool.permission", pending: { kind: "permission", tool: "write_file", input: JSON.stringify({ path: "/w/周报.md", text: "x" }) } });
    expect(write).toContain("子 Bot 想新建或改写一个文件：周报.md");
    expect(confirmLine({ code: "code.merge", request: { target: "feat/x → release" } })).toContain("合并代码：feat/x → release");
    expect(confirmLine({ code: "alert.criteria.change", request: { target: "x" }, explain: { what: "启用规则「发版后缺陷数」第 1 版" } })).toContain("启用规则「发版后缺陷数」第 1 版");
    for (const s of [write, confirmLine({ code: "rework.extend" })]) expect(s).not.toMatch(/tool\.permission|rework\.extend|question/);
  });
});

describe("P2-N3: the channel wake", () => {
  it("a burst of wakes while a pass runs is one more pass, not one each", async () => {
    // Order comes from the passes' own promises (no sleep): each pass ends when the test ends it.
    const ends: (() => void)[] = [];
    let runs = 0, started!: () => void;
    let ran = new Promise<void>(r => { started = r; });
    const go = coalesced(() => { runs++; started(); return new Promise<void>(r => ends.push(r)); });
    go(); go(); go();
    expect(runs).toBe(1);
    ran = new Promise<void>(r => { started = r; });
    ends[0]!();
    await ran;
    expect(runs).toBe(2);
    ends[1]!();
  });

  it("a lost connection does not end the worker: it is dropped once, listened again, and wakes once on reconnect", async () => {
    type H = { error?: (e: Error) => void; notification?: (n: { channel: string }) => void };
    const clients: { h: H; released: unknown[]; queries: string[] }[] = [];
    const listened: (() => void)[] = [];
    const listening = () => new Promise<void>(r => listened.push(r));
    const pool = { connect: async () => {
      const c = { h: {} as H, released: [] as unknown[], queries: [] as string[] };
      clients.push(c);
      return { on: (e: "error" | "notification", fn: never) => { c.h[e] = fn; },
        query: async (sql: string) => { c.queries.push(sql); listened.shift()?.(); },
        release: (err?: unknown) => { c.released.push(err ?? true); } };
    } };
    const later: (() => void)[] = [];
    let wakes = 0, woke: (() => void) | undefined;
    const first = listening();
    const l = listenChannelWake(pool as never, () => { wakes++; woke?.(); }, { later: (fn) => later.push(fn) });
    await first;
    expect(clients[0]!.queries).toEqual(["LISTEN monitor_channel_wake"]);
    clients[0]!.h.notification!({ channel: "monitor_channel_wake" });
    expect(wakes).toBe(1);
    const lost = new Error("terminating connection due to administrator command");
    clients[0]!.h.error!(lost);
    clients[0]!.h.error!(lost);
    expect(clients[0]!.released).toEqual([lost]);
    expect(later).toHaveLength(1);
    const again = listening(), reconnected = new Promise<void>(r => { woke = r; });
    later.shift()!();
    await again;
    await reconnected;
    expect(clients[1]!.queries).toEqual(["LISTEN monitor_channel_wake"]);
    expect(wakes).toBe(2);
    l.stop();
    expect(clients[1]!.released).toEqual([true]);
  });
});

describe("P2-N6 + §4 #8: the empty task list", () => {
  it("says 还没有任务, and still shows the 等你决定 head when things wait elsewhere", () => {
    expect(NO_TASKS).toBe("还没有任务");
    expect(emptyRail(0, 3)).toEqual({ askHead: true });
    expect(emptyRail(0, 0)).toEqual({ askHead: false });
    expect(emptyRail(2, 3)).toBeUndefined();
  });
});

describe("P1-5: review view counts only answerable questions", () => {
  it("includes open settings, triage, tasks, native approvals and revocations once", () => {
    const counts = {tasks:2, settings:1, triage:1, action:true, revocations:[{status:"OPEN"}, {status:"REVOKED"}, {status:"SUPERSEDED"}]};
    expect(reviewCount(counts)).toBe(6);
    expect(reviewCount({...counts, revocations:[{status:"DECLINED"}], action:false})).toBe(4);
    expect(reviewCount({tasks:0, settings:0, triage:0, action:false, revocations:[]})).toBe(0);
  });
});

describe("§4 #11/I: outstanding decisions use the 待回复 split regardless of read status", () => {
  it("counts main + tasks + anomalies (total − monitors), the things answered in the main conversation", () => {
    const split = pendingSplit({ main: 2, tasks: 1, anomalies: 3, monitors: 4 });
    expect(split.total).toBe(10);
    // monitor drafts are reviewed on the monitor page, not here, so they drop out of this count.
    expect(reviewableCount(split)).toBe(6);
    expect(reviewableCount(split)).toBe(split.total - split.monitors);
    expect(reviewableCount(pendingSplit({ main: 0, tasks: 0, anomalies: 0, monitors: 0 }))).toBe(0);
    expect(reviewableCount(pendingSplit({ main: 0, tasks: 0, anomalies: 0, monitors: 5 }))).toBe(0);
  });
});
