import {afterEach,describe,expect,it,vi} from "vitest";
import {native} from "./native-bots.ts";
import {nativeSettle,nativeSubmit,matchesAction,currentAction} from "./native-run.ts";
import {stopRequest} from "./stop-request.ts";
import {answerSet,questionSet} from "../../../web/monitor/src/question-set.ts";
import {stepIo} from "./tasks.ts";
import {key} from "./task-model.ts";

const origin="http://127.0.0.1:28800";
const profile={id:"approved",name:"资料助手",instanceId:"kiro",model:"agent-default",intensity:"",browser:true};
const call={thread:"thread",turnId:"1234567890abcdef",message:"查资料",profile,task:null};
const job={threadId:call.thread,state:"running",conversation:{queued:1},nodes:[],roots:[]};
afterEach(()=>vi.restoreAllMocks());
describe("OpenMausBot receipts",()=>{
  it.each([400,403,409,413,429,500,503])("preserves %i and excludes the body",async status=>{
    vi.spyOn(globalThis,"fetch").mockImplementation(async()=>new Response("secret",{status,headers:{"Retry-After":"17"}}));
    const e=await native(origin,"test").catch(e=>e);
    expect(e).toMatchObject({upstreamStatus:status,retryAfter:17,rejected:status<500});
    expect(String(e)).not.toContain("secret");
  });
  it.each([400,429,500,0])("only an explicit rejection ends the send (%i)",async status=>{
    const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
      if(String(url).endsWith("/job"))return Response.json({now:Date.now()});
      if(!init?.method)return Response.json({bot:{...profile,approvalMode:"ask",browserProfile:"guest",
        modelSelection:profile,tasks:[{threadId:"thread",busy:false}]}});
      expect(JSON.parse(String(init.body))).toMatchObject({answer:"never",sendId:call.turnId});
      if(!status)throw Error("disconnected");
      return new Response("",{status});
    });
    const reply=await nativeSubmit(origin,call);
    expect(fetch.mock.calls.filter(([,opts])=>opts?.method==="POST")).toHaveLength(1);
    expect(reply).toMatchObject(status && status<500 ? {status:"FAILED",refused:true,upstreamStatus:status}
      :{status:"WORKING",run:{uncertain:true,sendId:call.turnId}});
  });
  it("keeps a restored queue receipt past 45s without adopting a different message",async()=>{
    const run={since:Date.now()-60_000,steps:[],queued:true,queueId:"q1",sendId:call.turnId};
    const state=await nativeSettle(origin,call,{run:structuredClone(run),job,thread:"thread",ordered:[]});
    expect(state).toMatchObject({status:"WORKING",run});
    const reply=await nativeSettle(origin,call,{run,job:{...job,conversation:{queued:0}},thread:"thread",ordered:[]});
    expect(reply.status).toBe("SUBMIT_UNKNOWN");
  });
  it("uses compare-and-stop if cancellation races queue promotion",async()=>{
    const fetch=vi.spyOn(globalThis,"fetch").mockResolvedValueOnce(new Response("",{status:404}))
      .mockResolvedValueOnce(Response.json({messageId:"m",phase:"working",activeLeafId:"a",activeTurnId:"b",executionId:"c"}))
      .mockResolvedValueOnce(new Response("",{status:409}));
    await expect(stopRequest(origin,"bot","thread",{queued:true,queueId:"q",sendId:call.turnId})).rejects.toMatchObject({upstreamStatus:409});
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[0]![1]?.method).toBe("DELETE");
    expect(JSON.parse(String(fetch.mock.calls[2]![1]?.body))).toEqual({threadId:"thread",messageId:"m",
      expectedActiveLeafId:"a",expectedTurnId:"b",expectedExecutionId:"c"});
  });
  it("aborts an amendment if a newer request wins before the guarded interrupt",async()=>{
    const fetch=vi.spyOn(globalThis,"fetch")
      .mockResolvedValueOnce(Response.json({bot:{...profile,approvalMode:"ask",browserProfile:"guest",
        modelSelection:profile,tasks:[{threadId:"thread",busy:true}]}}))
      .mockResolvedValueOnce(Response.json({messages:[{role:"user",kind:"text",id:"old",sendId:"1234567890123456"}]}))
      .mockResolvedValueOnce(Response.json({messageId:"old",phase:"working",activeLeafId:"leaf",activeTurnId:"turn",executionId:"exec"}))
      .mockResolvedValueOnce(new Response("",{status:409}));
    const reply=await nativeSubmit(origin,{...call,publicLookup:true,replaceRequest:"old"});
    expect(reply.status).toBe("FAILED");
    expect(fetch.mock.calls.filter(([,opts])=>opts?.method==="POST").map(([url])=>String(url)))
      .toEqual([origin+"/api/bots/approved/requests/1234567890123456/interrupt"]);
  });
  it("never guesses an old turn",async()=>{
    const fetch=vi.spyOn(globalThis,"fetch");
    await expect(stopRequest(origin,"bot","thread",{})).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("keeps structured questions together and rejects forged picks",()=>{
    const request={version:1,questions:[{question:"格式",custom:false,options:[{label:"CSV"}]},
      {question:"列",multiSelect:true,options:[{label:"日期"},{label:"城市"}]},
      {question:"备注",optional:true,options:[]}]};
    const action=currentAction([{id:"card",at:1,kind:"options",role:"bot",card:{requestType:"question",requestId:"r",
      questionRequest:request}}] as never,call.turnId,"thread",profile);
    const q=questionSet(request)!;
    expect(action).toMatchObject({kind:"question",questions:q});
    const message=JSON.stringify([["CSV"],["城市","日期"],[]]);
    expect(matchesAction(action,{actionId:action!.id,behavior:"answer",message})).toBe(true);
    expect(answerSet(q,message)).toContain("Q: 列\nA: 城市, 日期");
    for(const bad of [[[],["日期"],[]],[["PDF"],["城市"],[]],[["CSV"],["城市","城市"],[]],[["CSV"]]])
      expect(answerSet(q,JSON.stringify(bad))).toBeUndefined();
    expect(questionSet({...request,version:2})).toBeUndefined();
  });
  it("does not fetch another message or show a mismatched search detail",async()=>{
    const text='{"results":[{"title":"a","url":"https://a.example/"},';
    const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async url=>Response.json(String(url).endsWith("/tool")
      ?{output:'{"results":[{"title":"bad","url":"https://other.example/"}]}'}
      :{messages:[{id:"msg",kind:"activity",at:1,role:"bot",tool:{name:"web_search",output:text,clipped:true}}]}));
    expect(await stepIo(origin,"thread",key("foreign"))).toMatchObject({available:false});
    expect(fetch).toHaveBeenCalledTimes(1);
    const result=await stepIo(origin,"thread",key("msg"));
    expect(result).toMatchObject({sources:[{title:"a"}]});
    expect(JSON.stringify(result)).not.toContain("other.example");
  });
});
