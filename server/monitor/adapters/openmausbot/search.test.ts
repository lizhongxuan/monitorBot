import { policyInstruction } from "../../assistant-policy.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../config.ts";
import { isWebSearch } from "../../../../web/monitor/src/web-search.ts";
import { searchWeb } from "./search.ts";

const config = { origin: "http://127.0.0.1:34567", botId: "search-only" };
const toolScope = { allow: ["open", "read", "snapshot"].map(op => "mcp:browser:agent_browser_" + op) };
const guest = { id: config.botId, computer: "browser", browser: true, browserProfile: "guest", approvalMode: "ask", toolScope };
const url = "https://example.org/story";
const open = { requestType: "permission", tool: "mcp__browser__agent_browser_open", requestId: "single", subtitle: JSON.stringify({ url }) };
const success = [
  { kind: "activity", tool: { name: "browser_agent_browser_open", ok: true, input: open.subtitle } },
  { kind: "activity", tool: { name: "browser_agent_browser_read", ok: true, output: "文章" } },
  { kind: "text", role: "bot", text: "文章 " + url },
];
function simulate(...results: unknown[]) {
  const calls: { path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    calls.push({ path: path.slice(config.origin.length), body: init.body && JSON.parse(String(init.body)) });
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    return Response.json(results.shift());
  });
  return calls;
}
const start = [{ bots: [guest] }, { task: { threadId: "unique" } }, { now: 1 }, {}];
afterEach(() => vi.unstubAllGlobals());
describe("local browser search", () => {
  it("recognizes public search intent without hijacking ordinary project requests", () => {
    for (const q of ["你能搜索今天有什么新闻吗？", "请联网搜索并附上来源链接：TypeScript", "查今天科技新闻", "最近有哪些要闻"]) expect(isWebSearch(q), q).toBe(true);
    for (const q of ["搜索项目告警", "翻译今天有什么新闻", "新闻是什么", "查长任务", "你是谁"]) expect(isWebSearch(q), q).toBe(false);
  });

  it("requires paired loopback settings and a separate Bot", () => {
    const env = { NODE_ENV: "test", DATABASE_URL: "mock", LOCAL_FIXTURE_AUTH: "true", MONITOR_SEARCH_BASE_URL: config.origin, MONITOR_SEARCH_BOT_ID: config.botId };
    expect(loadConfig(env).localSearch).toEqual(config);
    expect(loadConfig({...env,LOCAL_FIXTURE_AUTH:"false",NODE_ENV:"production"}).localSearch).toEqual(config);
    for (const overrides of [{ MONITOR_SEARCH_BOT_ID: "" }, { MONITOR_SEARCH_BASE_URL: "http://example.org" },
      { MONITOR_SEARCH_BASE_URL: "http://u:p@127.0.0.1" }, { OPENMAUSBOT_BOT_ID: config.botId }]) {
      expect(() => loadConfig({ ...env, ...overrides })).toThrow("Local search");
    }
  });

  it("refuses a changed profile or extra permissions before creating a task", async () => {
    for (const changed of [{ browserProfile: "personal" }, { approvalMode: "full" }, { toolScope: { allow: [...toolScope.allow, "shell"] } }]) {
      const calls = simulate({ bots: [{ ...guest, ...changed }] });
      expect((await searchWeb(config, "今天的新闻", "id")).status).toBe("FAILED");
      expect(calls).toHaveLength(1);
    }
  });

  it("uses a fresh task, only approves the specific guest call and checks link evidence", async () => {
    const calls = simulate(...start, {state:"needs-input"}, {messages:[{card:open}]}, {},
      {state:"needs-input"}, {messages:[{card:{...open,tool:"mcp__browser__agent_browser_read",subtitle:"This tool has no arguments.", requestId:"read"}}]}, {},
      {state:"completed"}, {messages: success});
    const result = await searchWeb(config, "今天的新闻", "id");
    expect(result).toEqual({status:"READY", answer:"文章 " + url});
    expect(calls[3]?.body).toEqual({threadId:"unique", text:policyInstruction("worker")+"今天的新闻", sendId:"id",answer:"never"});
    expect(calls[9]?.body).toEqual({requestId:"read",behavior:"allow"});
    expect(calls[6]).toEqual({path:"/api/threads/unique/respond",body:{requestId:"single",behavior:"allow"}});
  });

  it("interrupts requests for local pages without approving access", async () => {
    const calls = simulate(...start, {state:"needs-input"}, {messages:[{card:{...open, subtitle:'{"url":"https://127.0.0.1/"}'}}]},
      {messageId:"m",phase:"waiting",activeLeafId:"ask",activeTurnId:"turn",executionId:"exec"},{ok:true,outcome:"stopped"});
    expect((await searchWeb(config, "今天的新闻", "search-test-turn-id")).status).toBe("FAILED");
    expect(calls.at(-1)).toMatchObject({path:"/api/bots/search-only/requests/search-test-turn-id/interrupt",
      body:{threadId:"unique",messageId:"m",expectedTurnId:"turn",expectedActiveLeafId:"ask",expectedExecutionId:"exec"}});
    expect(calls.some(c => c.path.endsWith("/respond"))).toBe(false);
  });

  it("does not publish unsupported model links", async () => {
    simulate(...start,{state:"completed"},{messages:[...success,{role:"bot",kind:"text",text:"https://example.org/other"}]});
    expect((await searchWeb(config, "今天的新闻", "id")).status).toBe("FAILED");
  });
});
