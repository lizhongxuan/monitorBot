import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ChatSummary, StartGoalBody } from "../../../web/monitor/src/chat-contract.ts";
import type { AppConfig } from "../../config.ts";
import type { Actor } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { appendAudit, requestActor, requestDigest, storeScope } from "./shared.ts";
import { taskPage } from "./chat-lookups.ts";

interface Dependencies {
  config: AppConfig;
  database: MonitorDatabase;
  checkBot(config: AppConfig, previous?: string | null): string;
  reserve(tx: StoreTransaction, config: AppConfig, bot: string): Promise<void>;
  exchange(config: AppConfig, input: { message?: string; thread: string | null }): Promise<{
    status: ChatSummary["status"]; answer: string | null; thread?: string;
  }>;
}
interface Call { id: string; revision: number; thread: string | null; message?: string }
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const params = {type: "object", required: ["id"], properties: {id: {type: "string", format: "uuid"}}};
const url = "/api/monitor/chats/goals";
const LEGACY_READ_ONLY = "这是旧版助手的任务，只读。要继续，请回到主会话交代。";
const instruction = [
  "仅依据以下目标文字做一次核验，禁止使用工具、访问外部数据或执行操作。",
  "先给结论，再列可复算的依据。证据不够时指出具体缺口，不编造事实。",
  "涉及时间窗口时写明起止、跨度和次数，区分存在一个符合条件的窗口与所有窗口都符合。",
  "用简短的纯文本作答，不使用 Markdown。", "",
].join("\n");
const configVersion = (binding: string) => requestDigest({ binding, instruction }).slice(0, 16);
const owner = (actor: Actor) => [actor.organizationId, actor.projectId, actor.userId];
function reject(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), {statusCode});
}

async function start(tx: StoreTransaction, actor: Actor, deps: Dependencies, body: StartGoalBody): Promise<Call | string> {
  const target = body.goal.trim();
  if (!target || target.includes("\0")) reject(400, "请填写需要核验的目标。");
  const digest = requestDigest({kind:"goal", ...body});
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest([...owner(actor), body.requestId])]);
  const previous = (await tx.query<{id: string; request_digest: string}>(
    `SELECT id,request_digest FROM monitor_chat_turns WHERE ${scoped} AND request_id=$4`,
    [...owner(actor),body.requestId])).rows[0];
  if (previous) {
    if (previous.request_digest !== digest) reject(409, "该请求编号已用于其他内容。");
    return previous.id;
  }
  const chatId = body.chatId ?? randomUUID();
  let binding: string;
  if (body.chatId) {
    const row = (await tx.query<{bot_id:string|null}>(
      `SELECT bot_id FROM monitor_chats WHERE ${scoped} AND id=$4 FOR UPDATE`, [...owner(actor),chatId])).rows[0];
    if (!row) reject(404, "对话不存在或不可见。");
    binding = deps.checkBot(deps.config, row.bot_id);
    await tx.query(`UPDATE monitor_chats SET bot_id=$5,updated_at=clock_timestamp()
      WHERE ${scoped} AND id=$4`, [...owner(actor),chatId,binding]);
  } else {
    binding = deps.checkBot(deps.config);
    await tx.query(`INSERT INTO monitor_chats(organization_id,project_id,user_id,id,title,bot_id)
      VALUES ($1,$2,$3,$4,left($5,48),$6)`, [...owner(actor),chatId,"目标核验 · "+target,binding]);
  }
  await deps.reserve(tx, deps.config, binding);
  const id = randomUUID();
  const version = configVersion(binding);
  // The launch turn is a local receipt. The goal's private thread must never
  // replace the source conversation's thread or block ordinary messages.
  await tx.query(`INSERT INTO monitor_chat_turns
    (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer,refs)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'READY','已登记一次目标核验，可查看任务进度与结果。',$9)`,
    [...owner(actor),chatId,id,body.requestId,digest,"目标核验 · "+target,
      JSON.stringify([{kind:"task",id,title:"目标核验 · "+[...target].slice(0,64).join("")}])]);
  await tx.query(`INSERT INTO monitor_goal_runs
    (organization_id,project_id,user_id,id,chat_id,target,bot_binding,bot_id,config_version)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [...owner(actor),id,chatId,target,binding,deps.config.openMausBotBotId,version]);
  await appendAudit(tx, actor, {action:"goal.start",objectType:"goal",objectId:id,outcome:"ALLOWED",
    details:{chatId,configVersion:version}});
  return {id,revision:1,thread:null,message:instruction+target};
}

async function run(actor: Actor, deps: Dependencies, call: Call) {
  const result = await deps.exchange(deps.config,call);
  const status = result.status === "READY" ? "DONE" : result.status === "WORKING" ? "RUNNING" : result.status;
  await deps.database.transaction(storeScope(actor), async tx => {
    // Independent receipt CAS: a concurrent local stop may never erase the
    // upstream thread, or be overwritten by an already in-flight reply.
    const updated = await tx.query(`UPDATE monitor_goal_runs SET upstream_status=$6,
        thread_id=COALESCE(thread_id,$7),answer=$8,revision=revision+1,updated_at=clock_timestamp()
      WHERE ${scoped} AND id=$4 AND revision=$5`,
      [...owner(actor),call.id,call.revision,status,result.thread,result.answer]);
    if (updated.rowCount) await appendAudit(tx, actor, {action:call.message ? "goal.submit" : "goal.inspect",
      objectType:"goal",objectId:call.id,outcome:status === "FAILED" || status === "SUBMIT_UNKNOWN" ? "FAILED" : "SUCCEEDED",
      details:{status}});
  });
}

export function registerGoalRoutes(app: FastifyInstance, deps: Dependencies) {
  async function detail(actor: Actor, id: string) {
    const page = await deps.database.transaction(storeScope(actor), tx =>
      taskPage(tx,undefined,id,undefined,false,false,{kind:"goal"}));
    return page.items[0] ?? reject(404, "任务不存在或不可见。");
  }

  app.post<{Body:StartGoalBody}>(url, {
    schema:{body:{type:"object",additionalProperties:false,required:["goal","requestId"],properties:{
      goal:{type:"string",minLength:1,maxLength:2000},chatId:{type:"string",format:"uuid"},
      requestId:{type:"string",minLength:8,maxLength:200,pattern:"^[a-zA-Z0-9_.:-]+$"},
    }}},
  }, async request => {
    const actor = requestActor(request);
    const call = await deps.database.transaction(storeScope(actor), tx => start(tx,actor,deps,request.body));
    if (typeof call === "string") return detail(actor,call);
    await run(actor,deps,call);
    return detail(actor,call.id);
  });

  app.post<{Params:{id:string}}>(url+"/:id/refresh", {schema:{params}}, async request => {
    const actor = requestActor(request);
    const {id} = request.params;
    const call = await deps.database.transaction(storeScope(actor), async tx => {
      const row = (await tx.query<{thread:string|null; revision:number; binding:string; config:string; status:string; legacy:boolean}>(
        `SELECT thread_id AS thread,revision,bot_binding AS binding,config_version AS config,upstream_status AS status,
            legacy_at IS NOT NULL AS legacy
          FROM monitor_goal_runs WHERE ${scoped} AND id=$4`,[...owner(actor),id])).rows[0];
      if (!row) reject(404, "任务不存在或不可见。");
      // PA-18 (045): an old assistant's task is a read-only record; it never polls or drives the old Bot.
      if (row.legacy) reject(403, LEGACY_READ_ONLY);
      if (!row.thread || !["RUNNING","WAITING_APPROVAL","SUBMIT_UNKNOWN"].includes(row.status)) return;
      const binding = deps.checkBot(deps.config,row.binding);
      if (configVersion(binding) !== row.config) reject(409,"核验配置已变化，请核对原任务。");
      await deps.reserve(tx,deps.config,"inspect:" + binding);
      return {id,thread:row.thread,revision:row.revision};
    });
    if (call) await run(actor,deps,call);
    return detail(actor,id);
  });

  app.post<{Params:{id:string};Body:{version:number}}>(url+"/:id/stop", {
    schema:{params,body:{type:"object",additionalProperties:false,required:["version"],
      properties:{version:{type:"integer",minimum:1}}}},
  }, async request => {
    const actor = requestActor(request);
    const {id} = request.params;
    await deps.database.transaction(storeScope(actor), async tx => {
      const row = (await tx.query<{revision:number;stopped_at:Date|null;upstream_status:string;legacy:boolean}>(
        `SELECT revision,stopped_at,upstream_status,legacy_at IS NOT NULL AS legacy FROM monitor_goal_runs WHERE ${scoped} AND id=$4 FOR UPDATE`,
        [...owner(actor),id])).rows[0];
      if (!row) reject(404,"任务不存在或不可见。");
      if (row.legacy) reject(403, LEGACY_READ_ONLY);
      if (row.stopped_at) return;
      if (row.revision !== request.body.version || ["DONE","FAILED"].includes(row.upstream_status)) {
        reject(409,"任务状态已变化，请刷新后核对。");
      }
      await tx.query(`UPDATE monitor_goal_runs SET stopped_at=clock_timestamp()
        WHERE ${scoped} AND id=$4`,[...owner(actor),id]);
      await appendAudit(tx,actor,{action:"goal.stop",objectType:"goal",objectId:id,outcome:"SUCCEEDED",
        details:{upstreamStatus:row.upstream_status}});
    });
    return detail(actor,id);
  });
}
