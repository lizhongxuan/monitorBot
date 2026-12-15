import { describe, expect, it } from "vitest";
import { withReplyEvidence, activity, key, runs, scopedLines, type Job, type Assignment, type Source } from "./task-model.ts";
import { goals, schedules } from "./task-receipts.ts";

const source:Source={thread:"a",botId:"bot",task:{id:key("bot","a"),title:"发布检查",bot:"助手",
  kind:"线程",state:"状态未知",summary:"",createdAt:1,updatedAt:90}};
const allowed=new Map([["a",source],["b",{...source,thread:"b"}]]);
const root:Assignment={id:"run",rootId:"run",threadId:"a",botId:"bot",status:"running",startedAt:10};
const child:Assignment={...root,id:"access",parentId:"run",threadId:"b",botName:"权限助手",awaited:true};
const job:Job={threadId:"a",state:"running",roots:["run"],nodes:[root]};
const display=(changes:Partial<Job>)=>runs(source,{...job,...changes},allowed)[0]!;
const entry={kind:"activity",role:"bot",at:15,id:"step",tool:{name:"report.read"}};

describe("read-only task projection",()=>{
  it("preserves original task details, website paths, output and approval results",()=>{
    const input='{"url":"https://example.org/private?q=1"}';
    const tool={name:"Fetch URL",input,step:{activity:"fetch",target:"example.org",detail:"example.org/private?q=1"},
      output:"第一行\n第二行",clipped:true,ok:true};
    expect(activity({...entry,tool})[0]).toMatchObject({label:"获取网页",target:tool.step.detail,input,
      output:tool.output,clipped:true,result:"成功"});
    expect(activity({...entry,kind:"options",card:{requestType:"permission",answered:"deny"}})[0]?.label).toBe("工具请求未获授权");
    expect(activity({...entry,kind:"text",text:"正在检查 /home/user/file"})[0]?.summary).toBe("正在检查 /home/user/file");
  });
  it("does not turn idle, individual tools or terminal replies into a successful job",()=>{
    expect(runs(source,{...job,roots:[],state:"idle",nodes:[]},allowed)).toEqual([]);
    expect(display({state:"idle"}).task.state).toBe("执行中");
    expect(activity({...entry,kind:"text",turnTerminal:true})[0]).not.toHaveProperty("state");
    expect(activity({...entry,tool:{name:"report.read",ok:true}})[0]).not.toHaveProperty("state");
  });
  it("identifies an unsupported Kiro policy without disclosing the provider response",()=>{
    const task=display({state:"failed",nodes:[{...root,status:"failed",outcome:"provider_error",
      result:"Kiro: native tool selection is not supported by this engine. Keep native:* in the selection or choose a supported engine."}]}).task;
    expect(task.state).toBe("失败");
    expect(task.summary).toMatch(/Kiro 不支持当前工具限制/);
    expect(task.summary).not.toContain("native:*");
  });
  const interrupted={...root,status:"failed",outcome:"provider_error",executions:1,finishedAt:20,
    result:"The coordinated turn was interrupted"};
  const request={kind:"text",role:"user",id:"q",via:"api",at:8};
  const reply={kind:"text",role:"bot",id:"r",turnId:"turn",requestMessageId:"q",at:19,
    turnTerminal:true,turnSucceeded:true,text:"private reply"};
  const evidence=[request,reply];
  const failed=display({state:"failed",nodes:[interrupted]});
  it("distinguishes a verified direct reply from a coordinator interruption without exporting the reply",()=>{
    const r=withReplyEvidence(failed,evidence,[interrupted]);
    expect(r.task.state).toBe("已回复");
    expect(r.nodes[0]?.state).toBe("已回复");
    expect(r.warning).toContain("中断");
    expect(JSON.stringify(r)).not.toMatch(/private reply|模型服务返回错误/);
  });
  it("never hides real errors, hidden children, retries or missing or ambiguous reply evidence",()=>{
    const errors=[{...interrupted,result:"actual error"},{...interrupted,outcomeDetail:"提供方拒绝请求"},
      {...interrupted,executions:2},{...interrupted,requestMessageId:"other"}];
    for(const n of errors) {
      const run=display({state:"failed",nodes:[n]});
      expect(withReplyEvidence(run,evidence,[n]).task.state).toBe("失败");
    }
    for(const lines of [[request],[reply],[request,{...reply,turnSucceeded:false}],
      [request,{...reply,turnTerminal:false}],[request,{...reply,requestMessageId:"other"}],
      [request,{...reply,at:22}],[...evidence,entry],[...evidence,{...reply,id:"r2",turnSucceeded:false}]]) {
      expect(withReplyEvidence(failed,lines,[interrupted]).task.state).toBe("失败");
    }
    expect(withReplyEvidence(failed,evidence,[interrupted,{...root,id:"overlap"}]).task.state).toBe("失败");
    const hidden=display({state:"failed",nodes:[interrupted],hidden:1});
    expect(withReplyEvidence(hidden,evidence,[interrupted]).task.state).toBe("失败");
    const tree=display({state:"failed",nodes:[interrupted,{...child,status:"failed"}]});
    expect(withReplyEvidence(tree,evidence,[interrupted,child]).task.state).toBe("子任务失败");
  });
  it("requires exact consent reason and does not count a returned parent as success",()=>{
    const r=display({state:"needs-input",nodes:[{...root,status:"completed"},child],
      needsInput:[{id:child.id,question:"请确认报表范围"}]});
    expect(r.task).toMatchObject({state:"需要用户处理",summary:"请确认报表范围"});
    expect(r.nodes[1]?.parent).toBe(r.nodes[0]?.id);
    expect(display({nodes:[{...root,status:"completed"},child]}).task.state).toBe("执行中");
  });
  it("keeps nested failures and distinguishes an absent result",()=>{
    const r=display({state:"completed",nodes:[{...root,status:"completed"},
      {...child,status:"completed"},{...child,id:"leaf",parentId:child.id,status:"failed",result:"读取失败"}]});
    expect(r.nodes[2]?.parent).toBe(r.nodes[1]?.id);
    expect(r.task.summary).toContain("读取失败");
    expect(r.task.state).toBe("子任务失败");
    expect(r.nodes[0]?.result).toBe("未记录结果");
    expect(activity(entry)[0]?.result).toBe("未记录结果");
  });
  it("pins each root even when another run on the same thread asks for input",()=>{
    const later={...root,id:"later",rootId:"later",startedAt:40,status:"needs_input",question:"等待答复"};
    const rows=runs(source,{...job,state:"needs-input",roots:["run","later"],
      nodes:[{...root,status:"completed",finishedAt:20,result:"已通过"},later]},allowed);
    expect(rows.map(r=>r.task.state)).toEqual(["已完成","需要用户处理"]);
    expect(rows[0]?.task.id).not.toBe(rows[1]?.task.id);
    expect(rows[0]?.task.updatedAt).toBe(20);
    expect(rows[0]?.task.summary).toBe("已通过");
  });
  it("rejects crossed parents, bot mismatches and foreign messages",()=>{
    expect(()=>display({threadId:"outside"})).toThrow();
    expect(runs(source,{...job,nodes:[{...root,botId:"outside"}]},allowed)).toEqual([]);
    const r=display({nodes:[root,{...child,botId:"other",result:"private"},{...child,id:"leaf",parentId:"access",result:"private"}]});
    expect(r.nodes).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain("private");
    const n={...root,requestMessageId:"q",turnId:"correct"};
    const lines=[{...entry,turnId:"wrong",requestMessageId:"q"},
      {...entry,turnId:"correct",requestMessageId:"other"},{...entry,turnId:"correct",requestMessageId:"q"}];
    expect(scopedLines(lines,n,[n])).toEqual([lines[2]]);
    expect(scopedLines([entry],root,[root,{...root,id:"other"}])).toEqual([]);
  });
  it("supports provider-specific ids bound by the originating user message",()=>{
    const lines=[{...entry,id:"request",role:"user",at:8,kind:"text"},
      {...entry,turnId:"provider",requestMessageId:"request"}];
    expect(scopedLines(lines,root,[root])).toEqual(lines);
  });
  it("keeps the selected task's original text without including unrelated message fields",()=>{
    const line={...entry,text:"unrelated",tool:{name:"read",summary:"读取 https://example.org/report",input:"/tmp/input",output:"报告原文"}};
    const r=display({nodes:[{...root,status:"failed",result:"读取 /tmp/input 失败"}],state:"failed"});
    expect(r.nodes[0]?.result).toBe("读取 /tmp/input 失败");
    expect(activity(line)[0]).toMatchObject({summary:line.tool.summary,input:line.tool.input,output:line.tool.output});
    expect(activity(line)[0]).not.toHaveProperty("text");
  });
  it("stops a looping goal cursor",async()=>{
    await expect(goals(source,async()=>({messages:[],nextBefore:"loop"}))).rejects.toThrow();
  });
  it("keeps schedule separate from actual execution and omits unauthorized receipts",()=>{
    const plan={id:"plan",name:"报表",botId:"bot",enabled:true,nextRunAt:200,createdAt:1,updatedAt:2};
    const receipt={id:"r",botId:"bot",routineId:"plan",threadId:"b",scheduledFor:60,startedAt:65,createdAt:60,status:"failed"};
    const result=schedules({routines:[plan],runs:[receipt,{...receipt,id:"outside",threadId:"x"}]},allowed,new Map([["bot","助手"]]));
    expect(result[0]?.nodes).toHaveLength(1);
    expect(result[0]?.nodes[0]).toMatchObject({scheduledFor:60,startedAt:65,state:"失败"});
    expect(result[0]?.task).toMatchObject({nextRunAt:200,updatedAt:65});
  });
});
