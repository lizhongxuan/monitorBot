// Memory scenarios on the real chain, each run on its own private stack, and the baseline table:
//   node --env-file=<main workspace>/.env tests/monitor/memory-live/run.mjs <out dir> [ids,...] [--reps 5] [--parallel 4]
//   node tests/monitor/memory-live/run.mjs <out dir> --table        (only redraw baseline.md / baseline.json)
// Every run is a fresh stack (one.mjs): its own PostgreSQL cluster, OpenMausBot, MonitorBot server + worker and browser,
// so no run sees another run's memory. A run whose <out>/<id>/r<n>/result.json exists is not run again.
// OMB_SOURCE defaults to ~/Desktop/bot-project/OpenMausBot (read-only), FLYA_MODEL to deepseek-flash (the R0a model).
import { spawn, execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { openSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { scenarios } from "./scenarios.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1]; };
const tableOnly = args.includes("--table") && args.splice(args.indexOf("--table"), 1);
const reps = Number(flag("--reps", 5)), parallel = Number(flag("--parallel", 4));
const out = resolve(args[0] ?? "");
if (!args[0]) throw new Error("usage: run.mjs <out dir> [ids,...] [--reps 5] [--parallel 4] [--table]");
const only = (args[1] ?? "").split(",").filter(Boolean);
const chosen = scenarios.filter(s => !only.length || only.includes(s.id));
const here = import.meta.dirname;
const ROOT = resolve(here, "../../..");

if (!tableOnly) {
  process.env.OMB_SOURCE ??= join(process.env.HOME ?? "", "Desktop/bot-project/OpenMausBot");
  process.env.FLYA_MODEL ??= "deepseek-flash";
  if (!process.env.DEEPSEEK_API_KEY) throw new Error("run with --env-file=<main workspace>/.env (the DeepSeek key is only read from there)");
  await mkdir(out, { recursive: true });
  const jobs = [];
  for (let rep = 1; rep <= reps; rep++) for (const s of chosen) {
    const dir = join(out, s.id, "r" + rep);
    if (!existsSync(join(dir, "result.json"))) jobs.push({ id: s.id, rep, dir });
  }
  console.log(`${jobs.length} runs, ${parallel} at a time, into ${out}`);
  const runOne = job => new Promise(ok => {
    mkdirSync(job.dir, { recursive: true });
    const fd = openSync(join(job.dir, "console.log"), "a");
    const p = spawn(process.execPath, [join(here, "one.mjs"), job.dir, job.id], { cwd: ROOT, env: process.env, stdio: ["ignore", fd, fd] });
    console.log(new Date().toISOString(), "start", job.id, "r" + job.rep, "pid", p.pid);
    p.on("exit", code => { console.log(new Date().toISOString(), "end", job.id, "r" + job.rep, "exit", code); ok(); });
  });
  const queue = [...jobs];
  await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, async () => { while (queue.length) await runOne(queue.shift()); }));
}

// ----- baseline -----
const results = [];
for (const s of chosen) for (const rep of (await readdir(join(out, s.id)).catch(() => [])).filter(n => /^r\d+$/.test(n)).sort((a, b) => a.slice(1) - b.slice(1))) {
  const dir = join(out, s.id, rep);
  const r = await readFile(join(dir, "result.json"), "utf8").then(JSON.parse).catch(() => null);
  results.push({ scenario: s.id, rep, dir, result: r });
}
const head = (() => { try { return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT }).toString().trim(); } catch { return "unknown"; } })();
const cell = s => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const lines = [`# 记忆场景基线（memory-live）`, "", `- 代码：${head}；模型：${results.find(r => r.result)?.result.model ?? "?"}；原始记录：\`${out}\``,
  `- 每次运行一个全新的私有栈。「过了」= 这次运行里所有计分断言都过；观察项（obs-）不计分。`, "",
  "| 场景 | 跑了 | 过了 | 没过的原因（次数） | 原始记录 |", "|---|---|---|---|---|"];
// Each run that did not pass counts once, under its first scored check that did not pass.
const reasonsOf = rows => {
  const count = new Map(), add = k => count.set(k, (count.get(k) ?? 0) + 1);
  for (const { result } of rows) {
    if (!result) { add("没跑完（没有 result.json）"); continue; }
    const first = result.checks.find(c => c.gate && c.pass === false);
    if (first) add(`${first.id}：${first.why}`);
  }
  return [...count].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`).join("；");
};
for (const s of chosen) {
  const rows = results.filter(r => r.scenario === s.id);
  lines.push(`| ${s.id} | ${rows.length} | ${rows.filter(r => r.result?.pass).length} | ${cell(reasonsOf(rows) || "—")} | \`${join(out, s.id)}/r*\` |`);
}
lines.push("", "## 每条断言", "", "| 场景 | 断言 | 计分 | 过 / 跑 | 前提没过 | 没过时的样子（第一次） |", "|---|---|---|---|---|---|");
for (const s of chosen) {
  const rows = results.filter(r => r.scenario === s.id && r.result);
  for (const c of [...s.checks.map(c => c.id), "no-unverified"]) {
    const got = rows.map(r => r.result.checks.find(x => x.id === c)).filter(Boolean);
    const bad = got.find(x => x.pass === false);
    lines.push(`| ${s.id} | ${c} | ${got[0]?.gate === false ? "否" : "是"} | ${got.filter(x => x.pass === true).length} / ${got.length} | ${got.filter(x => x.pass === null).length} | ${cell(bad ? bad.why + (bad.sample ? "：" + bad.sample : "") : "—")} |`);
  }
}
lines.push("", "## 每句话每次走的路", "", "路由 = 规划器选的动作（`monitor_chat_turns.routing.action`）；任务 = 这一轮建的任务。", "",
  "| 场景 | 步骤 | 说的话 | 每次的路由 · 任务数 |", "|---|---|---|---|");
for (const s of chosen) for (const step of s.steps.filter(x => x.say)) {
  const per = results.filter(r => r.scenario === s.id).map(r => { const t = r.result?.turns?.[step.as]; return t ? `${t.action ?? t.status}·${t.tasks.length}` : "—"; });
  lines.push(`| ${s.id} | ${step.as} | ${cell(step.say)} | ${per.join(" / ")} |`);
}
lines.push("", "## 每次运行", "", "| 场景 | 次 | 过了 | 用时 | 模型调用（按角色） | 出错 | 目录 |", "|---|---|---|---|---|---|---|");
for (const r of results) lines.push(`| ${r.scenario} | ${r.rep} | ${r.result ? (r.result.pass ? "是" : "否") : "没跑完"} | ${r.result ? Math.round(r.result.ms / 1000) + " s" : "—"} | ${cell(r.result ? Object.entries(r.result.callsByRole).map(([k, n]) => k + " " + n).join("，") : "")} | ${cell(r.result?.error ?? "")} | \`${r.dir}\` |`);
await writeFile(join(out, "baseline.md"), lines.join("\n") + "\n");
await writeFile(join(out, "baseline.json"), JSON.stringify({ head, out, results: results.map(({ scenario, rep, dir, result }) => ({ scenario, rep, dir,
  pass: result?.pass ?? null, error: result?.error, ms: result?.ms, callsByRole: result?.callsByRole, checks: result?.checks,
  turns: result && Object.fromEntries(Object.entries(result.turns).map(([k, t]) => [k, { said: t.said, chat: t.chat, action: t.action, answer: t.answer, tasks: t.tasks }])),
  stored: result?.stored })) }, null, 2) + "\n");
console.log("wrote", join(out, "baseline.md"));
