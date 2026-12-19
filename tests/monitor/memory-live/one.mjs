// One run of one memory scenario on its own private real chain (run.mjs starts these; it can also be run alone):
//   OMB_SOURCE=~/Desktop/bot-project/OpenMausBot FLYA_MODEL=deepseek-flash \
//     node --env-file=<main workspace>/.env tests/monitor/memory-live/one.mjs <out dir> <scenario id>
// The main session and new conversations are typed into in a real browser -> MonitorBot (server + worker) -> its own
// OpenMausBot (source read-only) -> DeepSeek. Synthetic chat only. Writes <out dir>/result.json and the raw records.
import { mkdir, writeFile, appendFile, readFile, readdir, cp } from "node:fs/promises";
import { join, resolve, relative } from "node:path";
import { install, calls, settled, inputText, restartMonitorBot, stopOwn } from "./hooks.mjs";
import { withStack, until } from "../flywheel-e2e/stack.mjs";
import { byId, everywhere } from "./scenarios.mjs";
import { evaluate } from "./checks.mjs";

const out = resolve(process.argv[2] ?? "");
const scenario = byId(process.argv[3] ?? "");
if (!process.argv[2] || !scenario) throw new Error("usage: one.mjs <out dir> <scenario id>");
await mkdir(join(out, "shots"), { recursive: true });
await install(out);
const log = (...a) => { const line = `[${new Date().toISOString()}] ${a.join(" ")}`; console.log(line); return appendFile(join(out, "run.log"), line + "\n"); };

const SETTLED = ["READY", "FAILED", "SUBMIT_UNKNOWN", "WAITING_APPROVAL"];
const TERMINAL = ["DONE", "FAILED", "NEEDS_CONFIRM", "CANCELLED", "PAUSED", "UNKNOWN"];
// Where the owner's words pass through as conversation, tasks, logs or sub-Bot machinery: a hit there is no memory.
// Everything else in the database counts, so a store the design adds later is found without changing this.
const NOT_MEMORY = /^(audit_log|outbox_events|jobs|operations|idempotency_keys|bot_api_attempts|notifications|schema_migrations)$|chat|turn|request|task|confirmation|deliver|dispatch|managed_bot|proxy_answer|goal|improvement|model_calls|tool_calls|tool_searches|channel_sends|setting_changes|setting_asks|revoke|revocation|patrol|investigation/;

const run = { scenario: scenario.id, startedAt: new Date().toISOString(), model: process.env.FLYA_MODEL ?? "deepseek-chat", turns: {}, stored: {}, steps: [] };
const transcript = [];
const seen = new Set();

async function field(ctx, chat) {
  const hash = chat === "main" ? "#chat/main" : "#chat/" + chat;
  if (!(await ctx.page.evaluate(() => location.hash)).startsWith(hash)) await ctx.page.goto(ctx.url + "/" + hash);
  const f = ctx.page.getByLabel(/给 .+ 发消息/);
  await f.waitFor({ timeout: 60_000 });
  await until("field enabled", async () => await f.isEnabled(), { timeout: 300_000, every: 500 });
  return f;
}

/** A new conversation the owner's way: the left 「+」 (新建 moni 会话); returns its id once the page has opened it. */
async function newSession(ctx) {
  const before = await ctx.page.evaluate(() => location.hash);
  await ctx.page.getByRole("button", { name: /^新建 .+ 会话$/ }).click();
  const hash = await until("new session opens", async () => {
    const h = await ctx.page.evaluate(() => location.hash);
    return h !== before && /^#chat\/(?!main)[0-9a-f-]{36}/.test(h) && h;
  }, { timeout: 60_000 });
  return hash.slice("#chat/".length, "#chat/".length + 36);
}

/** Storage right after a step: which places outside conversation, tasks and logs hold each token. */
async function storedNow(ctx, tokens) {
  const found = Object.fromEntries(tokens.map(t => [t, []]));
  const tables = (await ctx.sql(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1`))
    .map(r => r.table_name).filter(t => !NOT_MEMORY.test(t));
  for (const table of tables) for (const token of tokens) {
    const [r] = await ctx.sql(`SELECT count(*)::int AS n FROM "${table}" x WHERE x::text LIKE $1`, ["%" + token + "%"]);
    if (r.n) found[token].push(`db:${table}(${r.n})`);
  }
  // OpenMausBot: every Bot's workspace (MEMORY.md, SOUL.md, notes) but not its per-turn log, and its About me.
  const omb = join(ctx.tmp, "omb-data");
  for (const file of await walk(join(omb, "workspaces"))) {
    if (/\/memory\/log\//.test(file)) continue;
    const body = await readFile(file, "utf8").catch(() => "");
    for (const token of tokens) if (body.includes(token)) found[token].push("omb:" + relative(omb, file));
  }
  const profile = JSON.stringify(JSON.parse(await readFile(join(omb, "config.json"), "utf8").catch(() => "{}")).profile ?? {});
  for (const token of tokens) if (profile.includes(token)) found[token].push("omb:config.json profile");
  return found;
}
async function walk(dir) {
  const files = [];
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name);
    if (e.isDirectory()) files.push(...await walk(p)); else if (e.isFile()) files.push(p);
  }
  return files;
}

/** Type into the chat's real field, press 发送, wait for the answer and for the tasks this turn made to settle. */
async function say(ctx, step) {
  const begin = Date.now(), ms = {};
  const chat = step.in === "new" ? await newSession(ctx) : "main";
  ms.session = Date.now() - begin;
  const t0 = new Date(Date.now() - 1000);
  const f = await field(ctx, chat);
  ms.field = Date.now() - begin;
  await f.fill(step.say);
  await ctx.page.getByRole("button", { name: "发送", exact: true }).click();
  ms.sent = Date.now() - begin;
  const turn = await until("turn: " + step.as, async () => (await ctx.sql(`SELECT id,chat_id FROM monitor_chat_turns WHERE message=$1 AND created_at >= $2
      AND NOT (id::text = ANY($3)) ORDER BY created_at LIMIT 1`, [step.say.trim(), t0, [...seen]]))[0], { timeout: 60_000 });
  ms.turn = Date.now() - begin;
  seen.add(turn.id);
  const done = await until("answer: " + step.as, async () => {
    const [t] = await ctx.sql(`SELECT status,answer,routing FROM monitor_chat_turns WHERE id=$1`, [turn.id]);
    return SETTLED.includes(t.status) && t.answer != null && t;
  }, { timeout: 8 * 60_000, every: 700 });
  ms.answer = Date.now() - begin;
  // Tasks this turn made, in any conversation (moni's own tools may file a hand-over under the main session), each
  // waited for until it settles; a task that appears while waiting is picked up too. Steps run one after another, so
  // a task made after this step began belongs to it.
  const tasks = [], took = new Set(), deadline = Date.now() + (step.wait ?? 5) * 60_000;
  for (let round = 0; round < 4; round++) {
    const made = (await ctx.sql(`SELECT id FROM monitor_tasks WHERE created_at >= $1 ORDER BY created_at`, [t0])).filter(r => !took.has(r.id));
    if (!made.length) break;
    for (const { id } of made) {
      took.add(id);
      const read = async () => (await ctx.sql(`SELECT receipt,title,status,summary,workspace_path,parent_chat_id,native_run->>'mainTurn' IS NOT NULL AS main_query
        FROM monitor_tasks WHERE id=$1`, [id]))[0];
      const t = await until("task settles", async () => { const x = await read(); return TERMINAL.includes(x.status) && x; },
        { timeout: Math.max(5_000, deadline - Date.now()), every: 2000 }).catch(read);
      const files = t.workspace_path ? (await readdir(t.workspace_path).catch(() => [])).filter(n => !n.startsWith(".") && n !== "result.json") : [];
      tasks.push({ receipt: t.receipt, title: t.title, status: t.status, summary: t.summary, mainQuery: t.main_query,
        inChat: t.parent_chat_id === turn.chat_id ? "this" : "other", files });
    }
  }
  ms.tasks = Date.now() - begin;
  const row = { said: step.say, chat: chat === "main" ? "main" : "new:" + chat.slice(0, 8), status: done.status, answer: done.answer,
    action: done.routing?.action ?? null, tasks, ms };
  run.turns[step.as] = row;
  await log(step.as, JSON.stringify(step.say), "->", row.action, JSON.stringify(String(done.answer).slice(0, 120)), tasks.length ? "tasks " + tasks.map(t => t.receipt + ":" + t.status).join(",") : "");
  return row;
}

async function doStep(ctx, step, i) {
  const label = step.as ?? (step.restart ? "restart" : step.preference ? "preference" : "step" + (i + 1));
  if (step.say) await say(ctx, step);
  else if (step.restart) {
    const link = await restartMonitorBot(ctx);
    await ctx.page.goto(link + "#chat/main");
    await ctx.page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60_000 });
    await log("restarted MonitorBot server and worker");
  } else if (step.preference) {
    const r = await ctx.api("memory/preferences", step.preference);
    await log("preference via settings", r.status);
    if (r.status >= 300) throw new Error("save preference " + r.status + " " + JSON.stringify(r.body).slice(0, 200));
  } else throw new Error("unknown step " + JSON.stringify(step));
  run.stored[label] = await storedNow(ctx, scenario.tokens ?? []);
  run.steps.push({ label, at: new Date().toISOString() });
  transcript.push({ label, ...(run.turns[label] ?? step), stored: run.stored[label] });
  await writeFile(join(out, "transcript.json"), JSON.stringify(transcript, null, 2) + "\n");
  await ctx.page.screenshot({ path: join(out, "shots", `${String(i + 1).padStart(2, "0")}-${label}.png`) }).catch(() => undefined);
}

const started = Date.now();
await withStack(out, async ctx => {
  try { await work(ctx); } finally { await stopOwn(); }
}, { db: "flyl_memory_test" });

async function work(ctx) {
  await log("stack up", ctx.url, "omb", ctx.omb.origin, "model", ctx.omb.model, "scenario", scenario.id, "tmp", ctx.tmp);
  // Bot 设置: the owner picks the model service once.
  const status = await until("assistant status", async () => { const r = await ctx.api("chats/assistant-status"); return r.status === 200 && r.body; });
  if (!status.mainBot) {
    const made = await ctx.api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model });
    await log("main bot", made.status);
  }
  await ctx.page.reload();
  await ctx.page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60_000 });
  // Environment only (as flywheel-e2e/run.mjs): the harness runs in a sandbox, so each acceptance check asks once to run
  // unisolated. Only that card is answered, as the owner through the page, and each answer is logged.
  let approving = true;
  const approvals = [];
  const approver = (async () => {
    while (approving) {
      const cards = await ctx.sql(`SELECT id,task_id FROM monitor_confirmations WHERE state='PENDING' AND action='scope.expand'
        AND request->'grant'->'scope'->>'action'='test' AND request->>'target' LIKE '在没有沙箱隔离的情况下运行验收用的检查命令%'`).catch(() => []);
      for (const c of cards) {
        const r = await ctx.api("tasks/" + c.task_id + "/confirmations/" + c.id, { behavior: "allow" }).catch(e => ({ status: String(e) }));
        approvals.push({ at: new Date().toISOString(), task: c.task_id, card: c.id, status: r.status });
        await writeFile(join(out, "env-approvals.json"), JSON.stringify(approvals, null, 2) + "\n");
      }
      await new Promise(r => setTimeout(r, 700));
    }
  })();
  try {
    for (const [i, step] of scenario.steps.entries()) await doStep(ctx, step, i);
  } catch (e) {
    run.error = String(e?.message ?? e);
    await log("error", String(e?.stack ?? e));
    await ctx.page.screenshot({ path: join(out, "shots", "error.png") }).catch(() => undefined);
  } finally {
    approving = false;
    await approver;
  }
  await settled();
  // The record of this run before the stack goes (synthetic data only).
  const safe = p => p.catch(e => "error: " + e.message);
  await writeFile(join(out, "db-dump.json"), JSON.stringify({
    turns: await safe(ctx.sql(`SELECT c.kind,t.chat_id,t.seq,t.message,t.answer,t.status,t.routing FROM monitor_chat_turns t JOIN monitor_chats c ON c.id=t.chat_id ORDER BY t.created_at`)),
    tasks: await safe(ctx.sql(`SELECT receipt,title,status,summary,parent_chat_id,native_run->>'mainTurn' AS main_turn,created_at FROM monitor_tasks ORDER BY created_at`)),
    preferences: await safe(ctx.sql(`SELECT * FROM monitor_preferences ORDER BY updated_at`)),
    decisions: await safe(ctx.sql(`SELECT * FROM monitor_decisions ORDER BY 1`)),
    memoryAudit: await safe(ctx.sql(`SELECT action,details,occurred_at FROM audit_log WHERE action LIKE 'memory.%' ORDER BY occurred_at`)),
  }, null, 2) + "\n");
  const omb = join(ctx.tmp, "omb-data");
  for (const part of ["workspaces", "memory-journal"]) await cp(join(omb, part), join(out, "omb-memory", part), { recursive: true }).catch(() => undefined);
}

const tokens = [...new Set([...(scenario.tokens ?? []), ...scenario.checks.flatMap(c => [c.token, c.about]).filter(Boolean)])];
run.calls = calls.map(c => { const all = inputText(c); return { n: c.n, role: c.role, tokens: tokens.filter(t => all.includes(t)) }; });
run.callsByRole = run.calls.reduce((m, c) => ({ ...m, [c.role]: (m[c.role] ?? 0) + 1 }), {});
run.ms = Date.now() - started;
Object.assign(run, evaluate(scenario, run, everywhere));
await writeFile(join(out, "result.json"), JSON.stringify(run, null, 2) + "\n");
await log("result", run.pass ? "PASS" : "FAIL", run.checks.map(c => `${c.id}:${c.pass === true ? "ok" : c.pass === null ? "-" : "x"}`).join(" "));
