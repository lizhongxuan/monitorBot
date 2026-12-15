import { afterEach, describe, expect, it, vi } from "vitest";
import { browserPermission, checkedAnswer, currentAction, nativeTurn, sourceSteps } from "./native-run.ts";
import { tools } from "../../monitor/adapters/openmausbot/search.ts";

const origin="http://127.0.0.1:28799";
const profile={id:"approved",name:"资料助手",instanceId:"kiro",model:"agent-default",intensity:"",browser:true};
const send={thread:"thread",turnId:"this-turn",message:"查询公开资料",profile};
const parent={id:"call",at:1,role:"bot",kind:"activity",requestMessageId:"q"};
const ask={...parent,at:2,id:"card",kind:"options",parentId:"call"};
const permission={tool:"tool",requestType:"permission",requestId:"r",subtitle:"@browser/agent_browser_open"};
const open={...parent,tool:{name:permission.subtitle,input:'{"url":"https://example.org/"}'}};
const card={...ask,card:permission};

describe("Kiro ACP integration",()=>{
  afterEach(()=>vi.restoreAllMocks());
  it("R5 merge: reads Kiro's generic shell card from its command activity, answerable only when the card shows that command",()=>{
    const command="cd /work/t1 && ls -la && cat -A in.csv | head -50";
    const input=JSON.stringify({command,run_in_background:false});
    // Kiro names the activity after the command cut to ~80 characters; step.activity says it is a command.
    const run={...parent,tool:{name:command.slice(0,20),input,step:{activity:"command",target:"ls",detail:command}}};
    const shellCard={...ask,card:{...permission,subtitle:command}};
    const action=currentAction([run,shellCard] as never,"t","th",profile as never);
    expect(action).toMatchObject({kind:"permission",tool:"run_command",input,canAllow:true});
    // A card that shows something else, a clipped activity, or no command: never answerable.
    expect(currentAction([run,{...shellCard,card:{...permission,subtitle:"rm -rf /"}}] as never,"t","th",profile as never))
      .toMatchObject({canAllow:false});
    expect(currentAction([{...run,tool:{...run.tool,clipped:true}},shellCard] as never,"t","th",profile as never)).toMatchObject({canAllow:false});
    expect(currentAction([{...run,tool:{...run.tool,input:"{}"}},shellCard] as never,"t","th",profile as never)).toMatchObject({canAllow:false});
  });
  it("matches a single public browser approval against its actual pending tool and request",()=>{
    expect(browserPermission([open,card],true)).toBe(true);
    expect(browserPermission([open,card],false)).toBe(false);
    expect(browserPermission([card,open,card],true)).toBe(false);
    expect(browserPermission([open,{...card,parentId:"other"}],true)).toBe(false);
    expect(browserPermission([open,{...card,requestMessageId:"other"}],true)).toBe(false);
    expect(browserPermission([open,{...card,card:{...permission,answered:"deny"}}],true)).toBe(false);
    expect(browserPermission([{...open,tool:{...open.tool,ok:true}},card],true)).toBe(false);
    expect(browserPermission([{...open,tool:{...open.tool,name:"shell"}},card],true)).toBe(false);
    expect(browserPermission([{...open,tool:{...open.tool,input:"{}"}},card],true)).toBe(false);
    expect(browserPermission([{...open,tool:{...open.tool,input:'{"url":"https://localhost/"}'}},card],true)).toBe(false);
  });
  it("limits argumentless Kiro reads to a public page from this exact turn",()=>{
    const name="@browser/agent_browser_read";
    const read={...parent,tool:{name}};
    const askRead={...card,card:{...permission,subtitle:name}};
    const ok={...open,id:"first",tool:{...open.tool,ok:true}};
    expect(browserPermission([ok,read,askRead],true)).toBe(true);
    expect(browserPermission([read,askRead],true)).toBe(false);
    expect(browserPermission([{...ok,requestMessageId:"another"},read,askRead],true)).toBe(false);
    expect(browserPermission([{...ok,tool:{...ok.tool,ok:false}},read,askRead],true)).toBe(false);
  });
  it("recognises only the exact read-only search and fetch argument shapes",()=>{
    const accepts=(name:string,subtitle:string,args:object)=>browserPermission([
      {...parent,tool:{name,input:JSON.stringify(args)}},{...ask,card:{...permission,subtitle}}],true);
    expect(accepts("web_search","remote/web_search",{query:"@example/cli npm 使用文档"})).toBe(true);
    expect(accepts("web_search","remote/web_search",{query:"/Users/me/private"})).toBe(false);
    expect(accepts("web_search","remote/web_search",{query:"词",command:"other"})).toBe(false);
    expect(accepts("Fetch URL","Fetch URL",{url:"https://example.org/",mode:"full"})).toBe(true);
    expect(accepts("Fetch URL","Fetch URL",{url:"https://example.org/",mode:"selective",searchPhrase:"AI 新闻"})).toBe(true);
    expect(accepts("Fetch URL","Fetch URL",{url:"https://example.org/",mode:"selective",searchPhrase:"密钥"})).toBe(false);
    expect(accepts("Fetch URL","Fetch URL",{url:"https://example.org/",headers:{}})).toBe(false);
    expect(accepts("Fetch URL","Fetch URL",{url:"file:///tmp/data"})).toBe(false);
    const named={...ask,card:{...permission,tool:"web_search",subtitle:"web_search"}};
    const search={...parent,tool:{name:"web_search",input:JSON.stringify({query:"天气"})}};
    expect(browserPermission([search,named],false)).toBe(true);
    expect(browserPermission([search,{...named,card:{...named.card,subtitle:"write"}}],false)).toBe(false);
    expect(accepts("shell","shell",{command:"echo"})).toBe(false);
    expect(accepts("write","write",{path:"test"})).toBe(false);
  });
  it("renders linked activity without control tokens and preserves only successful URL evidence",()=>{
    const result={...open,tool:{...open.tool,ok:true}};
    const steps=sourceSteps([{...parent,kind:"text",text:"查询中\n<｜DSML｜function_calls"},result]);
    expect(steps[0]?.summary).toBe("查询中");
    expect(steps[1]).toMatchObject({tool:"browser_agent_browser_open",result:"成功",summary:"example.org"});
    expect(checkedAnswer("https://example.org/",[result])).toBe("https://example.org/");
    expect(checkedAnswer("https://example.org/",[open])).toContain("未核验");
  });
  it.each([
    ["kiro",true,[...tools,"native:*"]],["kiro",true,[...tools]],["local",false,[]],
  ] as const)("upgrades a managed legacy %s binding on send, never on refresh",async(instanceId,browser,allow)=>{
    const bound={...profile,instanceId,browser};
    const bot={...bound,approvalMode:"ask",computer:browser?"browser":"off",
      browserProfile:browser?"guest":undefined,toolScope:{allow},modelSelection:bound,tasks:[{threadId:"thread"}],
      soul:"自定义提示词",mcpServers:["example"]};
    const patches:unknown[]=[];
    let sent=0;
    vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
      const path=String(url).slice(origin.length+5);
      if(path==="bots/approved?messages=0")return Response.json({bot});
      if(path==="bots/approved"&&init?.method==="PATCH"){
        const patch=JSON.parse(String(init.body));
        patches.push(patch);Object.assign(bot,patch);
        return Response.json({});
      }
      if(path==="threads/thread/job")return Response.json({now:42});
      if(path.startsWith("threads/thread/job?"))return Response.json({threadId:"thread",state:"running",nodes:[]});
      if(path.startsWith("threads/thread/messages?"))return Response.json({messages:[
        {id:"q",at:42,role:"user",kind:"text",sendId:send.turnId}]});
      if(path==="bots/approved/messages"){sent++;return Response.json({threadId:"thread"})}
      throw Error("Unexpected call");
    });
    const call={...send,profile:bound};
    const poll={thread:"thread",turnId:"this-turn",profile:bound,run:{since:42,steps:[]}};
    expect((await nativeTurn(origin,poll)).status).toBe("WORKING");
    expect(patches).toHaveLength(0);
    expect((await nativeTurn(origin,call)).status).toBe("WORKING");
    expect(patches).toEqual([{toolScope:null,computer:null,approvalMode:"ask",browser:true,browserProfile:"guest"}]);
    expect((await nativeTurn(origin,call)).status).toBe("WORKING");
    Object.assign(bot,{toolScope:{allow:[...tools,"mcp:extra:*"]}});
    expect((await nativeTurn(origin,call)).status).toBe("FAILED");
    expect(patches).toHaveLength(1);
    expect(sent).toBe(2);
  });

  it.each(["lost","unavailable","denied"] as const)("never replays the same decision after a %s response",async mode=>{
    const urlTool={name:"Fetch URL",input:JSON.stringify({url:"https://example.org/news",mode:"selective",searchPhrase:"AI"})};
    const live={...permission,subtitle:"Fetch URL",requestId:"unique"};
    const call={thread:send.thread,turnId:send.turnId,profile};
    const writes:unknown[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async (url,init)=>{
      const path=String(url).slice(origin.length+5);
      if(path==="bots/approved?messages=0")return Response.json({bot:{...profile,approvalMode:"ask",
        browserProfile:"guest",modelSelection:profile,tasks:[{threadId:"thread"}]}});
      if(path.startsWith("threads/thread/job?"))return Response.json({threadId:"thread",state:"needs-input",nodes:[]});
      if(path.startsWith("threads/thread/messages?"))return Response.json({messages:[
        {id:"q",at:1,role:"user",kind:"text",sendId:send.turnId},
        {...parent,at:2,tool:urlTool},{...card,at:3,card:live}]});
      if(path==="threads/thread/respond"){
        writes.push(JSON.parse(String(init?.body)));
        if(mode==="lost")throw Error("lost");
        return Response.json({ok:true,outcome:mode==="denied"?"rejected":"unavailable"});
      }
      throw Error("Unexpected call");
    });
    const initial=await nativeTurn(origin,{...call,manual:true,run:{since:1,request:"q",steps:[]}});
    const pending=initial.run!.pending!;
    expect(pending).toMatchObject({kind:"permission",tool:"Fetch URL",canAllow:true,input:urlTool.input});
    const behavior=mode==="denied"?"deny":"allow";
    const decided=await nativeTurn(origin,{...call,run:initial.run!,decision:{actionId:pending.id,behavior}});
    expect(decided.run!.receipts?.length??0).toBe(mode==="denied"?1:0);
    urlTool.input='{"url":"https://example.org/"}';
    const again=await nativeTurn(origin,{...call,run:decided.run!});
    expect(again.run!.pending).toBeUndefined();
    expect(writes).toEqual([{requestId:"unique",behavior}]);
    Object.assign(live,{requestId:"replacement",expired:true});
    const expired=await nativeTurn(origin,{...call,run:again.run!});
    expect(expired.run!.pending).toBeUndefined();
    expect(writes).toHaveLength(1);
  });

  it("sends while the Bot runs other threads, refuses only a busy target thread, and keeps an upstream queue flag",async()=>{
    let queued=false;
    const sent:string[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
      const path=String(url).slice(origin.length+5);
      if(path==="bots/approved?messages=0")return Response.json({bot:{...profile,approvalMode:"ask",browserProfile:"guest",
        modelSelection:profile,busy:true,tasks:[{threadId:"thread",busy:false},{threadId:"other",busy:true}]}});
      if(path.endsWith("/job"))return Response.json({now:42});
      if(path==="bots/approved/messages"){
        const {threadId}=JSON.parse(String(init?.body));sent.push(threadId);
        return Response.json(queued?{ok:true,queued:true}:{threadId});
      }
      throw Error("Unexpected call "+path);
    });
    expect((await nativeTurn(origin,send)).status).toBe("WORKING");
    expect(await nativeTurn(origin,{...send,thread:"other"})).toMatchObject({status:"FAILED"});
    queued=true;
    const later=await nativeTurn(origin,send);
    expect(later.status).toBe("WORKING");
    expect(later.run?.queued).toBe(true);
    expect(sent).toEqual(["thread","thread"]);
  });

  it("leaves a terminal request pending for the owner without responding",async()=>{
    const fetcher=vi.spyOn(globalThis,"fetch").mockImplementation(async url=>{
      const path=String(url).slice(origin.length+5);
      if(path==="bots/approved?messages=0")return Response.json({bot:{...profile,approvalMode:"ask",
        browserProfile:"guest",modelSelection:profile,tasks:[{threadId:"thread"}]}});
      if(path.startsWith("threads/thread/job?"))return Response.json({threadId:"thread",state:"needs-input",nodes:[]});
      if(path.startsWith("threads/thread/messages?"))return Response.json({messages:[
        {id:"q",at:1,role:"user",kind:"text",sendId:send.turnId},
        {...parent,at:2,tool:{name:"shell"}},{...card,at:3,card:{...permission,subtitle:"shell"}}]});
      throw Error("Unexpected call");
    });
    const result=await nativeTurn(origin,{thread:send.thread,turnId:send.turnId,profile,run:{since:1,request:"q",steps:[]}});
    expect(result.status).toBe("WAITING_APPROVAL");
    expect(result.answer).toContain("资料助手 需要你确认");
    expect(result.answer).not.toMatch(/MausBot|MonitorBot/);
    expect(fetcher.mock.calls.every(([,init])=>!init?.method)).toBe(true);
  });
});
