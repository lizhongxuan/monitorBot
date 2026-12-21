import { describe,expect,it,vi } from "vitest";
import { advertisedHead, HEAD_OBJECT, headManifest, headRepository, headScope, headTarget, validBranch } from "./github-head.ts";
import { readSource, validateManifest } from "./plugins.ts";
import { bindWork,readChoice } from "../routes/monitor/turn-decision.ts";

const repo="Example/monitor";
const branch="team/分支";
const sha="c".repeat(40);
function packet(ref:string,id=sha) {
  const row=id+" "+ref+"\n";
  return (Buffer.byteLength(row)+4).toString(16).padStart(4,"0")+row;
}
const refs="001e# service=git-upload-pack\n0000"+packet("HEAD\0symref=HEAD:refs/heads/main")+
  packet("refs/tags/"+branch,"d".repeat(40))+packet("refs/heads/"+branch+"-next","b".repeat(40))+
  packet("refs/heads/"+branch)+"0000";

describe("GitHub public branch source",()=>{
  it("separates quota from access failure using only bounded HTTP metadata",async()=>{
    const now=Date.UTC(2026,1,1);
    const clock=vi.spyOn(Date,"now").mockReturnValue(now);
    try {
      const failure=async (status:number,headers:Record<string,string>={})=>
        (await readSource(headManifest(repo,branch),{},async()=>new Response("private",{status,headers}))).failure;
      expect(await failure(403)).toEqual({kind:"access_denied",status:403});
      expect(await failure(403,{"X-RateLimit-Remaining":"0","X-RateLimit-Reset":String(now/1000+700),"Retry-After":"600"}))
        .toMatchObject({kind:"rate_limit",retryAt:now+700000});
      expect(await failure(429,{"Retry-After":"invalid"})).toMatchObject({kind:"rate_limit",retryAt:now+900000});
      expect(await failure(429,{"Retry-After":"99999999"})).toMatchObject({retryAt:now+86400000});
      expect(await failure(503,{"Retry-After":new Date(now+600000).toUTCString()})).toMatchObject({retryAt:now+600000});
      const {readDigest}=await import("./github-digest.ts");
      for (const throttleHistory of [false,true]) {
        await expect(readDigest({repo,branch,at:"09:00"},undefined,async url=>
          throttleHistory && url.startsWith("https://github.com/") ? new Response(refs) :
            new Response(null,{status:429,headers:{"Retry-After":"3600"}})
        )).rejects.toMatchObject({failure:{kind:"rate_limit",status:429,retryAt:now+3600000}});
      }
    } finally { clock.mockRestore(); }
  });
  it("binds an exact branch to an immutable source and strips unrelated refs",async()=>{
    const m=headManifest(repo,branch);
    expect(validateManifest(m)).toEqual({ok:true,manifest:m});
    expect(headTarget(HEAD_OBJECT,headScope(repo,branch))).toBe(repo);
    expect(headTarget(HEAD_OBJECT,{...headScope(repo),branch})).toBeUndefined();
    expect(headRepository({...m,provides:{...m.provides,branch:"main"}})).toBeUndefined();
    expect(headRepository({...m,needs:["TOKEN"]})).toBeUndefined();
    expect(m.id).not.toBe(headManifest(repo).id);
    expect(m.id).not.toBe(headManifest(repo,"Team/分支").id);
    const result=await readSource(m,{},async(url,init)=>{
      expect(url).toBe("https://github.com/"+repo+".git/info/refs?service=git-upload-pack");
      expect(init.headers.authorization).toBeUndefined();
      expect(init.redirect).toBe("error");
      return {status:200,text:async()=>refs};
    });
    expect(result.sample).toEqual([{repository:repo,sha,branch}]);
  });
  it("does not fall back to HEAD, a tag, a prefix or a partial response",()=>{
    expect(advertisedHead(refs,"team")).toBeNull();
    expect(advertisedHead(refs,"Team/分支")).toBeNull();
    expect(advertisedHead(refs.replace(packet("refs/heads/"+branch),""),branch)).toBeNull();
    expect(advertisedHead(refs.slice(0,-4),branch)).toBeUndefined();
    expect(advertisedHead(refs.slice(0,-4)+packet("refs/heads/"+branch)+"0000",branch)).toBeUndefined();
    for (const raw of ["","-n","..","main~1","refs/heads/main","foo//a","a/..","a.lock","a/.b","foo@{0}","a b","a\nb","a*","./x","a\\b","a:1","a\u202eb"]) {
      expect(validBranch(raw),raw).toBe(false);
      expect(()=>headManifest(repo,raw)).toThrow();
    }
  });
  it("delivers a daily edition from an exact public head, never a failed/partial read as an empty day",async()=>{
    const {nextDigestAt,readDigest}=await import("./github-digest.ts");
    const now=Date.parse("2026-12-20T00:59:00Z");
    const at="09:00";
    expect(nextDigestAt(at,now)).toBe(now+60000);
    expect(nextDigestAt(at,now+60000)).toBe(now+60000+86400000);
    const target={repo,branch,at};
    const previous="e".repeat(40);
    const row=(id:string)=>({sha:id,commit:{message:"标题\n正文",committer:{date:new Date(now).toISOString()}}});
    const read=(rows:unknown)=>async (url:string)=>({status:200,text:async()=>url.startsWith("https://github.com/") ? refs : JSON.stringify(rows)});
    expect(await readDigest(target,previous,read([row(sha),row(previous)]),now))
      .toEqual({sha,label:"自上次简报以来 · 1 条提交",commits:[{sha,title:"标题"}]});
    expect((await readDigest(target,sha,read(null),now)).label).toContain("没有新提交");
    expect((await readDigest(target,previous,read([row(sha)]),now)).label).toContain("未找到上次提交");
    expect((await readDigest(target,undefined,read([row(sha)]),now+86400001)).label).toContain("没有新提交");
    for (const bad of [null,[],[{}],[row(previous)],[row(sha),row(sha)]])
      await expect(readDigest(target,undefined,read(bad),now)).rejects.toThrow("没有读到完整");
  });

  it("keeps a commit arriving during the first public read, but excludes future timestamps",async()=>{
    const {readDigest}=await import("./github-digest.ts");
    const start=Date.parse("2026-12-20T00:58:00Z");
    const clock=vi.spyOn(Date,"now").mockReturnValue(start);
    const row=(id:string,ms:number)=>({sha:id,commit:{message:"更新",committer:{date:new Date(start+ms).toISOString()}}});
    try {
      const edition=await readDigest({repo,branch,at:"09:00"},undefined,async url=>{
        clock.mockReturnValue(start+1000);
        return {status:200,text:async()=>url.startsWith("https://github.com/") ? refs :
          JSON.stringify([row(sha,500),row("e".repeat(40),5000)])};
      });
      expect(edition.commits).toEqual([{sha,title:"更新"}]);
    } finally { clock.mockRestore(); }
  });

  it("requires a valid, bounded citation from the isolated summary model",async()=>{
    const {readPoints}=await import("./managed-bots/commit-brief.ts");
    const point={text:"简化查询权限审核",source:2};
    expect(readPoints(JSON.stringify([point]),2)).toEqual([point]);
    expect(readPoints(JSON.stringify([point]),1)).toBeUndefined();
    expect(readPoints(JSON.stringify([{...point,source:0}]),2)).toBeUndefined();
    expect(readPoints(JSON.stringify([{...point,text:"https://example.com"}]),2)).toBeUndefined();
    expect(readPoints("[]",2)).toBeUndefined();
  });

  it("keeps the model's selection grounded in the owner's branch name",()=>{
    const quote="盯 "+repo+" 的 "+branch+" 分支";
    const item={kind:"monitor" as const,quote,object:repo,githubRepo:repo,githubBranch:branch};
    const plan=(extra:object)=>readChoice(JSON.stringify({action:"work",items:[{...item,...extra}]}));
    expect(plan({})).toMatchObject({items:[item]});
    expect(plan({githubBranch:"refs/heads/main"})).toBeUndefined();
    expect(plan({githubWatch:1,githubBranch:undefined})).toBeUndefined();
    expect(plan({githubWatch:1,githubNew:true})).toBeUndefined();
    expect(plan({githubWatch:1,githubDefault:true,githubBranch:undefined})).toMatchObject({items:[{githubDefault:true}]});
    expect(plan({githubWatch:0})).toBeUndefined();
    expect(plan({githubDailyAt:"09:00"})).toMatchObject({items:[{githubDailyAt:"09:00"}]});
    for (const extra of [{githubWatch:1},{githubNew:true},{githubBranch:undefined},{githubDailyAt:"24:00"},{githubDailyAt:"09:60"}])
      expect(plan({githubDailyAt:"09:00",...extra})).toBeUndefined();
    expect(bindWork([item],quote)).toBe(true);
    expect(bindWork([{...item,githubBranch:"invented"}],quote)).toBe(false);
  });
});
