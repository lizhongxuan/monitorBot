import { describe, expect, it, vi } from "vitest";
import { ring, ringPending, ringSeen, toRing } from "./ring";
import { groupUpdates, pinnedUpdates, mergeReceipt, reminderTimeline, placeReminders, REMINDER_STATE_LABEL, remindersToMarkShown, visibleReminders } from "./local-reminders";
import { eventLabel, noticeBrief } from "./monitor-notice";
import type { ReminderView } from "./reminder-contract";

const item = (id: string, state: ReminderView["state"]): ReminderView => ({
  id, kind: "ALERT", state, title: "构建失败", body: "", eventId: null, notificationId: null, task: null,
  createdAt: "2026-12-15T08:00:00.000Z", shownAt: null, readAt: null, showAttempts: 0, lastShowError: null,
});

describe("PA-15 local reminder display rules", () => {
  it("folds only displayed, adjacent updates of the same branch and keeps each receipt", () => {
    const update = { repository: "demo/app", branch: "release", sha: "b".repeat(40) };
    const first = { ...item("first", "SHOWN"), update };
    const next = { ...item("next", "GENERATED"), update: { ...update, sha: "c".repeat(40) } };
    expect(groupUpdates([first, next])).toEqual([{ item: next, earlier: [first] }]);
    for (const state of ["UNKNOWN", "GENERATED"] as const)
      expect(groupUpdates([{ ...first, state }, next])).toHaveLength(2);
    for (const changed of [{branch:null}, {branch:"dev"}, {repository:"demo/b"}])
      expect(groupUpdates([first, { ...next, update:{ ...update, ...changed } }])).toHaveLength(2);
    expect(groupUpdates([first, item("issue", "GENERATED"), next])).toHaveLength(3);
    expect(groupUpdates([first, { ...next, state:"UNKNOWN" }])).toHaveLength(2);
    expect(toRing([next], new Set())).toHaveLength(1);
  });

  it("keeps pinned updates grouped after history loads without crossing a card, a message or missing evidence", () => {
    const updates = ["one", "two", "three"].map((id, i) => ({
      ...item(id, i === 2 ? "GENERATED" : "SHOWN"), notificationId: "pin-" + id,
      update: { repository: "demo/app", branch: "release", sha: String(i).repeat(40) }
    }));
    const messages = updates.map(r => ({id:r.notificationId, role:"NOTICE" as const, noticeKind:"ALERT" as const,
      content:r.title, createdAt:r.createdAt}));
    const { receipts, shown } = reminderTimeline(messages, updates);
    expect(shown).toHaveLength(0);
    const group = pinnedUpdates(messages, receipts, () => false);
    expect([...group.folded]).toEqual(["pin-one","pin-two"]);
    expect(group.earlier.get("pin-three")).toEqual(updates.slice(0,2));
    expect([...pinnedUpdates(messages, receipts, i => i === 1).folded]).toEqual(["pin-two"]);
    const withChat = [messages[0]!, {...messages[0]!,id:"chat",role:"USER" as const}, ...messages.slice(1)];
    expect([...pinnedUpdates(withChat, receipts, () => false).folded]).toEqual(["pin-two"]);
    receipts.set("pin-two", {...updates[1]!, reviewRequired:true});
    expect(pinnedUpdates(messages, receipts, () => false).folded.size).toBe(0);
    receipts.delete("pin-two");
    expect(pinnedUpdates(messages, receipts, () => false).folded.size).toBe(0);
  });

  it("preserves acknowledged history without replaying a separate delivery outside the loaded page", () => {
    const update = { repository:"demo/app", branch:"release", sha:"c".repeat(40) };
    const receipt = {...item("r", "SHOWN"), notificationId:"n", update};
    const pin = {id:"n", role:"NOTICE" as const, noticeKind:"ALERT" as const, content:"提交变化", createdAt:receipt.createdAt, update};
    const visit = new Set(["r"]);
    expect(reminderTimeline([pin], []).feed).toEqual([pin]); // no proof of display
    for (const state of ["SHOWN","READ"] as const) {
      const stored = {...pin, updateState:state};
      expect(reminderTimeline([stored], []).feed).toEqual([stored]);
      const seen = {...receipt, state};
      expect(reminderTimeline([pin], [seen])).toMatchObject({ feed:[pin], shown:[], more:0 });
      expect(reminderTimeline([], [seen]).shown).toEqual([]);
    }
    const arrived = {...pin,updateState:"SHOWN" as const};
    expect(reminderTimeline([arrived], [receipt], visit).feed).toEqual([arrived]);
    expect(reminderTimeline([], [receipt], visit).shown).toEqual([receipt]);
    expect(reminderTimeline([arrived], [{...receipt, state:"READ"}], visit).feed).toEqual([arrived]);
    expect(reminderTimeline([{...pin,updateState:"READ"}], [receipt], visit).feed).toEqual([{...pin,updateState:"READ"}]);
    expect(reminderTimeline([], [receipt, ...Array.from({length:5}, (_,i)=>item(String(i),"GENERATED"))]).more).toBe(0);
  });

  it("keeps actual alerts, unconfirmed deliveries, required reviews, and new commits for the same event", () => {
    const update = { repository:"demo/app", branch:"release", sha:"a".repeat(40) };
    const read = {...item("r","READ"), eventId:"event", notificationId:"n", update};
    const pin = {id:"n", role:"NOTICE" as const, noticeKind:"ALERT" as const, content:"提交变化", createdAt:read.createdAt};
    const next = {...read, id:"next", notificationId:"new", state:"GENERATED" as const};
    expect(reminderTimeline([pin], [read,next])).toMatchObject({feed:[pin], shown:[next]});
    for (const special of [{...read,reviewRequired:true as const}, {...read,problem:true as const},
      {...read,state:"UNKNOWN" as const}, {...item("r","READ"),notificationId:"n"}])
      expect(reminderTimeline([pin], [special]).feed).toEqual([pin]);
    const recovery = {...pin,noticeKind:"RECOVERY" as const};
    expect(reminderTimeline([recovery],[read]).feed).toEqual([recovery]);
  });

  it("keeps a setting change at its original position after read, with or without the live poll", () => {
    const reminder = {...item("setting", "SHOWN"), kind:"NOTICE" as const, title:"已改为每小时检查一次。"};
    const saved = {id:reminder.id, role:"NOTICE" as const, createdAt:reminder.createdAt, content:reminder.title, reminder};
    const after = {id:"later", role:"USER" as const, createdAt:"2026-12-15T08:01:00.000Z", content:"接着查"};
    const before = {...after, id:"before", createdAt:"2026-12-15T07:59:00.000Z"};
    for (const state of ["GENERATED", "SHOWN", "READ"] as const) {
      const timeline = reminderTimeline([before, after], [{...reminder,state}]);
      expect(timeline.feed.map(m => m.id)).toEqual(["before", "setting", "later"]);
      expect(timeline.shown).toEqual([]);
    }
    expect(reminderTimeline([after],[{...reminder, state:"READ"}]).feed).toEqual([after]);
    for (const live of [[], [reminder], [{...reminder, state:"READ" as const}]]) {
      const timeline = reminderTimeline([saved, after], live);
      expect(timeline.feed).toEqual([saved, after]);
      expect(timeline.shown).toEqual([]);
      expect(timeline.receipts.get(saved.id)).toEqual(live[0] ?? reminder);
    }
  });

  it("attaches a direct setting change only to the exact reply with Undo", () => {
    const configChange = "setting:change-a";
    const notice = {...item("setting", "SHOWN"), kind:"NOTICE" as const, configChange};
    const reply = {id:"response", role:"ASSISTANT" as const, createdAt:notice.createdAt, content:"已调整", configChange};
    const saved = {id:notice.id, role:"NOTICE" as const, createdAt:notice.createdAt, content:notice.title, reminder:notice};
    for (const [messages, poll] of [[[saved, reply], []], [[reply], [notice]], [[saved, reply], [notice]]] as const) {
      const timeline = reminderTimeline(messages, poll);
      expect(timeline.feed).toEqual([reply]);
      expect(timeline.receipts.get(reply.id)).toEqual(notice);
      expect(timeline.shown).toHaveLength(0);
    }
    expect(reminderTimeline([saved, {...reply, configChange:"setting:change-b"}], []).feed).toHaveLength(2);
  });

  it("attaches the delivery receipt to a persistent daily edition without a second bubble",()=>{
    const result={...item("daily","GENERATED"),kind:"RESULT" as const};
    const timeline=reminderTimeline([{id:result.id,role:"ASSISTANT",content:"提交简报",createdAt:result.createdAt,digestTask:"task"}],[result]);
    expect(timeline.shown).toHaveLength(0);
    expect(timeline.receipts.get(result.id)).toBe(result);
  });
  it("2026-12-17: a result card stays where it was in time; a newer message goes after it, never under it", () => {
    const at = (iso: string) => ({ createdAt: iso });
    const card = { ...item("r", "SHOWN"), createdAt: "2026-12-17T03:57:40.000Z" };
    const before = [at("2026-12-17T03:57:31.000Z")];
    // Newer than every message: after the conversation.
    expect(placeReminders(before, [card])).toEqual({ at: [[]], after: [card] });
    // The owner sends two messages: the card is now before them, in the time line, and no longer last.
    const after = [...before, at("2026-12-17T10:48:08.000Z"), at("2026-12-17T10:48:19.000Z")];
    expect(placeReminders(after, [card])).toEqual({ at: [[], [card], []], after: [] });
    // Oldest first in one slot; a reminder older than every loaded message goes before the first.
    const old = { ...item("o", "SHOWN"), createdAt: "2026-12-17T01:00:00.000Z" };
    expect(placeReminders(after, [card, old])).toEqual({ at: [[old], [card], []], after: [] });
  });
  it("pairs only pinned notification ids before limiting the separate reminders", () => {
    const at = "2026-12-19T08:00:00Z";
    const delivery = { ...item("receipt", "READ"), notificationId: "alert", eventId: "event" };
    const recovery = { ...item("later", "GENERATED"), notificationId: "recovery", eventId: "event", kind: "RECOVERY" as const };
    const other = ["a","b","c","d","e"].map(id => item(id, "GENERATED"));
    const timeline = reminderTimeline([
      {id:"alert", createdAt:at, role:"NOTICE", noticeKind:"ALERT", content:"alert"},
      {id:"recovery", createdAt:at, role:"ASSISTANT", content:"answer"},
    ], [delivery, recovery, ...other]);
    expect(timeline.receipts).toEqual(new Map([["alert",delivery]]));
    expect(timeline.shown).toEqual([recovery,...other.slice(0,4)]);
    expect(timeline.more).toBe(1);
    const paired = reminderTimeline([
      {id:"recovery", createdAt:at, role:"NOTICE", noticeKind:"RECOVERY", content:"restored"},
    ], [recovery, ...other]);
    expect(paired.shown).toEqual(other);
    expect(paired.more).toBe(0);
  });
  it("a delayed receipt cannot undo reading, but a new notification still arrives", () => {
    const read = { ...item("r","READ"), notificationId:"n", readAt:"2026-12-19T08:00:00Z" };
    const shown = { ...item("r","SHOWN"), notificationId:"n" };
    expect(mergeReceipt(read,shown)).toEqual(read);
    expect(mergeReceipt(shown,{...shown,state:"GENERATED"})).toEqual(shown);
    expect(mergeReceipt(read,{...shown,notificationId:"next"}).state).toBe("SHOWN");
    expect(mergeReceipt(item("merged","READ"), item("merged","GENERATED")).state).toBe("GENERATED");
  });
  it("summarises the monitor's own records even if either source arrives first", () => {
    const collector = "GitHub · example/project 默认分支 · 123abc456def";
    const event = "采集中断 · " + collector;
    expect(noticeBrief("ALERT","采集中断：" + collector)).toBe(noticeBrief("ALERT",event));
    expect(noticeBrief("ALERT",event)).toBe("暂时读不到 example/project 的最新提交，无法确认这段时间有没有更新。");
    expect(noticeBrief("RECOVERY","已恢复：" + collector)).toBe("example/project 的提交监控已恢复。");
    expect(noticeBrief("RECOVERY","已恢复：GitHub",event)).toBe("example/project 的提交监控已恢复。");
    expect(eventLabel("github_default_head · example/project")).toBe("GitHub 提交 · example/project");
    expect(noticeBrief("ALERT","订单延迟")).toBe("订单延迟");
  });
  it("never interrupts an active conversation and keeps opted-in background alerts short", () => {
    const sent: unknown[] = [];
    const visible = { visibilityState: "visible", title: "monitor", hasFocus: () => true };
    vi.stubGlobal("document", visible);
    vi.stubGlobal("localStorage", { getItem: () => "on" });
    vi.stubGlobal("Notification", class {
      static permission = "granted";
      constructor(title: string, options: unknown) { sent.push({title, options}); }
    });
    try {
      const alert = {...item("a","GENERATED"), title:"采集中断：GitHub · example/project 默认分支 · 123abc456def", body:"raw diagnostic"};
      ring([alert],new Set());
      expect(sent).toEqual([]);
      visible.visibilityState = "hidden";
      ring([alert, {...item("local","GENERATED"), kind:"RESULT", problem:true}], new Set());
      expect(sent).toEqual([{title:"监控异常",options:{tag:"monitor-a",body:"暂时读不到 example/project 的最新提交，无法确认这段时间有没有更新。"}}]);
      expect(visible.title).toBe("(2) monitor");
      const recovery = {...alert, id:"r", kind:"RECOVERY" as const, title:"已恢复：GitHub · example/project 默认分支 · 123abc456def"};
      const rung = new Set<string>();
      const updates = [recovery, {...recovery, id:"silent", quiet:true}];
      expect(ring(toRing(updates,rung),rung)).toBe(3);
      expect(ring(toRing(updates,rung),rung)).toBe(3);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual({title:"监控恢复", options:{tag:"monitor-r",body:"example/project 的提交监控已恢复。"}});
    } finally {
      ringSeen();
      vi.unstubAllGlobals();
    }
  });
  it("labels the four states", () => {
    expect(REMINDER_STATE_LABEL).toEqual({ GENERATED: "已生成", SHOWN: "已展示", READ: "已读", UNKNOWN: "未知" });
  });
  it("keeps routine updates in chat and rings once when a decision replaces another", () => {
    const sent: string[] = [];
    vi.stubGlobal("document", { visibilityState: "hidden", title: "MonitorBot", hasFocus: () => false });
    vi.stubGlobal("localStorage", { getItem: () => "on" });
    vi.stubGlobal("Notification", class {
      static permission = "granted";
      constructor(title: string) { sent.push(title); }
    });
    try {
      const update = { ...item("info","GENERATED"), kind:"NOTICE" as const };
      const result = { ...item("done","GENERATED"), kind:"RESULT" as const };
      const changed = { ...result, id:"pick", choice:{revision:1,options:["旧版","新版"]} };
      const limit = { ...update, id:"limit", title:"今天的细查次数已用完", reviewRequired:true as const };
      const old = [{kind:"task" as const,id:"one"}];
      const next = [{kind:"triage" as const,id:"two"}];
      const rung = new Set<string>();
      const poll = () => ring(toRing([update, result, changed, { ...result,id:"quiet",quiet:true }],rung),rung);
      expect(poll()).toBe(1);
      expect(poll()).toBe(1);
      expect(sent).toEqual([]);
      expect(ringPending(undefined, old)).toBe(1);
      expect(ringPending(old, next)).toBe(2);
      expect(ringPending(next, [...next])).toBe(2);
      expect(ring(toRing([limit],rung),rung)).toBe(3);
      const first = [{ ...old[0]!, decisionKeys:["confirmation:a"] }];
      const both = [{ ...old[0]!, decisionKeys:["confirmation:a","confirmation:b"] }];
      expect(ringPending(first, both)).toBe(4);
      expect(ringPending(both, first)).toBe(4);
      expect(ringPending([{ kind:"gap",id:"g" }], [{ kind:"plugin",id:"p",decisionKeys:["gap:g"] }])).toBe(4);
      expect(sent).toEqual(["有 1 件事等你决定",limit.title,"有 1 件事等你决定"]);
    } finally {
      ringSeen();
      vi.unstubAllGlobals();
    }
  });
  it("reports shown only for a visible, focused window and only once", () => {
    const list = [item("a", "GENERATED"), item("b", "SHOWN"), item("c", "UNKNOWN"), item("d", "GENERATED")];
    expect(remindersToMarkShown(list, { visible: false, focused: true }, new Set())).toEqual([]);
    expect(remindersToMarkShown(list, { visible: true, focused: false }, new Set())).toEqual([]);
    expect(remindersToMarkShown(list, { visible: true, focused: true }, new Set(["a"]))).toEqual(["d"]);
  });
  it("shows unread reminders, newest first, and counts the rest", () => {
    const list = [item("1", "READ"), ...["2", "3", "4", "5", "6", "7"].map((id) => item(id, "GENERATED"))];
    const { shown, more } = visibleReminders(list);
    expect(shown.map((r) => r.id)).toEqual(["2", "3", "4", "5", "6"]);
    expect(more).toBe(1);
  });
});
