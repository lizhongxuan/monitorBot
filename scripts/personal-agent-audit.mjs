// Run manually with Node 26. No worker, model, .env, application DB or network listener.
// These are acceptance expectations. A failed check describes a gap, not an expected success.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { applyMigrations } from "../server/monitor/store/migrations.ts";
import { seedLocalFixture } from "../server/monitor/seed.ts";
import { ensureMainSession, acceptTask } from "../server/monitor/tasks.ts";
import { beginRouting, readPending, planningMessage, finishRouting } from "../server/routes/monitor/concurrent-messages.ts";
import { readChoice } from "../server/routes/monitor/turn-decision.ts";
import { requestDigest } from "../server/routes/monitor/shared.ts";
import { verify, keepAccepted, readKept } from "../server/monitor/managed-bots/acceptance.ts";
import { selectionForTask } from "../server/monitor/managed-bots/selection-input.ts";

const scope = {
  organizationId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000101",
  userId: "fixture-super-admin",
};
const actor = { ...scope, displayName: "合成成员", roles: ["super_admin"], authMode: "fixture", csrfToken: "" };
const root = await mkdtemp("/tmp/moni-personal-");
const pg = join(root, "db");
let started = false, failures = 0, total = 0;
const run = (bin, ...args) => execFileSync(bin, args, { stdio: ["ignore", "ignore", "inherit"] });
const work = quote => ({ action: "work", items: [{ kind: "task", quote }] });
const answer = text => ({ action: "answer", text });

async function probe(label, evaluate) {
  // Separate commits for arrivals, planning and publication, as in the real routing path.
  const schema = "scenario_" + total;
  const pool = new Pool({ host: root, port: 5432, database: "postgres", user: "probe_owner", ssl: false,
    options: "-c search_path=" + schema });
  const db = new MonitorDatabase(pool);
  let result;
  try {
    if (!total) await pool.query("CREATE ROLE monitor_app NOLOGIN NOSUPERUSER NOBYPASSRLS");
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    const commit = fn => db.transaction(scope, async tx => {
      await tx.query("SET LOCAL ROLE monitor_app");
      return fn(tx);
    });
    const chat = await commit(ensureMainSession);
    const query = async (sql, args = []) => (await commit(tx => tx.query(sql, args))).rows;
    const say = async (message, original) => {
      const requestId = randomUUID();
      return (await commit(tx => beginRouting(tx, actor, {
        chat, bot: "dev", message, requestId, digest: requestDigest({ chatId: chat, message, requestId }),
        targets: [], semantic: true, primary: !original, original,
      }))).routingId;
    };
    const plan = async id => {
      const prompt = await commit(async tx => planningMessage(tx, await readPending(tx, id, true)));
      assert.ok(prompt, "本轮应能规划");
      // Same transition as ConcurrentMessages.inspect after nativeSubmit.
      await query(`UPDATE monitor_chat_turns SET routing=routing || jsonb_build_object('state','watch','thread',id::text)
                   WHERE id=$1 AND routing->>'state'='sending'`, [id]);
      return prompt;
    };
    const decide = async (id, proposal, valid = true) => {
      const raw = JSON.stringify(proposal), choice = readChoice(raw);
      assert.ok(choice, "测试输入应符合协议");
      await commit(tx => finishRouting(tx, actor, "http://127.0.0.1:9", id, choice, true, undefined, raw, id));
      const {routing} = await turn(id);
      if (routing.proposal) {
        const check = await plan(id);
        const facts = JSON.parse(check.split("\n").at(-1));
        assert.deepEqual(facts.待复核提议, choice);
        const review = { valid, covered: facts.本轮原话.map((_,i)=>i+1) };
        await commit(tx => finishRouting(tx, actor, "http://127.0.0.1:9", id, undefined, true, undefined, JSON.stringify(review), id));
      }
    };
    const turn = async id => (await query("SELECT answer,routing FROM monitor_chat_turns WHERE id=$1", [id]))[0];
    const exchange = async (message, proposal, valid = true) => {
      const id = await say(message);
      await plan(id);
      await decide(id, proposal, valid);
      return turn(id);
    };
    const task = async message => (await commit(tx => acceptTask(tx, { requestId: randomUUID(), sessionId: chat, message }, null))).task;
    result = await evaluate({ query, say, plan, decide, turn, exchange, task });
  } finally {
    await db.close();
  }
  total++;
  if (!result.ok) failures++;
  console.log(result.ok ? "PASS" : "GAP ", label, JSON.stringify(result.observed));
}

try {
  run("initdb", "-D", pg, "-U", "probe_owner", "-A", "trust", "--no-locale", "-E", "UTF8");
  run("pg_ctl", "-D", pg, "-l", join(root, "postgres.log"), "-o", `-h '' -k ${root} -F`, "-w", "start");
  started = true;
  await probe("C1 文字答复遇到新消息应丢弃旧稿", async ({ say, plan, decide, turn }) => {
    const first = await say("给我想三个名字");
    await plan(first);
    const next = await say("只要一个", first);
    await decide(first, answer("甲、乙、丙"));
    const out = await turn(first);
    return { ok: !out.answer && out.routing.state === "start" && (await turn(next)).routing.state === "start",
      observed: { first: out.routing.state, reply: out.answer } };
  });

  await probe("C2 同一交办的重复回执只能创建一次", async ({ say, plan, decide, query }) => {
    const message = "生成一份客户名单.csv";
    const id = await say(message);
    await plan(id);
    await decide(id, work(message));
    await decide(id, work(message));
    const tasks = await query("SELECT status FROM monitor_tasks");
    const jobs = await query("SELECT kind FROM jobs WHERE kind='task.dispatch'");
    return { ok: tasks.length === 1 && jobs.length === 1, observed: { tasks, jobs } };
  });

  await probe("C3 单条消息没有回执时拦截同一份暂停文案", async ({ exchange, task }) => {
    await task("制作客户报表");
    const out = await exchange("暂停制作客户报表", answer("已暂停制作客户报表。"), false);
    return { ok: !out.answer && out.routing.state === "start", observed: { state: out.routing.state, reply: out.answer } };
  });

  await probe("A1 改口先到，旧提议应先重判", async ({ say, plan, decide, query, turn }) => {
    const message = "请生成客户名单.csv";
    const id = await say(message);
    await plan(id);
    const correction = await say("先别生成了，等我确认字段。", id);
    await decide(id, work(message));
    const tasks = await query("SELECT status FROM monitor_tasks");
    const jobs = await query("SELECT kind FROM jobs WHERE kind='task.dispatch'");
    return { ok: !tasks.length && !jobs.length, observed: { tasks, jobs, next: (await turn(correction)).routing.state } };
  });

  await probe("A2 合并回复不能凭空确认暂停", async ({ say, plan, decide, task, turn, query }) => {
    const t = await task("制作客户报表");
    const first = await say("你好");
    const second = await say("暂停制作客户报表", first);
    await plan(first);
    assert.deepEqual((await turn(first)).routing.batch, [second]);
    const draft = "已暂停制作客户报表。";
    await decide(first, answer(draft), false);
    const out = await turn(second);
    const [{ status }] = await query("SELECT status FROM monitor_tasks WHERE id=$1", [t.id]);
    return { ok: out.answer !== draft, observed: { status, action: out.routing.action, reply: out.answer } };
  });

  await probe("A3 未命中的遗忘请求保留无关偏好", async ({ exchange, query }) => {
    const quote = "记住我的周报用表格";
    const save = await exchange(quote, { action: "remember", items: [
      { kind: "preference", quote, topic: "周报格式", value: "周报用表格", sensitive: "无", contact: "无" },
    ] });
    assert.equal(save.routing.action, "remember");
    const pref = async () => (await query("SELECT status FROM monitor_preferences WHERE topic='周报格式'"))[0].status;
    assert.equal(await pref(), "active");
    const remove = "忘掉我的咖啡偏好";
    await exchange(remove, { action: "forget", quote: remove, topic: "咖啡", memory: 1 });
    const status = await pref();
    return { ok: status === "active", observed: { weeklyReport: status } };
  });

  await probe("A4 两个字面值不同的独立交办", async ({ task, exchange, query }) => {
    await task("生成一份编码为 AB 的标签文件");
    const next = "生成一份编码为 A B 的标签文件";
    const out = await exchange(next, work(next));
    const tasks = await query("SELECT status FROM monitor_tasks");
    return { ok: tasks.length === 2, observed: { count: tasks.length, action: out.routing.action } };
  });

  await probe("A5 单独限时检查须有截止约束或等澄清", async ({ exchange, query }) => {
    const quote = "到明天上午十点为止，每 5 分钟跑一次本机测试";
    const out = await exchange(quote, { action: "work", items: [{ kind: "watch", quote, minutes: 5, until:{quote:"明天上午十点",days:1,hour:10,minute:0} }] });
    const rows = await query(`SELECT watch_every_minutes, watch_state, t.watch_until AS until_at FROM monitor_tasks t
      LEFT JOIN monitor_follow_links l ON l.check_task_id=t.id WHERE t.kind='monitor'`);
    return { ok: rows.length ? rows.every(r => r.until_at) : out.routing.action === "clarifying",
      observed: { rows, action: out.routing.action } };
  });

  await probe("A6 同次验收重试不能认可内容不同的旧副本", async () => {
    const workspace = join(root, "work"), kept = join(root, "kept"), path = "result.csv";
    await mkdir(workspace);
    const copy = async text => {
      await writeFile(join(workspace, path), text);
      const result = await verify(workspace, [{ kind: "csv_header", path, columns: ["city"] }], 0);
      assert.equal(result.verdict, "PASSED");
      return keepAccepted(workspace, result.checks, kept);
    };
    assert.deepEqual(await copy("city\nA\n"), []);
    assert.deepEqual(await copy("city\nA\n"), []);
    const changed = await copy("city\nB\n");
    const bytes = await readKept(kept, path);
    const matches = bytes?.equals(Buffer.from("city\nB\n")) ?? false;
    return { ok: changed.includes(path) && bytes?.toString()==="city\nA\n", observed: { changed, matches } };
  });

  await probe("A7 待办总数、状态和跨页快照", async ({ task, exchange, query }) => {
    const titles = [], pages = [];
    for (const size of [0,1,32,33,100,101]) {
      while (titles.length < size) {
        const title = "汇总分店" + String(titles.length + 1).padStart(3, "0") + "月报";
        const t = await task(title);
        titles.push(title);
        const phase = [null,"PAUSED","NEEDS_CONFIRM","UNKNOWN","RUNNING"][titles.length];
        if (phase) await query("UPDATE monitor_tasks SET status=$2 WHERE id=$1", [t.id,phase]);
      }
      const {answer} = await exchange("把所有待办逐项列给我", {action:"list"});
      const lines = answer?.split("\n") ?? [];
      pages.push(lines.length-1);
      if (!lines[0]?.includes("共 "+size+" 件") || lines.length!==Math.min(size,100)+1)
        return {ok:false, observed:{pages,head:lines[0]}};
      if (size===101) {
        await task("刚插入的任务");
        const next = await exchange("继续列上一页未显示的任务", {action:"list",next:true});
        const full = answer+"\n"+next.answer;
        const ok = titles.every(t=>full.split(t).length===2) && !full.includes("刚插入的任务") &&
          ["已暂停 1 件","等你决定 1 件","状态未知 2 件","排队中 97 件"].every(s=>lines[0].includes(s));
        return {ok, observed:{pages,head:lines[0],next:next.answer}};
      }
      if (titles.some(t=>answer.split(t).length!==2)) return {ok:false,observed:{size}};
    }
  });

  await probe("A8 同一组去重条件换种说法保留逐行核对", async ({exchange,query}) => {
    const table = "\n客户|行标|序号|更新时间\n甲|a|1|2026-12-01T10:00Z\n甲|b|2|2026-12-02T10:00Z\n乙|c|3|";
    const standard = selectionForTask("按客户分组，按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json" + table);
    const quote="每个客户只保留更新时间最新的那条，若时间相同选序号最小的，没填时间的那行单独核对。输出行标到 result.json"+table;
    const rowPolicy={groupBy:["客户"],field:"更新时间",direction:"最新",tie:"小",blank:"单行",path:"result.json"};
    await exchange(quote,{action:"work",items:[{kind:"task",quote,rowPolicy}]});
    const [{spec}]=await query("SELECT spec FROM monitor_task_revisions");
    const plain=selectionForTask(spec);
    assert.equal(standard?.kind, "row_selection");
    assert.deepEqual(standard.rows.map(r => r.decision), ["other", "keep", "blank"]);
    return { ok: plain?.kind === standard.kind && JSON.stringify(plain.rows) === JSON.stringify(standard.rows),
      observed: { standard: standard.kind, plain: plain?.kind ?? plain ?? null } };
  });

  await probe("A9 插话后仍能找回未决方案的必要条件", async ({ exchange, say, plan, decide, query }) => {
    const marker = "BETA_407";
    await exchange("等我确认再生成报表。只保留代号 " + marker + " 的项目。", { action: "ask", text: "报表用 CSV 还是 XLSX？" });
    for (let i = 1; i <= 6; i++) await exchange(i + " 加一是多少？", answer(String(i + 1)));
    const message = "回到刚才的报表，用 CSV，按之前的筛选条件做。";
    const id = await say(message);
    const prompt=JSON.parse((await plan(id)).split("\n").at(-1));
    const question=prompt.近期对话.find(h=>h.pendingQuestion && h.said.includes(marker));
    const included=!!question;
    await decide(id,{action:"work",items:[{kind:"task",quote:message,contextTurns:question ? [question.轮次] : []}]});
    const rows = await query("SELECT spec FROM monitor_task_revisions");
    const handed = rows.some(row => row.spec.includes(marker));
    return { ok: included && handed, observed: { includedInRoutingPrompt: included, tasks: rows.length, includedInSpec: handed } };
  });
  console.log(`共 ${total} 项，${failures} 项未达到验收预期`);
  if (failures) process.exitCode = 1;
} finally {
  if (started) run("pg_ctl", "-D", pg, "-m", "fast", "-w", "stop");
  await rm(root, { recursive: true, force: true });
}
