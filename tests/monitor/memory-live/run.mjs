// Memory scenarios on the real chain, each run on its own private stack, and the baseline table:
//   node --env-file=<main workspace>/.env tests/monitor/memory-live/run.mjs <out dir> [ids,...] [--reps 5] [--parallel 2]
//   node tests/monitor/memory-live/run.mjs <out dir> [ids,...] --table [--also <dir>,<dir>]   (only redraw the table)
// Every run is a fresh stack (one.mjs): its own PostgreSQL cluster, OpenMausBot, MonitorBot server + worker and browser,
// so no run sees another run's memory; each stack is stopped (cluster included) before the next one starts in its slot.
// A run is kept when its result.json exists and every model call it made was answered (HTTP 200 in relay.jsonl). A run
// with a failed model call is void: it says nothing about memory, so it is not counted, its folder is moved aside to
// r<n>-void-<time> and the same command runs it again. A 402 (no balance) stops the queue: no further stack is started.
// OMB_SOURCE defaults to ~/Desktop/bot-project/OpenMausBot (read-only), FLYA_MODEL to deepseek-flash (the R0a model).
import { spawn, execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, readdir, rename } from "node:fs/promises";
import { openSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { scenarios } from "./scenarios.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1]; };
const tableOnly = args.includes("--table") && args.splice(args.indexOf("--table"), 1);
// 2 stacks at a time by default: four at once put this machine under memory pressure (2026-12-18).
const reps = Number(flag("--reps", 5)), parallel = Number(flag("--parallel", 2));
const also = String(flag("--also", "")).split(",").filter(Boolean).map(d => resolve(d));
const out = resolve(args[0] ?? "");
if (!args[0]) throw new Error("usage: run.mjs <out dir> [ids,...] [--reps 5] [--parallel 2] [--table [--also dirs]]");
const only = (args[1] ?? "").split(",").filter(Boolean);
const chosen = scenarios.filter(s => !only.length || only.includes(s.id));
const here = import.meta.dirname;
const ROOT = resolve(here, "../../..");

/** Model calls of one run that were not answered: [{ at, http | error }] from stack.mjs's relay.jsonl. */
async function failedCalls(dir) {
  const lines = (await readFile(join(dir, "relay.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return lines.map(l => JSON.parse(l)).filter(r => r.method === "POST" && (r.error || r.http !== 200)).map(r => ({ at: r.at, http: r.http, error: r.error }));
}
const voidWhy = bad => bad.length ? `模型服务没答：${[...new Set(bad.map(b => b.http ? "HTTP " + b.http : b.error))].join("、")} ×${bad.length}，从 ${bad[0].at} 起` : "";

if (!tableOnly) {
  process.env.OMB_SOURCE ??= join(process.env.HOME ?? "", "Desktop/bot-project/OpenMausBot");
  process.env.FLYA_MODEL ??= "deepseek-flash";
  if (!process.env.DEEPSEEK_API_KEY) throw new Error("run with --env-file=<main workspace>/.env (the DeepSeek key is only read from there)");
  // DeepSeek's balance endpoint (no model call, nothing spent): with no balance every run would be void.
  const balance = await fetch("https://api.deepseek.com/user/balance", { headers: { Authorization: "Bearer " + process.env.DEEPSEEK_API_KEY } })
    .then(r => r.json()).catch(e => ({ error: String(e?.message ?? e) }));
  if (balance.is_available === false) {
    console.error("DeepSeek 余额不足，没有开栈：", JSON.stringify(balance.balance_infos ?? balance));
    process.exit(2);
  }
  await mkdir(out, { recursive: true });
  const jobs = [];
  for (let rep = 1; rep <= reps; rep++) for (const s of chosen) {
    const dir = join(out, s.id, "r" + rep);
    if (existsSync(join(dir, "result.json"))) {
      const bad = await failedCalls(dir);
      if (!bad.length) continue;
      const aside = `${dir}-void-${new Date().toISOString().replace(/[:.]/g, "")}`;
      await rename(dir, aside);
      console.log("void run moved aside:", aside, voidWhy(bad));
    }
    jobs.push({ id: s.id, rep, dir });
  }
  console.log(`${jobs.length} runs, ${parallel} at a time, into ${out}`);
  let stopped = "";
  const runOne = job => new Promise(ok => {
    mkdirSync(job.dir, { recursive: true });
    const fd = openSync(join(job.dir, "console.log"), "a");
    const p = spawn(process.execPath, [join(here, "one.mjs"), job.dir, job.id], { cwd: ROOT, env: process.env, stdio: ["ignore", fd, fd] });
    console.log(new Date().toISOString(), "start", job.id, "r" + job.rep, "pid", p.pid);
    p.on("exit", async code => {
      const bad = await failedCalls(job.dir);
      console.log(new Date().toISOString(), "end", job.id, "r" + job.rep, "exit", code, voidWhy(bad));
      if (bad.some(b => b.http === 402)) stopped = "DeepSeek 返回 402（余额不足），不再开新栈";
      ok();
    });
  });
  const queue = [...jobs];
  await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, async () => { while (queue.length && !stopped) await runOne(queue.shift()); }));
  if (stopped) console.error(stopped + `；还有 ${queue.length} 次没跑。充值后再跑同一条命令。`);
}

// ----- baseline -----
const results = [];
for (const base of [out, ...also]) for (const s of chosen)
  for (const rep of (await readdir(join(base, s.id)).catch(() => [])).filter(n => /^r\d+$/.test(n)).sort((a, b) => a.slice(1) - b.slice(1))) {
    const dir = join(base, s.id, rep);
    const r = await readFile(join(dir, "result.json"), "utf8").then(JSON.parse).catch(() => null);
    results.push({ scenario: s.id, rep: (base === out ? "" : base.split("/").at(-1) + "/") + rep, dir, result: r, void: voidWhy(await failedCalls(dir)) });
  }
const kept = results.filter(r => r.result && !r.void);
const head = (() => { try { return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT }).toString().trim(); } catch { return "unknown"; } })();
const cell = s => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const lines = [`# 记忆场景基线（memory-live）`, "", `- 测试代码：${head}；模型：${kept[0]?.result.model ?? "?"}；原始记录：${[out, ...also].map(d => "`" + d + "`").join("、")}`,
  `- 每次运行一个全新的私有栈。「过了」= 这次运行里所有计分断言都过；观察项（obs-）不计分。`,
  `- 有模型调用没答（HTTP 不是 200）的运行作废，不计入下表：${results.filter(r => r.void).length} 次（见最后一节）。`, "",
  "| 场景 | 有效次数 | 过了 | 没过的原因（次数） | 原始记录 |", "|---|---|---|---|---|"];
// Each run that did not pass counts once, under its first scored check that did not pass.
const reasonsOf = rows => {
  const count = new Map(), add = k => count.set(k, (count.get(k) ?? 0) + 1);
  for (const { result } of rows) {
    const first = result.checks.find(c => c.gate && c.pass === false);
    if (first) add(`${first.id}：${first.why}`);
  }
  return [...count].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`).join("；");
};
for (const s of chosen) {
  const rows = kept.filter(r => r.scenario === s.id);
  lines.push(`| ${s.id} | ${rows.length} | ${rows.filter(r => r.result.pass).length} | ${cell(reasonsOf(rows) || "—")} | ${rows.map(r => "`" + r.dir + "`").join("<br>")} |`);
}
lines.push("", "## 每条断言", "", "| 场景 | 断言 | 计分 | 过 / 有效 | 前提没过 | 没过时的样子（第一次） |", "|---|---|---|---|---|---|");
for (const s of chosen) {
  const rows = kept.filter(r => r.scenario === s.id);
  for (const c of [...s.checks.map(c => c.id), "no-unverified"]) {
    const got = rows.map(r => r.result.checks.find(x => x.id === c)).filter(Boolean);
    const bad = got.find(x => x.pass === false);
    lines.push(`| ${s.id} | ${c} | ${s.checks.find(x => x.id === c)?.gate === false ? "否" : "是"} | ${got.filter(x => x.pass === true).length} / ${got.length} | ${got.filter(x => x.pass === null).length} | ${cell(bad ? bad.why + (bad.sample ? "：" + bad.sample : "") : "—")} |`);
  }
}
lines.push("", "## 每句话每次走的路", "", "路由 = 规划器选的动作（`monitor_chat_turns.routing.action`）；任务 = 这一轮建的任务数。", "",
  "| 场景 | 步骤 | 说的话 | 每次的路由 · 任务数 |", "|---|---|---|---|");
for (const s of chosen) for (const step of s.steps.filter(x => x.say)) {
  const per = kept.filter(r => r.scenario === s.id).map(r => { const t = r.result.turns?.[step.as]; return t ? `${t.action ?? t.status}·${t.tasks.length}` : "—"; });
  lines.push(`| ${s.id} | ${step.as} | ${cell(step.say)} | ${per.join(" / ") || "—"} |`);
}
lines.push("", "## 每次运行", "", "| 场景 | 次 | 过了 | 用时 | 模型调用（按角色） | 出错 / 作废 | 目录 |", "|---|---|---|---|---|---|---|");
for (const r of results) lines.push(`| ${r.scenario} | ${r.rep} | ${r.void ? "作废" : r.result ? (r.result.pass ? "是" : "否") : "没跑完"} | ${r.result ? Math.round(r.result.ms / 1000) + " s" : "—"} | ${cell(r.result ? Object.entries(r.result.callsByRole).map(([k, n]) => k + " " + n).join("，") : "")} | ${cell([r.result?.error, r.void].filter(Boolean).join("；"))} | \`${r.dir}\` |`);
await writeFile(join(out, "baseline.md"), lines.join("\n") + "\n");
await writeFile(join(out, "baseline.json"), JSON.stringify({ head, dirs: [out, ...also], results: results.map(({ scenario, rep, dir, result, void: v }) => ({ scenario, rep, dir,
  void: v || undefined, pass: result?.pass ?? null, error: result?.error, ms: result?.ms, callsByRole: result?.callsByRole, checks: result?.checks,
  turns: result && Object.fromEntries(Object.entries(result.turns).map(([k, t]) => [k, { said: t.said, chat: t.chat, action: t.action, answer: t.answer, tasks: t.tasks, ms: t.ms }])),
  stored: result?.stored })) }, null, 2) + "\n");
console.log("wrote", join(out, "baseline.md"));
