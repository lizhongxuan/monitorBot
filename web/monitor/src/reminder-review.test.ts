import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionApi, type Connection } from "./connection-api";
import { draftKey, readDraft, saveDraft } from "./draft-storage";
import { matchReview, needsContinue, nextReview, reviewKey } from "./reminder-review";
import type { Actor } from "./types";

const pair: Connection = {
  userId: "demo-user-01", count: 3, minutes: 5, text: "连接提醒",
  ruleId: "r", collectorId: "c", ruleVersion: 2, collectorVersion: 3,
  ruleStatus: "DRAFT", collectorStatus: "DRAFT", active: false, paused: false,
};

afterEach(() => vi.unstubAllGlobals());

describe("连接审核", () => {
  it("两项均待审时可选顺序，每次只给一项", () => {
    expect(nextReview(pair)).toBe("approveRule");
    expect(nextReview(pair, true)).toBe("approveCollector");
    expect(needsContinue(pair)).toBe(false);
  });
  it.each([
    ["APPROVED", "DRAFT", "approveCollector"],
    ["DRAFT", "APPROVED", "approveRule"],
  ])("重开已批一项的记录仍要求先继续 · %s/%s", (ruleStatus, collectorStatus, next) => {
    const record = { ...pair, ruleStatus, collectorStatus };
    expect(needsContinue(record)).toBe(true);
    expect(nextReview(record, true)).toBe(next);
    expect(nextReview(record)).toBe(next);
  });
  it.each([["REJECTED", "DRAFT"], ["APPROVED", "REJECTED"], ["APPROVED", "APPROVED"], ["UNKNOWN", "DRAFT"]])(
    "已完成、退回或异常不可批准 · %s/%s", (ruleStatus, collectorStatus) => {
      const record = { ...pair, ruleStatus, collectorStatus };
      expect(needsContinue(record)).toBe(false);
      expect(nextReview(record)).toBeUndefined();
    });
  it("操作必须匹配对象类别、标识和版本", () => {
    expect(matchReview(pair, { kind: "rules", id: "r", version: 2 })).toBe(true);
    expect(matchReview(pair, { kind: "collectors", id: "c", version: 3 })).toBe(true);
    expect(matchReview(pair, { kind: "other", id: "c", version: 3 })).toBe(false);
    expect(matchReview(pair, { kind: "collectors", id: "c", version: 2 })).toBe(false);
    expect(matchReview(pair, { kind: "rules", id: "c", version: 3 })).toBe(false);
  });
  it("按身份、工作区、入口、助手、会话、对象和版本找回草稿", () => {
    const actor: Actor = { organizationId: "org", projectId: "p", userId: "u", roles: ["admin"], displayName: "tester", authMode: "fixture" };
    const memory = new Map<string,string>();
    vi.stubGlobal("sessionStorage", {
      setItem: (key: string, text: string) => memory.set(key, text),
      getItem: (key: string) => memory.get(key),
      removeItem: (key: string) => memory.delete(key),
    });
    const scope = draftKey(actor) + "bot-a/session-a:chat";
    const key = reviewKey(scope, pair);
    expect(saveDraft(key, "条件需修改")).toBe(true);
    for (const changed of [
      scope.replace("bot-a", "bot-b"), scope.replace("session-a","session-b"), scope.replace(":chat",":reviews"),
      ...[{ userId: "u2" }, { projectId: "p2" }, { organizationId: "org2" }].map(change => draftKey({ ...actor, ...change }) + "bot-a/session-a:chat"),
    ]) expect(readDraft(reviewKey(changed, pair))).toBe("");
    for (const changed of [{ ruleId: "x" }, { collectorId: "y" }, { ruleVersion: 3 }, { collectorVersion: 4 }])
      expect(readDraft(reviewKey(scope, { ...pair, ...changed }))).toBe("");
    expect(readDraft(reviewKey(scope, { ...pair }))).toBe("条件需修改");
  });
  it("换样本、验证和恢复携带原批次、样本修订号和两项精确版本，客户端不能指定验证结果", async () => {
    const post = vi.fn(async (_path: string, _options: RequestInit) => Response.json(pair));
    vi.stubGlobal("fetch", post);
    const previous = { ...pair, verificationBatchId: "batch", sampleRevision: 3, failure: "过期" };
    await connectionApi.sample(previous, "live");
    await connectionApi.action(previous, "enable");
    await connectionApi.action(previous, "resume");
    await connectionApi.action(pair, "enable");
    const payloads = post.mock.calls.map(([,options]) => JSON.parse(String(options.body)));
    const target = { ruleId: "r", version: 2, collectorVersion: 3, requestId: expect.any(String) };
    const loaded = { ...target, previousBatchId: "batch", sampleRevision: 3 };
    expect(payloads).toEqual([
      { ...loaded, action: "sample", sampleMode: "live" },
      { ...loaded, action: "enable" },
      { ...loaded, action: "resume" },
      { ...target, action: "enable", sampleRevision: 0 },
    ]);
    expect(new Set(payloads.map(payload => payload.requestId)).size).toBe(4);
  });
});
