// Shared by the browser regression and the opt-in OpenMausBot run. Both callers
// use disposable databases. Pass no SHA to exercise the real public GitHub reader.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { headManifest, headScope, HEAD_OBJECT } from "../server/monitor/github-head.ts";
import { writeApproved, settleTrial } from "../server/monitor/plugins.ts";
import { registerDemand } from "../server/routes/monitor/requests.ts";
import { prepareRequest } from "../server/monitor/request-analysis.ts";
import { claimJobs, completeJob } from "../server/monitor/store/repositories.ts";
import { pollCollector, evaluateSourceEvent, deliverNotification } from "../server/worker.ts";

export async function seedWatch(database,scope,repo) {
  await database.transaction(scope, async tx=>{
    const manifest = headManifest(repo);
    await writeApproved(tx,manifest,"agreed");
    await settleTrial(tx,manifest.id,{ok:true,count:1,sample:[{repository:repo,sha:"a".repeat(40)}],reason:""});
    const demand = await registerDemand(tx,{...scope, displayName:"本机用户",roles:["super_admin"],authMode:"fixture",csrfToken:""},
      {requestId:randomUUID(),title:"监控仓库",description:"监控默认分支的提交变化",scope:headScope(repo),objectType:HEAD_OBJECT,timeWindow:{}},"chat");
    const prepared = await prepareRequest(tx,String(demand.id));
    assert.notEqual(prepared.status,"GAPS");
  });
}

export async function watchFixture({database,scope,repo,config,page,url,collector}) {
  const api=async path=>{
    const response=await page.request.get(url+"/api/monitor/"+path);
    assert.equal(response.status(),200,path);
    return response.json();
  };
  const watch=async()=> (await api("rules")).items.find(r=>r.watch?.repo===repo && (!collector || r.watch.collectorId===collector))?.watch;
  const collectorId=collector ?? (await watch()).collectorId;
  const worker = {...scope,userId:"system:monitor-worker"};
  async function poll(sha, first=false, status=200, branch) {
    const current=await watch();
    const job = await database.transaction(worker,async tx=>{
      if (!first) {
        // Advance this fixture's next due time, without sleeping through each 5-minute interval.
        const updated = await tx.query("UPDATE jobs SET available_at=now() WHERE aggregate_id=$1 AND kind='collector.poll' AND status='QUEUED' AND payload->>'collectorVersion'=$2",[collectorId,String(current?.collectorVersion ?? 1)]);
        assert.equal(updated.rowCount,1);
      }
      const [job] = await claimJobs(tx,{workerId:"browser-test",kinds:["collector.poll"],limit:1,leaseMs:30000});
      assert.equal(job?.payload.collectorId,collectorId);
      return job;
    });
    const result = await pollCollector(database,worker,job,{secret:config.sessionSecret,
      ...(sha===undefined ? {} : {pluginFetch:async()=>({status,headers:{get:()=>null},text:async()=>{
        if (!branch) return JSON.stringify([{sha,author:"omitted"}]);
        const line=sha+" refs/heads/"+branch+"\n";
        return "001e# service=git-upload-pack\n0000"+(Buffer.byteLength(line)+4).toString(16).padStart(4,"0")+line+"0000";
      }})})});
    assert(await database.transaction(worker,tx=>completeJob(tx,{jobId:job.id,leaseToken:job.lease_token,result})));
    if (!collector) {
      const plan=await watch();
      assert.equal(plan.checking,false);
      const delay=status===429 ? 900000 : 300000;
      assert(Math.abs(Date.parse(plan.nextAt)-Date.now()-delay)<10000);
    }
    return result;
  }
  async function evaluate() {
    const jobs=await database.transaction(worker,tx=>claimJobs(tx,{workerId:"browser-test",kinds:["source.event.evaluate"],limit:20,leaseMs:30000}));
    assert.equal(jobs.length,1);
    const [job]=jobs;
    const result=await evaluateSourceEvent(database,worker,job);
    assert(await database.transaction(worker,tx=>completeJob(tx,{jobId:job.id,leaseToken:job.lease_token,result})));
    assert.equal(result.status,"DONE");
    assert.equal(result.results.length,1);
    return result.results[0].eventId;
  }
  async function deliver(expected=1) {
    const notifications=await database.transaction(worker,tx=>claimJobs(tx,{workerId:"browser-test",kinds:["notification.deliver"],limit:10,leaseMs:30000}));
    assert.equal(notifications.length,expected);
    for(const job of notifications) {
      const result=await deliverNotification(database,worker,job);
      assert.equal(result.status,"DELIVERED");
      assert(await database.transaction(worker,tx=>completeJob(tx,{jobId:job.id,leaseToken:job.lease_token,result})));
    }
  }
  return {api,poll,evaluate,deliver};
}
