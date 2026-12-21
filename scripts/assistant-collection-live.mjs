// Real browser + OpenMausBot. Only synthetic chat text may reach the model.
// Exercise a new directory request without attaching, pre-creating or modifying any case.
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import Papa from "papaparse";
import { withStack, until, sha } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";

const out = resolve("tmp/assistant-collection-" + Date.now());
console.log(out);
const stores = ["东店", "南店", "北店", "中店", "新店", "老店", "湖店", "山店", "海店", "西店"];
const time = minutes => new Date(Date.now() + minutes * 60000).toTimeString().slice(0,5);
await withStack(out, async ctx => {
  const { api, page, sql } = ctx;
  ctx.log = async () => {};
  const status = await until("assistant", async () => {
    const r = await api("chats/assistant-status");
    return r.status === 200 && r.body;
  });
  if (!status.mainBot) {
    assert.ok((await api("chats/bots/main", {instanceId:"openaiCompat",model:ctx.omb.model})).status < 300);
  }
  await page.reload();
  const dir = join(out,"local-only");
  await mkdir(join(dir,"formal"),{recursive:true});
  await mkdir(join(dir,"draft"));
  const originals = new Map();
  const write = async (name, content) => {
    const data = Buffer.from(content);
    originals.set(name,data);
    await writeFile(join(dir,name),data,{flag:"wx"});
  };
  const header = "会员编号,更新时间,内容\n";
  for(const [i,name] of stores.entries()) {
    const number = i === 0 ? "007" : i === 1 ? "7" : String(i + 20);
    await write((i===9?"draft/":"formal/")+name+".csv", header+number+",09:00,LOCAL_ONLY_"+i+"\n");
  }
  await write("formal/东店_旧.csv",header+"OLD,10:00,LOCAL_ONLY_OLD\n");
  await write("manifest.json",JSON.stringify({files:{"formal/东店.csv":{replaces:"东店_旧.csv"}}}));
  let leaks = 0;
  ctx.hold = {match(_,text) {
    if(text.includes("LOCAL_ONLY_") || text.includes("local-only/") ||
      [...originals.values()].some(b=>text.includes(b.toString("base64")))) {
      leaks++;
      throw Error("Blocked local data");
    }
    return false;
  }};
  const grace = process.argv.includes("--grace");
  const electronic = process.argv.includes("--electronic");
  const partial = process.argv.includes("--partial");
  const meeting = time(9), evidence = time(6), finish = time(11);
  const fallback = electronic ? `今天 ${meeting} 开会，已核实西店最早 ${evidence} 才交，先校对 2 分钟再打印 3 分钟。如果按时印不完，就按已确定的备用方案交本机电子版，仍需校对 2 分钟，不需要另问。绝不替我打印。` : partial ? `今天 ${meeting} 开会。已核实西店最早 ${evidence} 才交，收齐后要先校对 2 分钟再打印 3 分钟。如果按时印不完，立即告诉我，先用已交的正式表按同样要求准备一份本机合并草稿，继续等齐。不要替我打印。` : "";
  const due = time(2), stop = time(12);
  const report = grace ? time(3) : due;
  assert.ok(due < stop && time(0)<due, "test needs 12 minutes before midnight");
  const initial = await say(ctx,`今天帮我盯着本机收表文件夹，名单是${stores.join("、")}。每 1 分钟查一次，${due} ${grace ? "截止，宽限 1 分钟，宽限结束还缺谁告诉我" : "还缺谁告诉我"}，${stop} 停。正式表收齐就合成一份，按会员编号保留更新时间最新的一行，别替我催。${fallback}`);
  const supplement = await say(ctx,"来源放第一列。");
  const answer = await routed(ctx,supplement);
  console.log("turns", (await routed(ctx,initial)).action, answer.action, answer.answer);
  const cases = () => sql("SELECT state,revision,generation,directory IS NOT NULL AS permitted,collection_state AS snapshot FROM monitor_local_cases");
  const events = () => sql("SELECT kind,at,notice,evidence,superseded_at FROM monitor_local_events ORDER BY at");
  try {
    assert.equal(answer.action,"local_files");
    assert.deepEqual((await cases()).map(c=>[c.state,c.revision,c.permitted]),[["pending",0,false]]);
    await page.setViewportSize({width:360,height:800});
    await page.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"});
    const input = page.getByLabel("本机收表文件夹");
    await input.fill(dir);
    assert.match(await page.locator(".local-delivery").innerText(),/还缺谁就提醒你/);
    if (grace) assert.ok((await page.locator(".local-delivery").innerText()).includes(report+" 还缺谁"));
    await page.screenshot({path:join(out,"pending.png")});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if (partial) assert.ok((await page.locator(".local-delivery").innerText()).includes("本机草稿"));
    await page.getByRole("button",{name:"允许读取并跟进"}).click();
    await page.getByText(/正式表已收 9\/10/).waitFor({timeout:15000});
    if (partial) {
      const risk=await until("lead time",async()=>(await events()).find(e=>e.kind==="deadline_risk"),{timeout:10000});
      assert.ok(risk.notice.includes(finish));
      const draft=page.getByRole("button",{name:/收表草稿/});
      await draft.waitFor({timeout:20000});
      await draft.click();
      await page.locator("dialog.fp-viewer tbody tr").nth(8).waitFor();
      assert.match(await page.locator("dialog.fp-viewer").innerText(), /生成/);
      await page.screenshot({path:join(out,"draft.png")});
      const [stored] = await sql("SELECT content FROM monitor_chat_files WHERE request_id LIKE 'local-partial:%'");
      assert.equal(Papa.parse(stored.content.toString(),{header:true,skipEmptyLines:true}).data.length,9);
      assert.ok(!stored.content.toString().includes("LOCAL_ONLY_9"));
      assert.equal((await cases())[0].revision,0);
      await ctx.restartWorker();
      await page.reload();
      await page.getByRole("button",{name:/收表草稿/}).waitFor();
      await page.getByRole("button",{name:"停止检查"}).click();
      await until("stopped",async()=>(await cases())[0].state==="stopped");
      assert.equal((await events()).filter(e=>e.kind==="partial_ready").length,1);
      assert.equal((await events()).filter(e=>e.kind==="delivery").length,0);
      assert.equal((await events()).filter(e=>e.kind==="deadline_risk").length,1);
      if (process.argv.includes("--history")) {
        const asked=await say(ctx,"为什么西店没算进刚才的收表草稿？查一下当时的收表记录，只解释，不要重新跟进。");
        const explained=await routed(ctx,asked);
        console.log("history",explained.action,explained.answer);
        if(explained.action!=="answer") {
          const [info]=await sql("SELECT routing->'planner' AS steps, routing->>'readCollection' AS checked FROM monitor_chat_turns WHERE id=$1",[asked.id]);
          console.log("read",info.checked,info.steps?.map(step=>{
            let action;
            try {action=JSON.parse(step.raw).action;} catch {}
            return [step.verdict,action];
          }));
        }
        assert.equal(explained.action,"answer");
        const snapshot=(await events()).find(e=>e.kind==="partial_ready").evidence.collectionState;
        assert.equal(snapshot.coverageComplete,true);
        assert.equal(snapshot.members.find(m=>m.name==="西店").status,"draft");
        const [receipt]=await sql("SELECT routing->>'readCollection' AS checked FROM monitor_chat_turns WHERE id=$1",[asked.id]);
        assert.equal(receipt.checked,"true");
        assert.equal((await cases())[0].state,"stopped");
        assert.equal((await events()).filter(e=>e.kind==="delivery").length,0);
      }
      assert.equal(leaks,0);
      console.log("PASS partial", {meeting,evidence,finish,leaks});
      return;
    }
    await ctx.restartWorker();
    await page.reload();
    await page.getByText(/正式表已收 9\/10/).waitFor();
    assert.equal((await cases())[0].snapshot.formalCount,9);
    assert.equal((await events()).filter(e=>e.notice).length,0);
    if (electronic) {
      const [row]=await sql("SELECT deadline_plan FROM monitor_local_cases");
      assert.equal(row.deadline_plan.electronicSteps.length,1);
      assert.equal(row.deadline_plan.steps.length,2);
      assert.equal((await events()).filter(e=>e.kind==="deadline_risk").length,0);
    }
    console.log("approved",time(0),"due",due);
    if (process.argv.includes("--attention")) {
      const question = await say(ctx,"查一下今天有哪些事等我决定、哪些临近截止，有没查全的也告诉我。只查询。");
      const result = await routed(ctx,question);
      console.log("attention", result.action,result.answer);
      const [read] = await sql("SELECT routing->>'readAttention' AS checked FROM monitor_chat_turns WHERE id=$1",[question.id]);
      console.log("attention read",read);
      assert.equal(read.checked,"true");
      assert.equal(result.action,"answer");
      assert.equal((await cases()).length,1);
    }
    if (grace) {
      await until("deadline check during grace",async ()=>(await events()).find(e=>e.kind==="checked" &&
        new Date(e.at).toTimeString().slice(0,5)===due),{timeout:180000,every:1000});
      assert.equal((await events()).filter(e=>e.notice).length,0);
      console.log("silent during grace",due);
    }
    await until("missing once",async ()=>(await events()).find(e=>e.kind==="missing"),{timeout:210000,every:1000});
    await page.getByText(/仍缺：西店/).waitFor();
    const [missing] = (await events()).filter(e=>e.kind==="missing");
    assert.equal(new Date(missing.at).toTimeString().slice(0,5),report);
    const url = page.url();
    if (process.argv.includes("--reopen")) await page.goto("about:blank");
    await write("formal/西店.csv",header+"99,10:00,LOCAL_ONLY_NEW\n");
    const started = Date.now();
    if (process.argv.includes("--reopen")) {
      const [saved] = await until("undisplayed file", async()=>{
        const rows = await sql("SELECT id,display_state FROM monitor_local_events WHERE kind='delivery'");
        return rows.length && rows;
      },{timeout:95000,every:500});
      assert.equal(saved.display_state,"pending");
      await ctx.restartWorker();
      await page.goto(url);
      console.log("pending until reopened");
    }
    const button = page.getByRole("button",{name:"打开 合并表.csv 第 1 版"});
    await button.waitFor({timeout:90000});
    await button.click();
    await page.locator("dialog.fp-viewer tbody tr").nth(9).waitFor();
    const [f] = await sql("SELECT f.content,e.evidence FROM monitor_local_events e JOIN monitor_chat_files f ON e.file_id=f.id");
    assert.equal(f.evidence.output,sha(f.content));
    const rows = Papa.parse(f.content.toString(),{header:true,skipEmptyLines:true}).data;
    assert.equal(Object.keys(rows[0])[0],"来源");
    assert.equal(rows.length,10);
    for(const id of ["007","7","99"]) assert.ok(rows.some(r=>r.会员编号===id));
    assert.ok(!f.content.toString().includes("OLD"));
    assert.ok(!f.content.toString().includes("LOCAL_ONLY_9"));
    assert.equal((await events()).filter(e=>e.kind==="delivery").length,1);
    await until("display receipt",async()=>(await sql(
      "SELECT id FROM monitor_local_events WHERE kind='delivery' AND display_state='displayed'"))[0],{timeout:10000});
    assert.deepEqual((await events()).filter(e=>e.notice).map(e=>[e.kind,!!e.superseded_at]),[["missing",true]]);
    assert.deepEqual((await cases()).map(c=>[c.state,c.permitted]),[["done",false]]);
    for (const [name,bytes] of originals) assert.deepEqual(await readFile(join(dir,name)),bytes);
    assert.equal(leaks,0);
    assert.deepEqual(ctx.pageErrors,[]);
    await page.screenshot({path:join(out,"open.png")});
    const arrivalToOpenMs=Date.now()-started;
    if (process.argv.includes("--revise")) {
      await page.keyboard.press("Escape");
      const edit = await say(ctx,"把刚交付的合并表再做一版，只把来源移到原表列的后面，其他条件不变。保留第一版，不要再读目录。");
      const revised = await routed(ctx,edit);
      console.log("revision",revised.action,revised.answer);
      assert.equal(revised.action,"local_files");
      await page.getByRole("button",{name:"打开 合并表.csv 第 2 版"}).click();
      await page.locator("dialog.fp-viewer tbody tr").nth(9).waitFor();
      const drafts=await sql("SELECT f.content,e.evidence FROM monitor_local_events e JOIN monitor_chat_files f ON e.file_id=f.id ORDER BY e.revision");
      assert.equal(drafts.length,2);
      assert.deepEqual(drafts[0].content,f.content);
      assert.equal(drafts[1].evidence.output,sha(drafts[1].content));
      const second=Papa.parse(drafts[1].content.toString(),{header:true,skipEmptyLines:true}).data;
      assert.equal(Object.keys(second[0])[0],"会员编号");
      assert.deepEqual(second,rows);
      assert.deepEqual((await cases()).map(c=>[c.state,c.revision,c.permitted]),[["done",2,false]]);
      assert.equal(leaks,0);
      await page.screenshot({path:join(out,"revised.png")});
    }
    console.log("PASS", {arrivalToOpenMs,hash:f.evidence.output,leaks});
  } catch (error) {
    console.log(await cases(),(await events()).map(e=>e.kind));
    console.log((await sql("SELECT routing->>'state' AS state, routing->>'stage' AS stage FROM monitor_chat_turns WHERE id=$1",[supplement.id]))[0]);
    await page.screenshot({path:join(out,"failure.png")}).catch(()=>{});
    throw error;
  }
},{model:"deepseek-flash"});
