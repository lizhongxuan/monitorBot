import { readDraft, saveDraft, beginMessage, finishMessage } from "./draft-storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goalApi } from "./goal-api";
import { editGoalDraft, finishGoalDraft, loadGoalDraft, saveGoalDraft } from "./goal-draft";

afterEach(() => vi.unstubAllGlobals());

describe("目标输入", () => {
  const first = "workspace:alice:goal:abc";
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
  });

  it("只读取对应成员和会话的核验草稿，普通输入不参与", () => {
    sessionStorage.setItem("workspace:alice:input:abc", "普通聊天");
    expect(loadGoalDraft(first).text).toBe("");
    const draft = editGoalDraft(loadGoalDraft(first), "核对时间范围");
    saveGoalDraft(first, draft);
    expect(loadGoalDraft(first)).toEqual(draft);
    expect(loadGoalDraft("workspace:bob:goal:abc").text).toBe("");
    expect(loadGoalDraft("workspace:alice:goal:def").text).toBe("");
    expect(sessionStorage.getItem("workspace:alice:input:abc")).toBe("普通聊天");
  });

  it("响应丢失后原样重试沿用编号，修改后前次请求不能清空新草稿", () => {
    const pending = { ...loadGoalDraft(first), text: "一次核验", submitted: true };
    saveGoalDraft(first, pending);
    expect(editGoalDraft(loadGoalDraft(first), "一次核验 ").requestId).toBe(pending.requestId);
    const next = editGoalDraft(loadGoalDraft(first), "另一次核验");
    expect(next.requestId).not.toBe(pending.requestId);
    expect(next.submitted).toBe(false);
    saveGoalDraft(first, next);
    finishGoalDraft(first, pending.requestId);
    expect(loadGoalDraft(first)).toEqual(next);
    finishGoalDraft(first, next.requestId);
    expect(loadGoalDraft(first).text).toBe("");
  });

  it("忽略无法解析、过长或无请求编号的缓存", () => {
    const draft = loadGoalDraft(first);
    for (const invalid of ["broken", "null", JSON.stringify({text:"a"}),
      JSON.stringify({...draft, text: "x".repeat(2001)})]) {
      sessionStorage.setItem(first, invalid);
      expect(loadGoalDraft(first).text).toBe("");
    }
  });
});

describe("目标与普通聊天分离", () => {
  it("仅发送明确目标，回查和本地停止都使用原任务 ID", async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
    vi.stubGlobal("fetch", fetcher);
    await goalApi.start("same-id", "核对条件");
    await goalApi.start("next-id", "查验样本", "original");
    await goalApi.refresh("goal-1");
    await goalApi.stop("goal-1", 3);
    expect(fetcher.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(String(init.body))])).toEqual([
      ["/api/monitor/chats/goals", "POST", {requestId:"same-id",goal:"核对条件"}],
      ["/api/monitor/chats/goals", "POST", {requestId:"next-id",goal:"查验样本",chatId:"original"}],
      ["/api/monitor/chats/goals/goal-1/refresh", "POST", {}],
      ["/api/monitor/chats/goals/goal-1/stop", "POST", {version:3}],
    ]);
  });

  it("只读列表按发起会话过滤和翻页，不回查上游", async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({items:[]}));
    vi.stubGlobal("fetch", fetcher);
    await goalApi.list({attention: true});
    await goalApi.list({chatId: "origin", before: "old"});
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "/api/monitor/chats/tasks?kind=goal&status=attention",
      "/api/monitor/chats/tasks?kind=goal&chatId=origin&before=old",
    ]);
    expect(fetcher.mock.calls.every(([, init]) => (init.method ?? "GET") === "GET")).toBe(true);
  });
});

describe("聊天草稿与重试", () => {
  const key = "workspace:alice:input:abc";
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (name: string) => store.get(name) ?? null,
      setItem: (name: string, value: string) => store.set(name, value),
      removeItem: (name: string) => store.delete(name),
    });
  });

  it("切换会话再回来重试时复用原请求，新的查询不受迟到回复影响", () => {
    saveDraft(key, "查告警");
    const request = beginMessage(key, "查告警", false);
    expect(beginMessage(key, "查告警", false)).toBe(request);
    const query = beginMessage(key, "查告警", true);
    expect(query).not.toBe(request);
    expect(finishMessage(key, request, "查告警")).toBe(false);
    expect(readDraft(key)).toBe("查告警");
    expect(finishMessage(key, query, "查告警")).toBe(true);
    expect(readDraft(key)).toBe("");
  });

  it("新草稿不会被旧请求清空", () => {
    saveDraft(key, "原消息");
    const request = beginMessage(key, "原消息", false);
    saveDraft(key, "新消息");
    finishMessage(key, request, "原消息");
    expect(readDraft(key)).toBe("新消息");
  });
});
