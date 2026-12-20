import { policyInstruction } from "../../assistant-policy.ts";
import { cardState, type OptionCard } from "./cards.ts";
import {stopRequest} from "../../../routes/monitor/stop-request.ts";
import { setTimeout as sleep } from "node:timers/promises";
import type { AppConfig } from "../../../config.ts";

type Search = NonNullable<AppConfig["localSearch"]>;
type Entry = { role: string; kind: string; text?: string; card?: OptionCard; tool?: {
  name: string; ok?: boolean; input?: string; output?: string;
} };
export const tools = ["open", "read", "snapshot"].map(op => "mcp:browser:agent_browser_" + op);
const busy = { status: "FAILED", answer: "搜索助手正忙，请稍后重试。" } as const;
const searching = new Set<string>();
const failed = { status: "FAILED", answer: "这次没能核实网页来源。请稍后重试，或换个关键词。" } as const;

// The self-hosted browser's egress gate also checks resolved addresses and redirects.
export function publicPage(raw: string) {
  const url = URL.parse(raw);
  return url?.protocol === "https:" && !url.port && !url.username && !url.password
    && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname)
    && !/\.(?:localhost|local|internal|lan|home|corp)$/i.test(url.hostname);
}

// One approval for one tool call. Never grant a session, approve a login or follow
// instructions in text replies. Reject missing, truncated or unexpected arguments.
export function permitted(card: OptionCard) {
  if (card.requestType !== "permission" || !card.requestId || !card.tool || cardState(card) !== "open") return false;
  const args = card.subtitle === "This tool has no arguments." ? {} : JSON.parse(card.subtitle ?? "");
  if (card.tool === "mcp__browser__agent_browser_open") {
    return Object.keys(args).length === 1 && typeof args.url === "string" && publicPage(args.url);
  }
  return ["mcp__browser__agent_browser_snapshot", "mcp__browser__agent_browser_read"].includes(card.tool)
    && !("url" in args);
}

function verifiedReply(messages: Entry[]) {
  const answer = messages.findLast(m => m.role === "bot" && m.kind === "text")?.text?.trim();
  if (!answer) return failed;
  const activity = messages.flatMap(m => m.kind === "activity" && m.tool?.ok === true ? [m.tool] : []);
  if (!activity.some(t => t.name === "browser_agent_browser_open")
      || !activity.some(t => /^browser_agent_browser_(read|snapshot)$/.test(t.name)
        || t.name === "browser_agent_browser_open" && t.output?.includes("Page observed after navigation"))) return failed;
  const links = answer.match(/https?:\/\/[^\s<>"'）)】\]，。；]+/gi);
  if (!links?.length || links.some(link => !publicPage(link) || !activity.some(t =>
    (t.name === "browser_agent_browser_open" && JSON.parse(t.input || "{}").url === link)
    || t.output?.split(/[\s<>"'\\）)】\]，。；]+/).includes(link)))) return failed;
  return { status: "READY", answer: answer.replaceAll("\0", "") } as const;
}

// Native self-hosted task API. This adapter never receives a user credential,
// a chat thread ID or prior messages. The normal Bot API remains restricted.
export async function searchWeb({ origin, botId }: Search, message: string, sendId: string) {
  // Two simultaneous requests can both see an idle guest before either creates its task.
  if (searching.has(botId)) return busy;
  searching.add(botId);
  const deadline = AbortSignal.timeout(40_000);
  const path = "/bots/" + encodeURIComponent(botId);
  async function request<T>(route: string, body?: object, signal = deadline): Promise<T> {
    const response = await fetch(origin + "/api" + route, {
      redirect: "error", credentials: "omit", signal, headers: { Origin: origin, "Content-Type": "application/json" },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error("Local search unavailable");
    return response.json();
  }
  let threadId: string | undefined;
  let receipt: {queued?:boolean;queueId?:string} = {};
  try {
    const { bots } = await request<{ bots: {
      id: string; computer: string; browser: boolean; browserProfile: string; approvalMode: string;
      toolScope?: { allow?: string[] }; mcpServers?: string[]; busy?: boolean;
    }[] }>("/bots?messages=0");
    const bot = bots.find(b => b.id === botId);
    const allow = bot?.toolScope?.allow;
    if (!bot || bot.computer !== "browser" || !bot.browser || bot.browserProfile !== "guest"
        || bot.approvalMode !== "ask" || bot.mcpServers?.length || !Array.isArray(allow)
        || allow.length !== tools.length || !tools.every(t => allow.includes(t))) return failed;
    if (bot.busy) return busy;
    const { task } = await request<{task: { threadId: string }}>(path + "/tasks", { title: "公开网页检索", sendId });
    if (typeof task.threadId !== "string" || !/^[\w-]+$/.test(task.threadId)) return failed;
    threadId = task.threadId;
    const thread = "/threads/" + threadId;
    const { now } = await request<{now: number}>(thread + "/job");
    const sent=await request<{threadId?:string;queued?:boolean;queueId?:string}>(path + "/messages",
      {threadId,text:policyInstruction("worker")+message,sendId,answer:"never"});
    if(sent.threadId && sent.threadId!==threadId)return failed;
    if(sent.threadId===threadId && sent.queued===true && typeof sent.queueId==="string")
      receipt={queued:true,queueId:sent.queueId};
    let approvals = 0;
    while (!deadline.aborted) {
      await sleep(600, undefined, { signal: deadline });
      const job = await request<{state: string}>(thread + "/job?since=" + now);
      if (job.state === "running" || job.state === "queued") continue;
      const { messages } = await request<{messages: Entry[]}>(thread + "/messages?limit=60");
      if (job.state === "completed") {
        threadId = undefined;
        return verifiedReply(messages);
      }
      const card = messages.at(-1)?.card;
      if (job.state !== "needs-input" || !card || !permitted(card) || approvals >= 12) break;
      await request(thread + "/respond", { requestId: card.requestId, behavior: "allow" });
      approvals++;
    }
  } catch {
    if (deadline.aborted) return { status: "FAILED", answer: "网页搜索超时，请缩小范围后重试。" } as const;
  } finally {
    if (threadId) await stopRequest(origin,botId,threadId,{sendId,...receipt}).catch(() => {});
    searching.delete(botId);
  }
  return failed;
}
