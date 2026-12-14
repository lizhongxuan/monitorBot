import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { Actor } from "../../monitor/domain.ts";
import { fixtureIdentities } from "../../monitor/auth.ts";
import { errorBody, requestActor } from "./shared.ts";
import type { BotTask, TaskActivity } from "../../../web/monitor/src/bot-task.ts";

interface Task {
  threadId: string; title?: string; activity?: string; busy?: boolean;
  createdAt: number; updatedAt: number;
}
interface Line {
  id: string; at: number; kind: string; role: string;
  turnTerminal?: boolean; turnSucceeded?: boolean;
  tool?: { name?: string; ok?: boolean };
}
const validId = /^[\w-]{1,128}$/;

// Native single-user data has no tenant labels. Never give an arbitrary app
// identity access to it, even if a client supplies a valid upstream thread id.
function enabled(config: AppConfig, actor: Actor) {
  return config.nodeEnv !== "production" && config.localFixtureAuth && config.localTaskOrigin &&
    actor.authMode === "fixture" && actor.roles.includes("super_admin") &&
    fixtureIdentities.some(f => f.id === actor.userId && f.organizationId === actor.organizationId &&
      f.projectId === actor.projectId && f.roles.includes("super_admin"));
}

async function read<T>(origin: string, path: string): Promise<T> {
  const response = await fetch(origin + "/api" + path, {
    method: "GET", headers: { Origin: origin }, signal: AbortSignal.timeout(6000),
    redirect: "error", credentials: "omit",
  });
  if (!response.ok) throw Error("Task read failed");
  return response.json() as Promise<T>;
}

function title(value?: string) {
  const line = value?.split("\n")[0]?.trim();
  if (!line || /(?:sk-|bak_|Bearer\s|password|token|密钥|密码|^\s*[{[])/i.test(line)) return "任务记录";
  return line.slice(0,100);
}
async function catalog(config: AppConfig) {
  const bots = new Map<string,string>();
  if (config.openMausBotBotId) bots.set(config.openMausBotBotId, "监控助手");
  if (config.chatBotId) bots.set(config.chatBotId, "对话助手");
  if (config.localSearch) bots.set(config.localSearch.botId, "搜索助手");
  const pages = await Promise.allSettled([...bots].map(async ([id,bot]) => {
    if (!validId.test(id)) throw Error("Invalid bot");
    const result = await read<{bot:{id:string;tasks:Task[]}}>(config.localTaskOrigin!, "/bots/"+id+"?messages=0");
    if (result.bot.id !== id) throw Error("Bot mismatch");
    return result.bot.tasks.map(t => {
      if (!validId.test(t.threadId) || !Number.isFinite(t.updatedAt) || !Number.isFinite(t.createdAt)) throw Error("Invalid task");
      const task: BotTask = {
        id: createHash("sha256").update(id + ":" + t.threadId).digest("hex"),
        title: title(t.title), bot, createdAt:t.createdAt, updatedAt:t.updatedAt,
        state: t.activity === "waiting-on-you" ? "等待答复" : t.busy || t.activity === "working" ? "执行中" :
          t.activity === "queued" ? "排队中" : t.activity === "idle" ? "空闲" : "状态未知",
      };
      return {task, thread:t.threadId};
    });
  }));
  const rows = pages.flatMap(p => p.status === "fulfilled" ? p.value : []);
  rows.sort((a,b)=>b.task.updatedAt-a.task.updatedAt || a.task.id.localeCompare(b.task.id));
  return { rows, partial: pages.some(p=>p.status === "rejected") };
}

// Only structured, observable activity. Omit raw arguments, tool output,
// reasoning, approval payloads and private conversation bodies.
function activity(line: Line): TaskActivity[] {
  const at = line.at;
  if (!Number.isFinite(at)) return [];
  if (line.kind === "activity" && line.tool) {
    const name = line.tool.name ?? "";
    if (name === "Resuming after a restart") return [{at,label:"重启后恢复执行"}];
    if (name === "stopped: You stopped this.") return [{at,label:"已由用户停止"}];
    return [{ at, label:"调用工具", tool: /^[\w.:-]{1,120}$/.test(name) ? name : "未命名工具",
      result:line.tool.ok === true ? "成功" : line.tool.ok === false ? "失败" : "未返回结果" }];
  }
  if (line.kind === "approval") return [{at,label:"请求授权"}];
  if (line.kind === "options") return [{at,label:"请求确认"}];
  if (line.kind !== "text") return [];
  if (line.role === "user") return [{at,label:"收到请求"}];
  if (line.role !== "bot") return [];
  return [{at, label: line.turnSucceeded === false ? "执行未成功" :
    line.turnTerminal || line.turnSucceeded ? "已返回结果" : "回复进度"}];
}

export function registerBotTasks(routes: FastifyInstance, config: AppConfig) {
  const path = "/api/monitor/chats/bot-tasks";
  routes.get(path, async (request, reply) => {
    if (!enabled(config,requestActor(request))) return {items:[],warning:"当前工作区未接入任务记录"};
    const { rows, partial } = await catalog(config);
    return { items:rows.map(r=>r.task), ...(partial ? {warning:"部分助手暂时无法读取，请刷新重试"} : {}) };
  });
  routes.get<{Params:{id:string};Querystring:{before?:string}}>(path+"/:id", async (request, reply) => {
    const {before} = request.query;
    if (before !== undefined && (typeof before !== "string" || !validId.test(before)))
      return reply.code(400).send(errorBody("BAD_REQUEST","记录位置无效"));
    const missing = () => reply.code(404).send(errorBody("NOT_FOUND","任务不存在或不可见"));
    if (!enabled(config,requestActor(request))) return missing();
    const {rows,partial} = await catalog(config);
    const row = rows.find(r=>r.task.id === request.params.id);
    if (!row && !partial) return missing();
    if (row) try {
      const data = await read<{messages:Line[];hasMore?:boolean}>(config.localTaskOrigin!,
        "/threads/"+row.thread+"/messages?limit=100"+(before ? "&before="+before : ""));
      const cursor = data.messages[0]?.id;
      if (data.hasMore && (!cursor || !validId.test(cursor) || cursor === before)) throw Error("Cursor unavailable");
      return {task:row.task,entries:data.messages.flatMap(activity),...(data.hasMore ? {before:cursor} : {})};
    } catch { /* Keep upstream errors and URLs out of the browser. */ }
    return reply.code(502).send(errorBody("UPSTREAM_UNAVAILABLE","暂时无法读取任务详情，请重试"));
  });
}
