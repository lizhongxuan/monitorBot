import { describe,expect,it } from "vitest";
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
    expect(bindWork([item],quote)).toBe(true);
    expect(bindWork([{...item,githubBranch:"invented"}],quote)).toBe(false);
  });
});
