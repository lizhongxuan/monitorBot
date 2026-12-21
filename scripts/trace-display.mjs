// Human output is a projection of the same rows as --json. No interpretation of free text.
const labels={watch_requests:"对话关联需求",watch_rules:"对话关联规则",turn:"对话",turns:"最近对话",batch:"合并输入",routing:"路由",tasks:"任务",origins:"关联对话",local:"本机交付",
  transitions:"状态变化",commands:"控制命令",plans:"规划",executions:"子 Bot",context:"上下文交接",permissions:"授权",tools:"工具",
  checks:"验收",reports:"报告",results:"任务版本",reminders:"应用内提醒",rules:"规则",rule:"规则",requests:"监控需求",audit:"操作",jobs:"后台作业",job:"后台作业",
  collectors:"采集器",collector:"采集器",polls:"采集记录",poll:"采集结果",sources:"来源记录",source:"来源记录",evaluation:"处理作业",
  operations:"处理结果",model:"模型调用",events:"异常",verdicts:"判定",tickets:"工单",notifications:"通知",routines:"本机计划",runs:"计划执行"};
const timeFormat=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",dateStyle:"short",timeStyle:"medium"});
const time=v=>v && Number.isFinite(Date.parse(v))?timeFormat.format(new Date(v)):"—";
const clean=v=>String(v).replace(/[\p{Cc}\p{Cf}]/gu,"");
const verdict={review_rejected:"复核未通过",bad_field:"字段无效",extra_field:"多余字段",unknown_action:"未知操作",not_json:"格式错误",ok:"通过"};
const line=(...parts)=>parts.filter(p=>p!==undefined && p!==null && p!==false && p!=="").join("  ");

function summary(section,r) {
  if (section==="runs") return line(r.status,r.missed_count && "跳过 "+r.missed_count+" 次",r.issue,r.routine_id);
  if (r.seq && ["turn","turns","origins","batch"].includes(section)) return line("第 "+r.seq+" 轮",r.action??r.status,
    r.verdicts?.map(code=>verdict[code]??code).join(" → "),r.start_issue,r.lookup_failed && "查询失败",r.elapsed_ms+" ms",r.task_id);
  if (section==="tasks") return line(r.watching?"监控中":r.status,r.id??r.task_id,r.daily_beijing && "每天 "+r.daily_beijing,
    r.watching && r.next_at && "下次 "+time(r.next_at),r.daily_beijing && r.active_slots!=null && "有效排期 "+r.active_slots,
    r.last_ok===false && "上次执行失败",r.acceptance && "验收 "+r.acceptance);
  if (section==="polls" || section==="poll") return line(r.outcome,r.error_code,r.failure_kind,r.http_status && "HTTP "+r.http_status,
    r.retry_at && "下次重试 "+time(r.retry_at),"读取 "+r.read,"新增 "+r.emitted,r.id);
  if (section==="audit" || section==="routing") return line(r.action,r.decision,r.outcome,r.summary_status,
    r.failure_kind,r.http_status && "HTTP "+r.http_status,r.retry_at && "下次重试 "+time(r.retry_at),
    r.token_cap && "用量 "+r.tokens_used+"/"+r.token_cap,r.previous_time && r.previous_time+" →",
    r.daily_beijing,r.runs && "第 "+r.runs+" 次",r.reminder_inserted===false && "无新增提醒",r.paused===true && "已暂停",r.due && "计划 "+time(r.due),r.revision && "版本 "+r.revision);
  if (section==="jobs" || section==="evaluation" || section==="job") return line(r.kind,r.closed_unclaimed?"未领取，已关闭":r.status,
    r.error_code,r.attempts>0 && "领取 "+r.attempts+" 次",r.available_at && "排期 "+time(r.available_at),r.id);
  return line(r.tool??r.kind??r.purpose??r.operation_type,r.from_status && r.from_status+" →",r.to_status??r.status??r.state??r.receipt_state,
    r.verdict??r.outcome,r.revision && "版本 "+r.revision,r.acceptance && "验收 "+r.acceptance,r.error_code,r.has_error && "有错误",r.effect,r.attempt!=null && "尝试 "+r.attempt,
    r.ms!=null && r.ms+" ms",r.duration_ms!=null && r.duration_ms+" ms",r.result_status,
    r.result_at && "返回 "+time(r.result_at),r.shown_at && "展示 "+time(r.shown_at),r.sent_at && "发出 "+time(r.sent_at),
    r.enabled!=null && (r.held?"挂起":r.enabled?"启用":"暂停"),r.next_at && "下次 "+time(r.next_at),
    r.id??r.rule_id??r.routine_id,r.collector_id && "采集器 "+r.collector_id,r.source_event_id && "来源 "+r.source_event_id);
}

export function show(result,options) {
  if (options.json) return console.log(JSON.stringify({version:1,...result},null,2));
  const sections=result.sections;
  const multiple=sections.tasks?.length>1;
  const rows=Object.entries(sections).flatMap(([name,items])=>items.map(r=>{
    const at=r.occurred_at??r.at??r.checked_at??r.received_at??r.assembled_at??r.requested_at??r.started_at??
      r.first_seen_at??r.opened_at??r.scheduled_for??r.updated_at??r.created_at;
    return {name,r,at,text:clean(line(time(at),labels[name],multiple && r.task_id && !r.seq && name!=="tasks" && r.task_id.slice(0,8),summary(name,r)))};
  }));
  console.log("北京时间 · 各条显示记录时间或最后更新时间");
  for (const note of result.notes) console.log("· "+note);
  if (!rows.length) console.log("没有匹配记录。");
  if (["turn","task","poll","source"].includes(result.mode)) {
    const snapshots=["turn","tasks","poll","source","job"];
    for (const item of rows.filter(i=>snapshots.includes(i.name))) console.log(item.text);
    const events=rows.filter(i=>!snapshots.includes(i.name) && !(["origins","batch"].includes(i.name) && i.r.id===sections.turn?.[0].id));
    if (events.length) console.log("\n关联记录 · 从早到晚");
    for (const item of events.sort((a,b)=>new Date(a.at)-new Date(b.at))) console.log(item.text);
  } else {
    for (const item of rows) console.log(item.text);
  }
  if (result.truncated.length) console.log("· "+result.truncated.map(k=>labels[k]).join("、")+" 还有记录，用 --offset "+(options.offset+options.limit)+" 继续查看。");
}
