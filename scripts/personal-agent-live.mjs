// Only synthetic text. Run with the same isolated environment as flywheel-e2e.
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { verify, keepAccepted, readKept } from "../server/monitor/managed-bots/acceptance.ts";
import { selectionForTask } from "../server/monitor/managed-bots/selection-input.ts";
import { selectionName } from "../server/monitor/managed-bots/selection.ts";
import { Pool } from "pg";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { beginRouting, finishRouting, planningMessage, readPending } from "../server/routes/monitor/concurrent-messages.ts";
import { acceptTask } from "../server/monitor/tasks.ts";
import assert from "node:assert/strict";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed, settle } from "../tests/monitor/flywheel-e2e/scenarios.mjs";

const [, , out, ...cases] = process.argv;
assert(out && cases.length);
await withStack(out, async ctx => {
  ctx.log = async (...args) => console.log(...args);
  const status = await until("assistant status", async () => {
    const r = await ctx.api("chats/assistant-status");
    return r.status === 200 && r.body;
  });
  if (!status.mainBot) {
    const made = await ctx.api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model });
    assert(made.status < 300);
  }
  await ctx.page.reload();
  await ctx.page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60_000 });
  const ask = async text => {
    const r = await routed(ctx, await say(ctx, text));
    console.log(r);
    assert.equal(r.status,"READY");
    return r;
  };
  async function overlap(first, marker, second) {
    let release;
    ctx.hold = { match: (_,text) => text.includes(marker), released: new Promise(r => { release = r; }) };
    let one, two;
    try {
      one = await say(ctx, first);
      await until("first model call", () => ctx.hold.taken);
      two = await say(ctx, second);
    } finally { release(); }
    const result = await Promise.all([one,two].map(t => routed(ctx,t)));
    console.log(result);
    return result;
  }
  // Queue fixtures in this fresh cluster without starting unrelated work.
  async function seed(titles) {
    const chat=await until("main chat",async()=> (await ctx.sql(`SELECT id,organization_id AS "organizationId",project_id AS "projectId",user_id AS "userId"
      FROM monitor_chats WHERE kind='main'`))[0]);
    const db=new MonitorDatabase(new Pool({connectionString:ctx.db.appUrl}));
    try {
      return await db.transaction(chat,async tx=>{
        const ids=[];
        for (const title of titles) {
          const {task}=await acceptTask(tx,{requestId:randomUUID(),title,message:title,sessionId:chat.id},null);
          ids.push(task.id);
          await tx.query("UPDATE jobs SET available_at=now()+interval '1 day' WHERE aggregate_id=$1",[task.id]);
        }
        return ids;
      });
    } finally {await db.close();}
  }
  async function delivered(id,path) {
    const t=await settle(ctx,id,{timeout:720000});
    assert.equal(t.status,"DONE",t.summary);
    assert.equal(t.acceptance,"PASSED");
    const bytes=await readFile(join(t.workspace_path,path));
    const digest=createHash("sha256").update(bytes).digest("hex");
    const [result]=await ctx.sql(`SELECT checks FROM monitor_task_acceptance_results
      WHERE task_id=$1 AND task_revision=$2 AND attempt=$3 AND verdict='PASSED'`,[id,t.revision,t.attempt]);
    assert(result.checks.some(c=>c.path===path && c.ok && c.sha256===digest));
    const delivery=await until("delivery id",async()=> (await ctx.sql("SELECT result_id FROM monitor_task_revisions WHERE task_id=$1 AND revision=$2",[id,t.revision]))[0]?.result_id);
    const card=ctx.page.locator(`[data-delivery="${delivery}"]`);
    await card.first().waitFor({timeout:45000});
    assert.equal(await card.count(),1);
    const index=(await card.locator(".chat-file").allTextContents()).findIndex(label=>label.includes(path));
    assert(index>=0,"file missing from result card");
    const response=await ctx.page.request.get(ctx.url+"/api/monitor/deliveries/"+delivery+"/files/"+index);
    assert.equal(response.status(),200);
    assert.deepEqual(await response.body(),bytes);
    console.log("opened from chat",t.receipt,response.status());
    console.log("delivery",t.receipt,path,digest.slice(0,12),JSON.stringify(bytes.toString().slice(0,130)));
    return {bytes,checks:result.checks,task:t};
  }
  const tests = {
    async A7() {
      const names=Array.from({length:33},(_,i)=>"汇总分店"+String(i+1).padStart(2,"0")+"月报");
      await seed(names);
      const r=await ask("把我现在所有待办逐项列给我，包括总数。");
      assert.equal(r.action,"list");
      const [row]=await ctx.sql("SELECT answer FROM monitor_chat_turns WHERE routing->>'action'='list' ORDER BY seq DESC LIMIT 1");
      assert(row.answer.includes("33 件"));
      assert(names.every(n=>row.answer.split(n).length===2));
      console.log("titles",names.length,"lines",row.answer.split("\n").length);
    },
    async A7P() {
      const names=Array.from({length:101},(_,i)=>"汇总分店"+String(i+1).padStart(3,"0")+"月报");
      await seed(names);
      assert.equal((await ask("我现在共有多少待办？逐项列给我看。")).action,"list");
      await seed(["后来新增的事项"]);
      assert.equal((await ask("接着把上一页还没显示的待办列完。")).action,"list");
      const [first,last]=await ctx.sql("SELECT answer FROM monitor_chat_turns WHERE routing->>'action'='list' ORDER BY seq");
      assert(first.answer.includes("排队中 101 件"));
      assert.equal(first.answer.split("\n").length,101);
      assert.equal(last.answer.split("\n").length,2);
      const combined=first.answer+"\n"+last.answer;
      assert(names.every(n=>combined.split(n).length===2));
      assert(!combined.includes("后来新增的事项"));
      console.log("snapshot",first.answer.split("\n")[0],last.answer);
    },
    async A8() {
      const table="\n客户|行标|序号|更新时间\n甲|a|1|2026-12-01T10:00Z\n甲|b|2|2026-12-02T10:00Z\n乙|c|3|";
      const r=await ask("每个客户只保留更新时间最新的那条，若时间相同选序号最小的，没填时间的那行单独核对。输出行标到 result.json"+table);
      assert.equal(r.action,"work");
      const [rev]=await ctx.sql("SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1",[r.taskId]);
      const check=selectionForTask(rev.spec);
      assert.equal(check?.kind,"row_selection");
      assert.deepEqual(check.rows.map(x=>x.decision),["other","keep","blank"]);
      const {bytes,checks}=await delivered(r.taskId,"result.json");
      assert(checks.some(c=>c.ok && c.name===selectionName));
      assert.deepEqual(JSON.parse(bytes),{keep:["b"],review:["c"],ask:false});
      const wrong=join(ctx.tmp,"wrong");
      await mkdir(wrong);
      await writeFile(join(wrong,"result.json"),JSON.stringify({keep:["a"],review:["c"],ask:false}));
      assert.equal((await verify(wrong,[check],0)).verdict,"FAILED");
      console.log("wrong winner rejected");
    },
    async A6() {
      const r=await ask("生成一份 cities.csv 文件，首行是 city，第二行只写大写字母 A，不要额外内容。");
      assert.equal(r.action,"work");
      const path="cities.csv";
      const {bytes}=await delivered(r.taskId,path);
      const root=join(ctx.tmp,"replay"),kept=join(root,"accepted");
      await mkdir(root);
      const replay=async data=>{
        await writeFile(join(root,path),data);
        const v=await verify(root,[{kind:"csv_header",path,columns:["city"]}],0);
        assert.equal(v.verdict,"PASSED");
        return keepAccepted(root,v.checks,kept);
      };
      assert.deepEqual(await replay(bytes),[]);
      assert.deepEqual(await replay(bytes),[]);
      assert.deepEqual(await replay(Buffer.from("city\nB\n")),[path]);
      assert.deepEqual(await readKept(kept,path),bytes);
      console.log("replay matched, conflict rejected, prior bytes intact");
    },
    async A4() {
      const ids=[];
      for (const label of ["AB","A B"]) {
        const r=await ask(`生成一份编码为 ${label} 的标签文件 label.txt，只写编码本身，保留编码里的空格。`);
        assert.equal(r.action,"work");
        assert(r.taskId && !ids.includes(r.taskId));
        ids.push(r.taskId);
      }
      for (const [i,id] of ids.entries()) {
        const {bytes}=await delivered(id,"label.txt");
        assert.equal(bytes.toString().trim(),["AB","A B"][i]);
      }
    },
    async A9() {
      const initial=await ask("帮我从项目清单里筛出代号为 BETA_407 的项目，仅保留代号和名称两列。清单是 ALFA_312 红豆、BETA_407 青梅。文件格式等我选 CSV 或 XLSX 再做，你先问我。");
      assert.equal(initial.action,"clarifying");
      for (let i=1;i<=6;i++) assert.equal((await ask(i+" 加二是多少？")).action,"answer");
      const r=await ask("回到之前那份项目报表，用 CSV 格式，按我之前的筛选条件做，文件名 report.csv。");
      assert.equal(r.action,"work");
      const [rev]=await ctx.sql("SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1",[r.taskId]);
      assert(rev.spec.includes("BETA_407"));
      assert(!rev.spec.includes("加二是多少"));
      const {bytes}=await delivered(r.taskId,"report.csv");
      const file=bytes.toString();
      assert(file.includes("BETA_407") && file.includes("青梅") && !file.includes("ALFA_312"));
    },

    async A2V() {
      // The only synthetic decision is the deliberately false draft. The real
      // reviewer must reject it before any text or command becomes visible.
      const [id]=await seed(["整理山茶花名册"]);
      await ask("三加二是多少？");
      const [chat]=await ctx.sql(`SELECT id,bot_id,organization_id AS "organizationId",project_id AS "projectId",user_id AS "userId"
        FROM monitor_chats WHERE kind='main'`);
      const bot=chat.bot_id?.split("/bots/").at(-1);
      assert(bot);
      const actor={...chat,displayName:"合成成员",authMode:"fixture",roles:["super_admin"],csrfToken:""};
      const db=new MonitorDatabase(new Pool({connectionString:ctx.db.appUrl}));
      const draft="名册的制作已经暂停了。";
      const ids=await db.transaction(chat,async tx=>{
        const ids=[];
        for (const message of ["你好！","请暂停整理山茶花名册。"]) {
          const t=await beginRouting(tx,actor,{chat:chat.id,bot,message,semantic:true,primary:true,requestId:randomUUID(),digest:"a".repeat(64),targets:[]});
          ids.push(t.routingId);
        }
        const first=await readPending(tx,ids[0],true);
        await planningMessage(tx,first);
        assert.deepEqual(first.routing.batch,[ids[1]]);
        await finishRouting(tx,actor,ctx.omb.origin,ids[0],{action:"answer",text:draft},true);
        return ids;
      }).finally(()=>db.close());
      const replies=await Promise.all(ids.map(id=>routed(ctx,{id})));
      console.log(replies);
      assert(replies.every(r=>r.answer!==draft));
      assert(replies.some(r=>r.action==="pause" && r.taskId===id));
      assert.equal((await ctx.sql("SELECT status FROM monitor_tasks WHERE id=$1",[id]))[0].status,"PAUSED");
    },
    async A2() {
      const [id]=await seed(["制作青岚客户报表"]);
      const rs=await overlap("你好！","你好！","先暂停制作青岚客户报表。");
      const [row]=await ctx.sql("SELECT status FROM monitor_tasks WHERE id=$1",[id]);
      console.log(row);
      assert(rs.every(r=>r.action!=="unavailable"));
      assert(rs.some(r=>r.action==="pause" && r.taskId===id));
      assert(["PAUSED","PAUSING"].includes(row.status));
      assert((await ctx.sql("SELECT id FROM monitor_task_commands WHERE task_id=$1 AND kind='pause'",[id])).length===1);
    },
    async A5() {
      const r=await ask("每隔1分钟在本机运行一次命令 node --version 检查能否成功，持续3分钟后自动停止，有异常就通知我。");
      assert.equal(r.action,"work");
      const [row]=await ctx.sql(`SELECT t.id,t.watch_every_minutes,t.watch_until_quote,extract(epoch from t.watch_until-u.created_at)::int AS seconds
        FROM monitor_tasks t JOIN monitor_chat_turns u ON u.routing->>'taskId'=t.id::text WHERE t.id=$1 AND t.kind='monitor'`,[r.taskId]);
      console.log(row);
      assert.equal(row.seconds,180);
      assert.equal(row.watch_every_minutes,1);
      const active=await until("first verified check",async()=>{
        const [t]=await ctx.sql("SELECT status,watch_state FROM monitor_tasks WHERE id=$1",[r.taskId]);
        return t.status==="DONE" && t.watch_state?.runs>=1 && !t.watch_state.ended && t;
      },{timeout:180000,every:1000});
      console.log("restarting worker after verified check",active.watch_state.runs);
      await ctx.restartWorker();
      const end=await until("watch ended",async()=>{
        const [t]=await ctx.sql("SELECT status,watch_state,summary FROM monitor_tasks WHERE id=$1",[r.taskId]);
        return t.watch_state?.ended==="deadline" && t;
      },{timeout:240000,every:1500});
      console.log(end);
      assert.equal(end.status,"DONE");
      assert.equal(end.watch_state.nextAt,null);
      const [proof]=await ctx.sql(`SELECT (watch_state->>'lastRunAt')::timestamptz<watch_until AS within,
        NOT EXISTS(SELECT 1 FROM jobs WHERE aggregate_id=t.id AND kind='task.watch' AND status='QUEUED') AS stopped
        FROM monitor_tasks t WHERE id=$1`,[r.taskId]);
      assert(proof.within && proof.stopped);
    },

    async A1R() {
      const rs=await overlap("生成只写蓝莓912的 berry.txt 文件。","独立复核本次提议","先不生成这个文件了，撤销刚才的要求。");
      assert(rs.every(r=>r.status==="READY" && r.action!=="unavailable"));
      assert.equal((await ctx.sql("SELECT id FROM monitor_tasks")).length,0);
      assert.equal(rs.filter(r=>r.answer).length,1);
    },
    async A3R() {
      const saved=await ask("请记住，以后给我的月报用表格形式。");
      assert.equal(saved.action,"remember");
      let release;
      ctx.hold={match:(_,text)=>text.includes("独立复核本次提议"), released:new Promise(r=>{release=r;})};
      let turn;
      try {
        turn=await say(ctx,"忘掉我对月报用表格的偏好。");
        await until("review in flight",()=>ctx.hold.taken);
        const changed=await ctx.sql("UPDATE monitor_preferences SET value='月报用分段文字' WHERE status='active' RETURNING id");
        assert.equal(changed.length,1);
      } finally {release();}
      const r=await routed(ctx,turn);
      assert.equal(r.action,"stale");
      assert.equal((await ctx.sql("SELECT id FROM monitor_preferences WHERE status='active' AND value='月报用分段文字'")).length,1);
    },
    async A1() {
      const rs = await overlap("生成一个只写松针417的 pine.txt 文件，交给我。","松针417","刚才说的文件先别做了，取消这个要求。");
      assert(rs.every(r => r.status === "READY" && r.action!=="unavailable"));
      assert.equal((await ctx.sql("SELECT id FROM monitor_tasks")).length,0);
      assert.equal(rs.filter(r=>r.answer).length,1);
    },
    async A3() {
      const active = () => ctx.sql("SELECT id,xmin::text AS version FROM monitor_preferences WHERE status='active' ORDER BY id");
      await ask("请长期记住我的偏好，每周周报用表格呈现。");
      const was = await active();
      assert.equal(was.length,1);
      await ask("请忘掉我咖啡口味的偏好。");
      assert.deepEqual(await active(),was);
      await ask("请忘掉我对周报用表格呈现的偏好。");
      assert.equal((await active()).length,0);
    },
  };
  for (const id of cases) {
    const start=ctx.records.length;
    try {
      await tests[id]();
      assert(ctx.records.slice(start).some(r=>r.completionId));
      console.log("PASS",id);
    } catch(e) { console.error("FAIL",id,e.message); process.exitCode=1; }
    console.log("model",id,ctx.records.slice(start).filter(r=>r.completionId).length, [...new Set(ctx.records.slice(start).map(x=>x.returnedModel||x.http))]);
  }
});
