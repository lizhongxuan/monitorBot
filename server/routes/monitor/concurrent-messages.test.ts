import { describe, expect, it } from "vitest";
import { UNREAD_FILE } from "./native-run.ts";
import { controlStale, startIssueText } from "./concurrent-messages.ts";
import { bindWork, readChoice, readWebAnswer, reviewLookup } from "./turn-decision.ts";

import { acceptsReview, reviewVerdict, rejectedExcerpt, rejectedService, reviewPrompt } from "./proposal-review.ts";
it("delivers native search Markdown verbatim and never decodes a retrieved operation",()=>{
  const text="公开资料汇总\n\n- [原始来源](https://example.org/news)\n- "+ "资料".repeat(2010);
  const expected={action:"answer",text};
  expect(readWebAnswer(text)).toEqual(expected);
  expect(readWebAnswer(JSON.stringify(expected))).toEqual(expected);
  for (const value of ['{"action":"new"}','{"action":"work","items":[]}', '{"action":"answer","text":"a","follow":{}}',
    '{"action":"answer","text":','{"action":"lookup"}']) expect(readWebAnswer(value)).toBeUndefined();
});

describe("proposal review has no ability to authorize its own actions",()=>{
  it("keeps cadence proposals distinct from question answers, task numbers and approvals", () => {
    const proposal={action:"github_cadence",target:2,seconds:3600,quote:"一小时"} as const;
    expect(readChoice(JSON.stringify(proposal))).toEqual(proposal);
    expect(readChoice(JSON.stringify({...proposal,questionTurn:3}))).toEqual({...proposal,questionTurn:3});
    for (const invalid of [{questionTurn:0},{questionTurn:"3"},{target:0},{target:"2"},{seconds:1.1},{seconds:-1},{seconds:null},{quote:""},
      {approval:true},{monitor:"demo/clock"},{minutes:60},{follow:{target:1}},{track:null},{action:"clarify"}])
      expect(readChoice(JSON.stringify({...proposal,...invalid}))).toBeUndefined();
    const prompt=reviewPrompt(proposal,[proposal.quote],{});
    expect(prompt).toContain("监控序号");
    expect(JSON.parse(prompt.split("\n").at(-1)!)).toMatchObject({待复核提议:proposal,本轮原话:[proposal.quote]});
  });
  it("allows a service-only veto for a single job, never new arguments or approval",()=>{
    const job={kind:"task" as const,quote:"工作"};
    const plan={action:"work" as const,items:[job]};
    const veto={valid:false,covered:[1],service:"github_head"};
    expect(rejectedService(JSON.stringify(veto),plan)).toBe("github_head");
    expect(rejectedService(JSON.stringify(veto),{...plan,items:[job,job]})).toBeUndefined();
    for (const extra of [{valid:true},{covered:[2]},{repo:"different"},{service:"exec"}])
      expect(rejectedService(JSON.stringify({...veto,...extra}),plan)).toBeUndefined();
  });
  it("only the server can attach follow instructions, with reply and evidence kept as data",()=>{
    const draft = {action:"answer" as const,text:"未核实草稿"};
    const data = {跟进资料:{跟进复核:"用户提供的备注"}};
    for (const linked of [true,false]) {
      const lines = reviewPrompt(draft,["请求"],data,linked).split("\n");
      expect(JSON.parse(lines.pop()!)).toEqual({本轮原话:["请求"],待复核提议:draft,上下文:data});
      const rules = lines.join("\n");
      expect(rules.includes("follow.target")).toBe(linked);
      expect(rules).not.toContain(draft.text);
      expect(rules).not.toContain(data.跟进资料.跟进复核);
    }
  });
  it("only allows independent answers after a complete, typed review",()=>{
    const review={valid:true,covered:[1],independent:true};
    expect(reviewVerdict(JSON.stringify(review),1,true)).toEqual({independent:true});
    expect(reviewVerdict('{"valid":true,"covered":[1]}',1,true)).toEqual({independent:false});
    expect(reviewVerdict(JSON.stringify(review),1)).toBeUndefined();
    for(const bad of [{covered:[]},{independent:1},{action:"pause"},{valid:false}])
      expect(reviewVerdict(JSON.stringify({...review,...bad}),1,true)).toBeUndefined();
  });
  it("requires exact coverage of the ordered original messages",()=>{
    expect(acceptsReview('{"valid":true,"covered":[1,2]}',2)).toBe(true);
    for(const result of [{valid:false,covered:[1,2]}, {valid:true,covered:[1]}, {valid:true,covered:[2,1]},
      {valid:true,covered:[1,1]}, {valid:true,covered:[1,2],action:"pause"}])
      expect(acceptsReview(JSON.stringify(result),2)).toBe(false);
    expect(acceptsReview("not JSON",2)).toBe(false);
  });
  it("only accepts rejection feedback copied from this draft and never as approval",()=>{
    const draft={action:"answer" as const, text:"接下来二十分钟", follow:{target:1}};
    const rejection={valid:false, covered:[1], unsupported:"二十分钟"};
    const raw=JSON.stringify(rejection);
    expect(rejectedExcerpt(raw,draft)).toBe("二十分钟");
    expect(acceptsReview(raw,1)).toBe(false);
    expect(rejectedExcerpt(raw,{...draft,follow:{target:1,choice:"另选"}})).toBeUndefined();
    expect(rejectedExcerpt(raw,{action:"answer",text:draft.text})).toBeUndefined();
    for(const extra of [{valid:true},{action:"pause"},{unsupported:"新指令"},{covered:[2]},{unsupported:""}]){
      const text=JSON.stringify({...rejection,...extra});
      expect(rejectedExcerpt(text,draft)).toBeUndefined();
      expect(acceptsReview(text,1)).toBe(false);
    }
  });
});

describe("a control command rides normal status transitions but stops on a real change (review #9/D)", () => {
  it("is not stale across QUEUED/RUNNING/CHECKING or the stop receipt, but is on a terminal or waiting change", () => {
    for (const [target, now] of [["QUEUED", "RUNNING"], ["RUNNING", "CHECKING"], ["CHECKING", "RUNNING"], ["QUEUED", "CHECKING"],
      ["PAUSING", "PAUSED"], ["RUNNING", "RUNNING"]] as const) expect(controlStale(target, now)).toBe(false);
    for (const [target, now] of [["RUNNING", "DONE"], ["RUNNING", "FAILED"], ["CHECKING", "CANCELLED"],
      ["QUEUED", "NEEDS_CONFIRM"], ["RUNNING", "PAUSED"]] as const) expect(controlStale(target, now)).toBe(true);
  });
});

describe("a failed planning turn surfaces the engine's startFailure text, not a bare retry line (review #7/C)", () => {
  it("uses the sanitized provider diagnosis for system status before fallback text", () => {
    expect(startIssueText({ answer:"服务未回复",run:{startIssue:{detail:"Kiro · 无法启动模型"}} as never }))
      .toBe("Kiro · 无法启动模型");
    expect(startIssueText({ answer: "kiro 的登录过期了。在终端运行 kiro-cli login 登录一次，再把这句说一次。" }))
      .toBe("kiro 的登录过期了。在终端运行 kiro-cli login 登录一次，再把这句说一次。");
    expect(startIssueText({ run: { startIssue: { detail: "quota", retryHint: "额度用完了，过一会儿再说一次，或换个模型。" } } as never }))
      .toBe("quota");
    expect(startIssueText({ run: { startIssue: { detail: "模型服务 · 未登录或登录已过期" } } as never })).toBe("模型服务 · 未登录或登录已过期");
    expect(startIssueText({ answer: null, run: null })).toBeUndefined();
    expect(startIssueText({ answer: "   " })).toBeUndefined();
  });
});

describe("concurrent main Bot decisions", () => {
  it("keeps title and reply presentation separate from the required exact quote and permitted inputs", () => {
    const item = {kind:"task",quote:"随机",title:"随机生成一张图片",ack:"我来挑主题。"};
    const decode=(extra:object)=>readChoice(JSON.stringify({action:"work",items:[{...item,...extra}]}));
    expect(decode({inputs:[1]})).toMatchObject({items:[{...item,inputs:[1]}]});
    expect(decode({allow:true})).toBeUndefined();
    expect(decode({title:"/private/name",ack:"a".repeat(101)})).toEqual({action:"work",items:[{kind:"task",quote:"随机"}]});
    expect(bindWork([{...item,kind:"task"}],"生成一张图片")).toBe(false);
  });
  it("allows only a typed read plan, never an execution override", () => {
    const lookup = { action:"lookup", order:"desc", ack:"我来核对时间和出处。" };
    expect(readChoice(JSON.stringify(lookup))).toEqual(lookup);
    for (const change of [{action:"refine"},{ack:1},{ack:"x".repeat(141)},{bot:"other"},{tool:"shell"}])
      expect(readChoice(JSON.stringify({...lookup,...change}))).toBeUndefined();
    for (const action of ["lookup", "refine"]) {
      expect(readChoice(JSON.stringify({action, order:"asc"}))).toEqual({action,order:"asc"});
      for (const invalid of [{order:"latest"},{tool:"run"},{target:1},{spec:"anything"}])
        expect(readChoice(JSON.stringify({action,...invalid}))).toBeUndefined();
    }
  });

  it("accepts unused nulls and fenced JSON without treating model output as a task specification", () => {
    expect(readChoice('{"action":"inspect"}')).toEqual({action:"inspect"});
    // Review #5/B: inspect is parameterless and read-only; a model-supplied path is ignored (never used), not failed.
    expect(readChoice('{"action":"inspect","path":"/tmp/file"}')).toEqual({action:"inspect"});
    expect(readChoice('```json\n{"action":"new","target":null}\n```')).toEqual({action:"new"});
    expect(readChoice('{"action":"update","target":1,"delta":"新增邮编"}\n\n这是新增的输出列。'))
      .toEqual({action:"update",target:1,delta:"新增邮编"});
  });

  it("X20 (S4): an overflowing update may carry a consolidated whole requirement, bounded by the spec cap", () => {
    expect(readChoice(JSON.stringify({action:"update",target:1,delta:"再加一列部门",consolidated:"做一张考勤表：八行，含工号、部门两列。"})))
      .toEqual({action:"update",target:1,delta:"再加一列部门",consolidated:"做一张考勤表：八行，含工号、部门两列。"});
    // Rejected: blank, over the 40,000 cap, NUL, or without the verbatim delta.
    expect(readChoice(JSON.stringify({action:"update",target:1,delta:"d",consolidated:"   "}))).toBeUndefined();
    expect(readChoice(JSON.stringify({action:"update",target:1,delta:"d",consolidated:"x".repeat(40_001)}))).toBeUndefined();
    expect(readChoice(JSON.stringify({action:"update",target:1,delta:"d",consolidated:"a\0b"}))).toBeUndefined();
  });

  it("keeps file warnings on conversational answers without breaking decisions", () => {
    expect(readChoice(UNREAD_FILE+'{"action":"new"}')).toEqual({action:"new"});
    expect(readChoice(UNREAD_FILE+'{"action":"answer","text":"未核实"}')).toEqual({action:"answer",text:"未核实"});
    expect(readChoice('{"action":"same","target":2,"evidence":"要求汇总"}')).toMatchObject({action:"same",target:2,evidence:"要求汇总"});
  });

  it.each([
    "not a decision", '{"action":"approve"}',
    '{"action":"update","target":1}', '{"action":"update","target":-1,"delta":"test"}',
    '{"action":"update","target":"task-id","delta":"test"}', '{"action":"same","target":1.5}',
    '{"action":"answer","text":""}', '{"action":"new"} {"action":"new"}',
  ])("fails closed on %s", raw => expect(readChoice(raw)).toBeUndefined());

  // Review #5/B (real base, DeepSeek adds a reason/explanation field): a parameterless action and ask/answer ignore
  // extra irrelevant fields instead of failing the whole turn, so the owner does not see "请重新发送".
  it("ignores extra irrelevant fields on parameterless actions and ask/answer", () => {
    expect(readChoice('{"action":"chat","reason":"闲聊"}')).toEqual({ action: "chat" });
    expect(readChoice('{"action":"new","spec":"approve"}')).toEqual({ action: "new" });
    expect(readChoice('{"action":"list","note":"看看在忙什么"}')).toEqual({ action: "list" });
    expect(readChoice('{"action":"list","next":true}')).toEqual({action:"list",next:true});
    expect(readChoice('{"action":"list","next":"true"}')).toBeUndefined();
    expect(readChoice('{"action":"retry","why":"上次没发出去"}')).toEqual({ action: "retry" });
    expect(readChoice('{"action":"answer","text":"好的","mood":"friendly"}')).toEqual({ action: "answer", text: "好的" });
    expect(readChoice('{"action":"ask","text":"你指哪件？","confidence":0.5}')).toEqual({ action: "ask", text: "你指哪件？" });
  });
  // The trust boundary (verbatim binding) stays: a bound action with an extra field is still refused.
  it("keeps bound actions strict and discards model-supplied preference values", () => {
    expect(readChoice('{"action":"update","target":1,"delta":"加一列","foo":2}')).toBeUndefined();
    expect(readChoice('{"action":"pause","target":1,"evidence":"暂停","foo":2}')).toBeUndefined();
    expect(readChoice('{"action":"work","items":[{"kind":"task","quote":"做一个表"}],"foo":1}')).toBeUndefined();
    expect(readChoice('{"action":"access","tool":"api_call","foo":1}')).toBeUndefined();
    expect(readChoice('{"action":"preference","value":"先说结论"}')).toEqual({ action: "preference" });
    expect(readChoice('{"action":"preference","target":1}')).toBeUndefined();
    expect(readChoice('{"action":"answer","text":""}')).toBeUndefined();
  });
});

describe("personal assistant plan boundary", () => {
  it("binds each item to its original span, including scope, without interpreting vocabulary", () => {
    const a="α中のテキストを保存", b="Track β in γ", input=a+" / "+b;
    const items=[{kind:"task",quote:a},{kind:"monitor",quote:b,object:"β",scope:"γ"}] as const;
    expect(bindWork([...items],input)).toBe(true);
    expect(bindWork([items[1],items[0]],input)).toBe(false);
    expect(bindWork([items[0],items[0]],input)).toBe(false);
    expect(bindWork([{...items[1],scope:"α"}],input)).toBe(false);
    expect(readChoice(JSON.stringify({action:"work",items}))).toEqual({action:"work",items});
  });

  it("accepts only file numbers for edits and independent inputs, never a model-supplied path or identifier", () => {
    const proposal=(item:object)=>readChoice(JSON.stringify({action:"work",items:[{quote:"α",...item}]}));
    expect(proposal({kind:"edit",source:1})).toEqual({action:"work",items:[{kind:"edit",source:1,quote:"α"}]});
    expect(proposal({kind:"task",inputs:[2,1]})).toEqual({action:"work",items:[{kind:"task",inputs:[2,1],quote:"α"}]});
    for (const source of [0,-1,1.5,"1","file-id","../data.csv",{}]) {
      expect(proposal({kind:"edit",source})).toBeUndefined();
      expect(proposal({kind:"task",inputs:[source]})).toBeUndefined();
    }
    for (const inputs of [[],[1,1],Array.from({length:17},(_,i)=>i+1)])
      expect(proposal({kind:"task",inputs})).toBeUndefined();
    expect(proposal({kind:"edit",source:1,path:"/tmp/file"})).toBeUndefined();
    expect(proposal({kind:"task",inputs:[1],deliveryId:"other"})).toBeUndefined();
  });

  it("uses the immediately preceding user clarification only when the original material binds", () => {
    const item={kind:"monitor",quote:"below zero",object:"cold storage"} as const;
    expect(bindWork([item],item.quote)).toBe(false);
    expect(bindWork([item],item.quote,"Watch cold storage")).toBe(true);
    expect(bindWork([{...item,prior:"elsewhere"}],item.quote,"Watch cold storage")).toBe(false);
    expect(bindWork([item],item.quote,"Watch the lobby")).toBe(false);
  });

  it("rejects the entire batch if any item can change the authority or schedule", () => {
    for (const invalid of [
      {kind:"task",tool:"shell"},{kind:"watch",minutes:0},{kind:"watch",minutes:1.5},
      {kind:"monitor",object:"X",from:"2026-01-01"},{kind:"monitor",object:"X",enabled:true}
    ]) expect(readChoice(JSON.stringify({action:"work",items:[{kind:"task",quote:"abc"},{...invalid,quote:"X"}]}))).toBeUndefined();
    expect(readChoice('{"action":"pause","target":1}')).toBeUndefined();
    expect(readChoice('{"action":"clarify","target":2,"allow":true}')).toBeUndefined();
  });

  it("accepts only an evidenced single-task access preference, never a grant or decision", () => {
    const action={action:"task_access",mode:"existing",evidence:"现有权限就好",target:1,ack:"我只用已有权限核对。"};
    expect(readChoice(JSON.stringify(action))).toEqual(action);
    for (const bad of [{target:0},{target:1.1},{mode:"allow"},{evidence:""},{allow:true},{ack:""},{scope:"all"}])
      expect(readChoice(JSON.stringify({...action,...bad}))).toBeUndefined();
  });

  it("separates presentation edits from answers, authority and task revisions", () => {
    const edit={action:"task_card_edit",target:1,card:{title:"按哪一列排序？",choices:["日期","金额"]}};
    expect(readChoice(JSON.stringify(edit))).toEqual(edit);
    expect(readChoice(JSON.stringify({...edit,slot:2}))).toEqual({...edit,slot:2});
    for (const invalid of [{...edit,slot:0},{...edit,slot:1.5},{...edit,slot:"2"},{...edit,option:1},{...edit,delta:"改变要求"},{...edit,card:{...edit.card,allow:true}},
      {...edit,card:{choices:["确认","确认"]}},{...edit,target:0}]) {
      expect(readChoice(JSON.stringify(invalid))).toBeUndefined();
    }
  });

  it("requires an independent relationship check before overwriting an active search", () => {
    expect(reviewLookup('{"relation":"independent"}')).toEqual({action:"lookup"});
    expect(reviewLookup('{"relation":"same"}',"asc")).toEqual({action:"refine",order:"asc"});
    expect(reviewLookup('{"relation":"ambiguous"}')).toMatchObject({action:"ask"});
    expect(reviewLookup('{"relation":"same","target":1}')).toBeUndefined();
  });
});

describe("typed watch and row selection proposals",()=>{
  const parse=(fields:object)=>readChoice(JSON.stringify({action:"work",items:[{quote:"原始要求",...fields}]}));
  it("distinguishes absent and explicit open-ended deadlines",()=>{
    const watch={kind:"watch",minutes:5};
    expect(parse(watch)).toBeUndefined();
    expect(parse({...watch,until:null})).toBeDefined();
    expect(parse({...watch,until:{days:1,hour:10,minute:0,quote:"明早十点"}})).toBeDefined();
    expect(parse({...watch,until:{days:1,hour:10,minute:60,quote:"错误"}})).toBeUndefined();
  });
  it("does not let the model specify winners or duplicate group columns",()=>{
    const rowPolicy={groupBy:["客户"],field:"更新时间",direction:"最新",tie:"小",blank:"单行",path:"result.json"};
    expect(parse({kind:"task",rowPolicy})).toBeDefined();
    expect(parse({kind:"task",rowPolicy,policyTurn:1})).toMatchObject({items:[{rowPolicy,policyTurn:1}]});
    expect(parse({kind:"task",policyTurn:1})).toBeUndefined();
    for (const policyTurn of [0,1.5,"1"]) expect(parse({kind:"task",rowPolicy,policyTurn})).toBeUndefined();
    expect(parse({kind:"task",rowPolicy:{...rowPolicy,keep:["a"]}})).toBeUndefined();
    expect(parse({kind:"task",rowPolicy:{...rowPolicy,groupBy:["客户","客户"]}})).toBeUndefined();
  });
});
