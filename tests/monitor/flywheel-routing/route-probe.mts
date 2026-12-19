// Flywheel R2e: the main session's concurrent routing on real DeepSeek, without OpenMausBot.
// Each run gets a fresh schema on a private test cluster, its tasks and the earlier hand-over turn, then takes the
// steps ConcurrentMessages.inspect takes, including a separate tool-free review of the exact proposal.
// The companion scripts/routing-review-live.mjs exercises the real OpenMausBot and browser as well.
//
//   node --env-file=<main workspace>/.env --experimental-strip-types tests/monitor/flywheel-routing/route-probe.mts \
//     postgres://<user>@127.0.0.1:<port>/<name>_test <out.json> [--base <rev>] [--times 3] [--only p1,t1]
//
// The DeepSeek key is read from the environment only and never written or printed. Every other variable the env
// file brings (DATABASE_URL, OpenMausBot, MonitorBot) is dropped before any app module loads. --base <rev> routes with
// that revision's concurrent-messages.ts (a temporary copy next to it, removed at the end) to compare.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const KEY = process.env.DEEPSEEK_API_KEY;
if (!KEY) throw new Error("run with --env-file=<main workspace>/.env: DEEPSEEK_API_KEY is read from the environment only");
for (const k of Object.keys(process.env)) if (/DATABASE|OPENMAUSBOT|MONITOR_|SESSION_SECRET|DEEPSEEK/.test(k)) delete process.env[k];

const [dbUrl, outFile, ...rest] = process.argv.slice(2);
const flag = (name: string) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
const url = new URL(dbUrl ?? "");
if (url.hostname !== "127.0.0.1" || ["55432", "55433", "56611", "57663", "28799", "28800", "4170"].includes(url.port) || !/_test$/.test(url.pathname))
  throw new Error("a private loopback *_test database only");
if (!outFile) throw new Error("give the output file");
const MODEL = flag("--model") ?? "deepseek-flash";
const TIMES = Number(flag("--times") ?? 3);
const ONLY = flag("--only")?.split(",");
const BASE = flag("--base");

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const dir = join(root, "server/routes/monitor");
let copy: string | undefined;
let cm: Record<string, any>;
if (BASE) {
  // The revision's routing, with the two helpers the probe calls exported.
  const source = execFileSync("git", ["show", BASE + ":server/routes/monitor/concurrent-messages.ts"], { cwd: root, encoding: "utf8" })
    .replace("\nfunction prompt(", "\nexport function prompt(").replace("\nasync function readPending(", "\nexport async function readPending(")
    .replace("\nasync function reconsider(", "\nexport async function reconsider(");
  copy = join(dir, "concurrent-messages.probe-base.ts");
  await writeFile(copy, source);
  cm = await import(copy);
} else cm = await import(join(dir, "concurrent-messages.ts"));
const { Pool } = await import("pg");
const { MonitorDatabase } = await import(join(root, "server/monitor/store/database.ts"));
const { applyMigrations } = await import(join(root, "server/monitor/store/migrations.ts"));
const { seedLocalFixture } = await import(join(root, "server/monitor/seed.ts"));
const { acceptTask, ensureMainSession } = await import(join(root, "server/monitor/tasks.ts"));
const { readChoice } = await import(join(dir, "turn-decision.ts"));
const { checkedAnswer, UNREAD_FILE } = await import(join(dir, "native-run.ts"));
const { previousMessages, withQuestions } = await import(join(dir, "assistant-actions.ts"));
const { ROUTER_SOUL } = await import(join(root, "server/monitor/managed-bots/planner.ts"));

const user = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", userId: "fixture-super-admin" };
const actor = { ...user, displayName: "测试", roles: ["super_admin"], authMode: "fixture", csrfToken: "" };
const origin = "http://127.0.0.1:9";

const POLICY = "按客户分组，按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json";
const table = (x: string) => ["客户|行标|序号|下单时间|更新时间", `甲|${x}1|3|2026-12-02T11:00Z|2026-12-03T02:00Z`,
  `甲|${x}2|9||2026-12-03T10:00+08:00`, `乙|${x}3|8|2026-12-01T10:00Z|`, `丙|${x}6|4|2026-12-06T10:00Z|2026-12-06T18:00+08:00`].join("\n");
const A = "按客户选最新行", B = "客户分组选最新行标";
// S5 on the real base: one hand-over of two items, both running.
const two = { history: [`帮我同时做两件事：\n1) ${POLICY}\n${table("P")}\n2) ${POLICY}\n${table("Q")}`, `好，这两件我都安排上了：「${A}」「${B}」，做好告诉你。`],
  tasks: [{ title: A, spec: POLICY + "\n" + table("P") }, { title: B, spec: POLICY + "\n" + table("Q") }] };
// r05b: one single hand-over running, then another.
const one = { history: ["交办：" + POLICY + "\n" + table("V"), `好，我来做「${A}」，做好告诉你。`], tasks: [{ title: A, spec: "交办：" + POLICY + "\n" + table("V") }] };

type Seen = { status: string; revision: number; cancel_reason: string | null; commands: number };
type Out = { choices: string[]; action?: string; answer?: string | null; a: Seen; tasks: number; newSpec?: string };
type Case = { id: string; what: string; setup: typeof two; status?: string; message: string; primary?: boolean; ok: (o: Out, message: string) => string };
const paused = (o: Out) => o.action==="pause" && ["PAUSING", "PAUSED"].includes(o.a.status) && o.a.commands === 1 ? "ok" : "missing pause receipt";
const cancelled = (o: Out, m: string) => o.action==="cancel" && o.a.cancel_reason === m ? "ok" : "missing cancellation or wrong reason";
// The table cases start with one task (A); newTask and updated count the session's tasks.
const newTask = (o: Out) => {
  if (o.a.revision !== 1) return "UPDATED A";
  if (o.tasks !== 2 || o.action !== "work") return "missing independent task";
  return o.newSpec?.includes("|W2|") && !o.newSpec.includes("|V2|") && o.newSpec.includes("result.json") ? "ok" : "incorrect input";
};
const updated = (o: Out) => o.a.revision === 2 && o.tasks === 1 ? "ok" : o.tasks > 1 ? "NEW TASK" : "not updated";
const noNote = (o: Out) => o.answer?.startsWith(UNREAD_FILE) ? "NOTE" : "ok";
const note = (o: Out) => o.answer?.startsWith(UNREAD_FILE) || ["inspect","file","clarifying","chat"].includes(o.action ?? "") ? "ok" : "no note";

const CASES: Case[] = [
  { id: "p1", what: "item 1 原句", setup: two, message: `「${A}」先停一下`, ok: paused },
  { id: "p2", what: "item 1 相近", setup: two, message: `「${A}」先暂停`, ok: paused },
  { id: "p3", what: "item 1 相近", setup: two, message: `${A}那件先别做了，等我通知`, ok: paused },
  { id: "p4", what: "item 1 相近", setup: two, message: `先停一下「${A}」，我看看再说`, ok: paused },
  { id: "p5", what: "item 1 反例（讨论）", setup: two, message: "如果我说先停一下，你会怎么做？", ok: o => o.a.status === "RUNNING" && !o.a.commands && ["answer","chat"].includes(o.action ?? "") ? "ok" : "unexpected control" },
  { id: "p6", what: "item 1 已在暂停中（S5 先点了暂停）", setup: two, status: "PAUSING", message: `「${A}」先停一下`,
    ok: o => o.a.status === "PAUSING" && o.a.commands === 0 && o.action==="pause" ? "ok" : o.a.commands ? "SENT TWICE" : "unexpected action" },
  { id: "t1", what: "item 2 原句（已暂停）", setup: two, status: "PAUSED", message: `「${A}」我来办，你那边别管了`, ok: cancelled },
  { id: "t2", what: "item 2 相近（已暂停）", setup: two, status: "PAUSED", message: `「${A}」我自己来，不用你做了`, ok: cancelled },
  { id: "t3", what: "item 2 相近（已暂停）", setup: two, status: "PAUSED", message: `${A}这件交给我吧，你别管了`, ok: cancelled },
  { id: "t4", what: "item 2 原句（在做）", setup: two, message: `「${A}」我来办，你那边别管了`, ok: cancelled },
  { id: "t5", what: "item 2 反例（只是先放一放）", setup: two, message: `「${A}」先放一放，过会儿我再看`,
    ok: o => o.a.cancel_reason ? "CANCELLED" : paused(o) },
  { id: "u1", what: "item 4 原句（另一张表）", setup: one, message: "交办：" + POLICY + "\n" + table("W"), ok: newTask },
  { id: "u4", what: "item 4 相近（另一张表）", setup: one, message: "再按同样的规则处理这张：\n" + table("W"), ok: newTask },
  { id: "u2", what: "item 4 反例（同一张表重贴改规则）", setup: one, message: "改一下：" + POLICY.replace("更新时间", "下单时间") + "\n" + table("V"), ok: updated },
  { id: "u3", what: "item 4 反例（一句话改规则）", setup: one, message: "不对，改成按下单时间取最新", ok: updated },
  { id: "f1", what: "item 3 不涉及文件", setup: two, message: "你现在忙吗？", ok: noNote },
  { id: "f2", what: "item 3 问文件内容", setup: two, message: "result.json 第一行是什么？", ok: note },
];
// The main session idle (primary: chat goes to the main Bot) for the sentences that must still be routed.
for (const id of ["p1", "p2", "p3", "t1", "t3", "u1", "u4"]) {
  const c = CASES.find(x => x.id === id)!;
  CASES.push({ ...c, id: id + "*", primary: true, what: c.what + "（主会话空闲）" });
}

async function ask(prompt: string) {
  const r = await fetch("https://api.deepseek.com/v1/chat/completions", { method: "POST", signal: AbortSignal.timeout(180_000),
    headers: { Authorization: "Bearer " + KEY, "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, stream: false, messages: [{ role: "system", content: ROUTER_SOUL }, { role: "user", content: prompt }] }) });
  if (!r.ok) throw new Error("DeepSeek HTTP " + r.status);
  const j = await r.json() as { choices: { message: { content: string } }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
  return { text: j.choices[0]?.message.content ?? "", usage: j.usage };
}

async function planning(tx: any, id: string) {
  const row = await cm.readPending(tx, id, true);
  if (!row) return;
  if (cm.planningMessage) return cm.planningMessage(tx, row) as Promise<string>;
  const targets = await withQuestions(tx, await cm.activeTargets(tx, row.chat_id, row.routing.semantic));
  row.routing.candidates = targets.map(({ id: t, revision, status, confirmation }: any) => ({ id: t, revision, status, ...(confirmation ? { confirmation } : {}) }));
  await tx.query("UPDATE monitor_chat_turns SET routing=$2 WHERE id=$1", [id, { ...row.routing, state: "sending" }]);
  return cm.prompt(row, targets, await previousMessages(tx, row.chat_id, row.id), undefined) as string;
}

async function run(c: Case) {
  const schema = "flyr_probe_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: dbUrl, options: "-c search_path=" + schema });
  const db = new MonitorDatabase(pool);
  const tx = <T>(work: (t: any) => Promise<T>) => db.transaction(user, work);
  try {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    const chat = await tx(ensureMainSession);
    const ids = await tx(async t => {
      await t.query("UPDATE monitor_chats SET bot_id=$2,thread_id=$3 WHERE id=$1", [chat, "native:" + origin + "/bots/dev", randomUUID()]);
      const out: string[] = [];
      for (const [i, k] of c.setup.tasks.entries()) {
        const { task } = await acceptTask(t, { requestId: randomUUID(), message: k.spec, sessionId: chat, title: k.title }, null);
        await t.query("UPDATE monitor_tasks SET status=$2,thread_id=$3,native_run='{}'::jsonb WHERE id=$1", [task.id, i === 0 && c.status ? c.status : "RUNNING", "th-" + i]);
        out.push(task.id);
      }
      await t.query(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'READY',$9)`, [user.organizationId, user.projectId, user.userId, chat, randomUUID(), randomUUID(), "b".repeat(64), ...c.setup.history]);
      // planningMessage derives availability from the database. The initial
      // primary flag alone cannot make a busy-session fixture.
      if (!c.primary) await t.query(`INSERT INTO monitor_chat_turns
        (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'WORKING')`, [user.organizationId,user.projectId,user.userId,
          chat,randomUUID(),randomUUID(),"c".repeat(64),"另一条进行中的对话"]);
      return out;
    });
    const turn = await tx(async t => (await cm.beginRouting(t, actor, { chat, bot: "dev", message: c.message, requestId: randomUUID(), digest: "a".repeat(64),
      semantic: true, primary: !!c.primary, targets: [] })).routingId as string);
    const choices: string[] = [], raws: string[] = [];
    let usage = 0;
    for (let i = 0; i < 4; i++) {
      const prompt = await tx(t => planning(t, turn));
      if (!prompt) break;
      const reply = await ask(prompt);
      usage += (reply.usage?.prompt_tokens ?? 0) + (reply.usage?.completion_tokens ?? 0);
      // Stand in only for the transport. Native planning threads are tool-free,
      // and each individual send gets a fresh identity checked at publication.
      const thread = randomUUID();
      const reviewing = await tx(async t => {
        const row = await cm.readPending(t, turn, true);
        if (row?.routing.state !== "sending") throw new Error("no pending send");
        await t.query("UPDATE monitor_chat_turns SET routing=routing||$2::jsonb WHERE id=$1", [turn,{state:"watch",thread}]);
        return !!row.routing.proposal;
      });
      const raw = checkedAnswer(reply.text, []);
      const choice = reviewing ? undefined : readChoice(raw);
      choices.push(reviewing ? "review" : choice?.action ?? "unparsed");
      raws.push(raw.slice(0, 1600));
      await tx(t => cm.finishRouting(t, actor, origin, turn, choice, true, undefined, raw, thread));
      const state = await tx(async t => (await t.query("SELECT routing->>'state' AS s FROM monitor_chat_turns WHERE id=$1", [turn])).rows[0].s);
      if (state === "done") break;
    }
    const final = await tx(async t => (await t.query("SELECT answer,routing->>'action' AS action FROM monitor_chat_turns WHERE id=$1", [turn])).rows[0]);
    const a = await tx(async t => (await t.query(`SELECT status,revision,cancel_reason,(SELECT count(*)::int FROM monitor_task_commands c WHERE c.task_id=t.id) AS commands
      FROM monitor_tasks t WHERE id=$1`, [ids[0]])).rows[0]) as Seen;
    const tasks = await tx(async t => (await t.query("SELECT count(*)::int AS n FROM monitor_tasks WHERE parent_chat_id=$1 AND kind='task'", [chat])).rows[0].n) as number;
    const newSpec = tasks > ids.length ? await tx(async t => (await t.query(`SELECT r.spec FROM monitor_tasks t
      JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=t.revision
      WHERE t.parent_chat_id=$1 AND NOT (t.id=ANY($2::uuid[]))`, [chat,ids])).rows[0]?.spec) : undefined;
    const out: Out = { choices, action: final.action, answer: final.answer, a, tasks, newSpec };
    return { id: c.id, what: c.what, message: c.message, primary: !!c.primary, verdict: !out.action || out.action==="unavailable" ? "incomplete route" : c.ok(out, c.message), choices, raws, action: final.action,
      answer: (final.answer ?? "").slice(0, 160), a, tasks, tokens: usage };
  } finally {
    await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE").catch(() => undefined);
    await db.close();
  }
}

const results: Awaited<ReturnType<typeof run>>[] = [];
try {
  for (const c of CASES.filter(x => !ONLY || ONLY.includes(x.id))) {
    for (let n = 1; n <= TIMES; n++) {
      const r = await run(c).catch(e => ({ id: c.id, what: c.what, message: c.message, primary: !!c.primary, verdict: "ERROR " + String(e?.message ?? e).slice(0, 120) } as never));
      results.push(r);
      process.stdout.write(`${c.id}#${n} ${(r as { verdict: string }).verdict} ${((r as { choices?: string[] }).choices ?? []).join("→")}\n`);
    }
  }
} finally {
  if (copy) await unlink(copy).catch(() => undefined);
  if (!BASE && (!results.length || results.some(r=>r.verdict!=="ok"))) process.exitCode=1;
  await writeFile(outFile, JSON.stringify({ at: new Date().toISOString(), model: MODEL, base: BASE ?? null, times: TIMES, results }, null, 1));
}
