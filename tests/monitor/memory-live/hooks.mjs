// What tests/monitor/flywheel-e2e/stack.mjs (the flywheel line's file, imported unchanged) does not offer yet, added
// from outside so that file stays as it is:
//   1. the run's private folder is /tmp/flyl-* (this line's prefix) instead of /tmp/flya-*;
//   2. every model call's request and answer go to prompts.jsonl / responses.jsonl (synthetic chat only, no headers);
//   3. MonitorBot's server and worker restart on the same port and database.
// shortcut: 1 and 3 rebind node builtins that stack.mjs imports (module.syncBuiltinESMExports), 2 wraps globalThis.fetch,
// which the relay calls. Once stack.mjs takes options.tmpPrefix / options.onModelCall and returns ctx.restartServer
// (the handover has the patch), use those and drop these wrappers.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { appendFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
const fsPromises = require("node:fs/promises");

/** Every process stack.mjs (or this file) started: { cmd, args, options, child }. */
export const spawned = [];
/** Every model call: { n, at, requestHash, model, stream, tools, messages, role }; answers land in said / toolCalls. */
export const calls = [];
const pending = new Set();
/** Servers this file started (stack.mjs does not know them, so they are stopped here). */
const own = [];

export async function install(out) {
  const mkdtemp = fsPromises.mkdtemp;
  // MEMORY_LIVE_TMP lets two lines run side by side with their own folders (default /tmp/flyl-).
  const mine = process.env.MEMORY_LIVE_TMP || "/tmp/flyl-";
  fsPromises.mkdtemp = (prefix, ...rest) => mkdtemp.call(fsPromises, prefix === "/tmp/flya-" ? mine : prefix, ...rest);
  const spawn = childProcess.spawn;
  childProcess.spawn = function (cmd, args, options) {
    const child = spawn.call(this, cmd, args, options);
    spawned.push({ cmd, args, options, child });
    return child;
  };
  syncBuiltinESMExports();
  assert.equal((await import("node:fs/promises")).mkdtemp, fsPromises.mkdtemp, "mkdtemp not rebound");
  assert.equal((await import("node:child_process")).spawn, childProcess.spawn, "spawn not rebound");

  const realFetch = globalThis.fetch;
  let seq = 0;
  globalThis.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    if (init?.method !== "POST" || !url.startsWith("https://api.deepseek.com/") || !url.includes("/chat/completions")) return realFetch(input, init);
    const body = Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body ?? ""));
    let obj = {};
    try { obj = JSON.parse(body.toString()); } catch { /* recorded as is */ }
    const call = { n: ++seq, at: new Date().toISOString(), requestHash: createHash("sha256").update(body).digest("hex"), model: obj.model,
      stream: !!obj.stream, tools: (obj.tools ?? []).map(t => t.function?.name ?? t.name).filter(Boolean), messages: obj.messages ?? [] };
    call.role = roleOf(call);
    calls.push(call);
    await appendFile(join(out, "prompts.jsonl"), JSON.stringify(call) + "\n");
    const res = await realFetch(input, init);
    const job = res.clone().text().then(raw => {
      Object.assign(call, answerOf(raw, call.stream), { http: res.status });
      return appendFile(join(out, "responses.jsonl"), JSON.stringify({ n: call.n, role: call.role, requestHash: call.requestHash, http: res.status,
        said: call.said, toolCalls: call.toolCalls }) + "\n");
    }).catch(e => appendFile(join(out, "responses.jsonl"), JSON.stringify({ n: call.n, error: String(e?.message ?? e) }) + "\n"));
    pending.add(job);
    job.finally(() => pending.delete(job));
    return res;
  };

  // A kill of the harness also stops the servers started here (stack.mjs stops its own).
  const stopOwn = () => { for (const c of own) if (c.exitCode === null && c.signalCode === null) c.kill("SIGTERM"); };
  process.once("SIGTERM", stopOwn);
  process.once("SIGINT", stopOwn);
  process.once("exit", stopOwn);
}

/** Wait until every answer seen so far is written down. */
export const settled = () => Promise.allSettled([...pending]);

const text = c => typeof c === "string" ? c : Array.isArray(c) ? c.map(p => p?.text ?? (typeof p === "string" ? p : JSON.stringify(p))).join("\n") : c == null ? "" : JSON.stringify(c);
/** A call's whole input as one string (system, user, assistant and tool messages). */
export const inputText = call => call.messages.map(m => text(m.content) + (m.tool_calls ? JSON.stringify(m.tool_calls) : "")).join("\n");

/**
 * Who made a model call, read from the call itself (no MonitorBot code imported):
 *   sub-bot       OpenCode (the sub-Bot's engine): has file tools
 *   sub-bot-plan  the planning Bot planning a sub-Bot (spec.ts planPrompt)
 *   router        the per-turn planner that picks the action for a chat message (concurrent-messages.ts prompt)
 *   main-bot      moni itself: has MonitorBot's tools (moni_find / moni_call)
 *   omb-memory    OpenMausBot's own memory capture
 *   planner-other the planning Bot's other jobs (titles, reviews, acceptance); other = anything else
 */
export function roleOf(call) {
  const tools = new Set(call.tools);
  const all = inputText(call);
  if (["write", "edit", "read", "bash", "shell", "glob", "grep"].some(t => tools.has(t))) return "sub-bot";
  if (all.includes("子 Bot 规格 JSON Schema")) return "sub-bot-plan";
  if (all.includes("为主助手决定如何回复用户") || all.includes("只判断两条请求的交付关系")) return "router";
  if (all.includes("CAPTURE step of a memory system")) return "omb-memory";
  if (call.tools.some(t => /moni_(find|call)$/.test(t))) return "main-bot";
  const system = text(call.messages.find(m => m.role === "system")?.content);
  if (system.includes("You are moni·规划")) return "planner-other";
  if (/You are moni\b/.test(system)) return "main-bot";
  return "other";
}

/** The answer text and tool calls of one completion (streamed or not). */
export function answerOf(raw, stream) {
  let said = "";
  const tools = new Map();
  for (const line of stream ? raw.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()) : [raw]) {
    if (!line || line === "[DONE]") continue;
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    const choice = item.choices?.[0];
    const part = choice?.delta ?? choice?.message ?? {};
    said += part.content ?? "";
    for (const [i, tc] of (part.tool_calls ?? []).entries()) {
      const at = tc.index ?? i, prev = tools.get(at) ?? { name: "", arguments: "" };
      tools.set(at, { name: prev.name + (tc.function?.name ?? ""), arguments: prev.arguments + (tc.function?.arguments ?? "") });
    }
  }
  return { said, toolCalls: [...tools.values()] };
}

async function stopChild(p, ms = 8000) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return;
  p.kill("SIGTERM");
  await Promise.race([once(p, "exit"), sleep(ms)]);
  if (p.exitCode === null && p.signalCode === null) { p.kill("SIGKILL"); await once(p, "exit").catch(() => undefined); }
}

/**
 * Restart MonitorBot: stop the server, restart the worker (stack.mjs ctx.restartWorker), start the server again with
 * the command and environment stack.mjs gave it (same port, database, homes). Returns the new launch link.
 */
export async function restartMonitorBot(ctx) {
  const last = file => spawned.filter(s => s.args?.some(a => String(a).endsWith(file))).at(-1);
  const server = last("server/main.ts");
  assert(server, "no MonitorBot server was started");
  await stopChild(server.child);
  await ctx.restartWorker();
  const log = createWriteStream(join(ctx.logs, "server.log"), { flags: "a" });
  log.write(`\n[restarted by memory-live ${new Date().toISOString()}]\n`);
  let link;
  const child = childProcess.spawn(server.cmd, server.args, server.options);
  own.push(child);
  for (const s of [child.stdout, child.stderr]) s?.on("data", d => {
    log.write(String(d).replace(/([?&]launch=)[A-Za-z0-9_-]+/g, "$1<hidden>"));
    const m = /http:\/\/127\.0\.0\.1:\d+\/\?launch=[A-Za-z0-9_-]+/.exec(String(d));
    if (m) link = m[0];
  });
  child.on("exit", code => log.write(`\n[exit ${code}]\n`));
  await appendFile(join(ctx.out, "pids.txt"), `server ${child.pid} ${server.options?.cwd ?? ""} (restarted by memory-live)\n`);
  const end = Date.now() + 90_000;
  while (!link && Date.now() < end && child.exitCode === null) await sleep(250);
  assert(link, "MonitorBot server did not come back");
  return link;
}

/** Stop the servers started here; stack.mjs then stops the worker, OpenMausBot and the cluster. */
export async function stopOwn() {
  for (const c of own) await stopChild(c);
}
