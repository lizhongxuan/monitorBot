// Local, read-only diagnostic client. Does not initialize the app or the personal profile.
import { show } from "./trace-display.mjs";
import { Client } from "pg";
import { createInterface } from "node:readline/promises";
import { localScope } from "../server/monitor/personal.ts";
import { ScopedTransaction } from "../server/monitor/store/database.ts";
import { checkAppRole } from "../server/monitor/store/app-role.ts";
import { inspect } from "../server/monitor/trace/index.ts";
import { TraceError, uuid } from "../server/monitor/trace/base.ts";

const usage = `本机执行记录    npm run -s trace -- <命令> [选项]

  recent           最近对话、任务（含定时安排）、采集器与采集回执
  recent --issues  只列出失败、结果未确认的对话与任务、采集失败记录
  recent --find    从标准输入读取原话、回复或名称片段，不输出正文
  turn [序号或ID]  从一轮对话追到任务，省略编号时查最新一轮
  task ID          从任务追到对话、执行、验收和回执
  rule ID          查看规则绑定的采集器、任务和异常
  collector ID     查看采集器、规则、历史和来源记录
  poll ID          查一次采集及后续处理，接受回执、采集或作业 ID
  source ID        追踪一条来源记录的判定、异常和通知
  routine [ID]     从绑定的本机助手读取原生计划和最近运行状态

  --json           结构化输出，时间为 ISO 8601
  --limit N        每组最多 N 条，默认 recent 为 5，详情为 100，最多 1000
  --offset N       每组跳过较新的 N 条，定位的主记录不变`;

function fail(message) { throw new TraceError(message); }
async function parse(args) {
  const positional=[];
  let limit, offset=0, json=false, issues=false, find;
  for (let i=0;i<args.length;i++) {
    const arg=args[i];
    if (arg==="--json") json=true;
    else if (arg==="--issues") issues=true;
    else if (arg==="--find") find=true;
    else if (arg==="--limit") limit=Number(args[++i]);
    else if (arg==="--offset") offset=Number(args[++i]);
    else positional.push(arg);
  }
  const [mode="recent",id]=positional;
  if (!["recent","turn","task","rule","collector","poll","source","routine"].includes(mode) || positional.length>2 ||
      ((find || issues) && mode!=="recent") || (id && mode==="recent") || (!id && !["recent","turn","routine"].includes(mode)) ||
      (id && !(uuid.test(id) || (mode==="turn" && /^\d{1,19}$/.test(id)) || (mode==="routine" && /^[\w-]{1,160}$/.test(id)))))
    fail("命令或编号无效。运行 npm run -s trace -- --help 查看用法。");
  limit??=mode==="recent"?5:100;
  if (!Number.isSafeInteger(limit) || limit<1 || limit>1000 || !Number.isSafeInteger(offset) || offset<0) fail("请核对分页参数。");
  if (find) {
    const input=createInterface({input:process.stdin,output:process.stderr});
    if (process.stdin.isTTY) process.stderr.write("输入要查找的片段，按回车查询  ");
    find=(await input[Symbol.asyncIterator]().next()).value?.trim();
    input.close();
    if (!find || find.length>500 || find.includes("\0")) fail("请输入 1 至 500 个字符。");
  }
  return {mode,id,find,limit,offset,json,issues};
}

function local(url,protocols) {
  const parsed=URL.parse(url);
  if (!parsed || !protocols.includes(parsed.protocol) || !["127.0.0.1","[::1]","localhost"].includes(parsed.hostname) ||
      parsed.search || parsed.hash) fail("只支持本机回环地址，请核对连接配置。");
  return parsed;
}

async function routineData(origin,bot,{id,limit,offset}) {
  const {native}=await import("../server/routes/monitor/native-bots.ts");
  const {routineList}=await import("../server/routes/monitor/bot-hub.ts");
  const {routineOutcomes}=await import("../server/routes/monitor/routine-outcome.ts");
  const data=await native(origin,"routines");
  const plans=routineList(data,bot).filter(p=>!id || p.id===id);
  if (id && !plans.length) fail("未找到可见的本机计划。");
  const routines=plans.map(p=>({id:p.id,enabled:p.enabled,held:p.held,next_at:p.next && new Date(p.next)}));
  const runs=plans.flatMap(p=>routineOutcomes(data.runs.filter(r=>!r.groupId && r.botId===bot &&
    p.id===r.routineId && Number.isFinite(r.scheduledFor))))
    .sort((a,b)=>b.run.scheduledFor-a.run.scheduledFor)
    .map(({run:r,code,cause,count,label})=>({routine_id:r.routineId,scheduled_for:new Date(r.scheduledFor),started_at:r.startedAt && new Date(r.startedAt),
      finished_at:r.finishedAt && new Date(r.finishedAt),status:r.status,has_error:!!r.error,
      error_code:code,cause,missed_count:count,issue:label}));
  const sections={routines:id?routines:routines.slice(offset,offset+limit),runs:runs.slice(offset,offset+limit)};
  return {mode:"routine",sections,notes:["仅显示本机助手仍保留的运行记录。"],truncated:[
    ...(!id && routines.length>offset+limit?["routines"]:[]),...(runs.length>offset+limit?["runs"]:[])]};
}

async function read(options) {
  const env=process.env;
  if ((env.LOCAL_FIXTURE_AUTH && !["0","false"].includes(env.LOCAL_FIXTURE_AUTH)) || env.MONITOR_OIDC_ISSUER ||
      !["local","previous-demo"].includes(env.MONITOR_LOCAL_PROFILE||"local")) fail("仅支持本机个人模式。");
  const url=local(env.DATABASE_URL,["postgres:","postgresql:"]);
  const scope=localScope(env.MONITOR_LOCAL_PROFILE||"local");
  const db=new Client({connectionString:url.href,application_name:"monitorbot-trace",connectionTimeoutMillis:3000});
  let bot,origin;
  try {
    await db.connect();
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.query("SET LOCAL statement_timeout='5s'");
    await checkAppRole(db,{require:true});
    const keys=[scope.organizationId,scope.projectId,scope.userId];
    await db.query("SELECT set_config('app.org',$1,true),set_config('app.project',$2,true),set_config('app.user',$3,true)",keys);
    const members=await db.query("SELECT user_id FROM project_memberships WHERE organization_id=$1 AND project_id=$2 AND status='ACTIVE' LIMIT 2",keys.slice(0,2));
    if (members.rowCount!==1 || members.rows[0].user_id!==scope.userId) fail("当前个人资料与本机数据库不匹配，或项目含多个成员。");
    if (options.mode!=="routine") return await inspect(new ScopedTransaction(db,scope),options);
    origin=local(env.MONITOR_TASKS_BASE_URL,["http:"]).origin;
    bot=(await db.query(`SELECT bot_id FROM monitor_native_bots b JOIN monitor_assistant_profiles p
      USING (organization_id,project_id,user_id) WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
      AND b.origin=$4 AND b.bot_id=p.main_bot_id`,[...keys,origin])).rows[0]?.bot_id;
    if (!bot) fail("当前成员没有绑定这个本机助手。");
  } finally {
    await db.query("ROLLBACK").catch(()=>{});
    await db.end();
  }
  return routineData(origin,bot,options);
}

try {
  if (process.argv.includes("--help")) console.log(usage);
  else { const options=await parse(process.argv.slice(2)); show(await read(options),options); }
} catch (e) {
  const code=/^[A-Z0-9_]{1,32}$/.test(e?.code)?e.code:"";
  console.error(e instanceof TraceError?e.message:"读取失败。请检查本机服务、应用账号与数据库版本。 "+code);
  process.exitCode=1;
}
