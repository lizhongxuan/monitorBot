// One markdown row per scenario from evidence.json files (for the hand-over's evidence chain).
//   node tests/monitor/flywheel-e2e/summarize.mjs <run dir>...
import { readFileSync } from "node:fs";
import { join } from "node:path";

const short = s => s ? String(s).slice(0, 8) : "—";
const cell = v => v === undefined || v === null || v === "" ? "—" : String(v).replaceAll("|", "\\|").replaceAll("\n", " ");
console.log("| 场景 | 回合 | 任务·版本 | row_selection | 发送·线程 | 验收结果 | sha256 验收→交付 | 提醒 | 截图 | driveVersion | 注入 | 结论 |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const dir of process.argv.slice(2)) {
  for (const r of JSON.parse(readFileSync(join(dir, "evidence.json"), "utf8"))) {
    if (r.error) { console.log(`| ${r.scenario} | 出错 | | | | | | | | | | ${cell(r.error.split("\n")[0])} |`); continue; }
    const results = (r.acceptance_results ?? []).map(a => `${short(a.id)} r${a.rev}a${a.attempt} ${a.verdict}`).join("；");
    const sends = (r.sends ?? []).map(s => `${s.send}@${short(s.thread)}`).join("；");
    const verdict = r.actualDiff ? (r.actualDiff.length ? "结果不对：" + r.actualDiff.join("，") : "结果与独立重算一致") : "";
    console.log(`| ${r.scenario} | ${short(r.turnId)} | ${cell(r.receipt)} r${cell(r.revision)} ${cell(r.status)}/${cell(r.acceptance)} | ${cell(r.rowSelection)} | ${cell(sends)} | ${cell(results)} | ${short(r.sha_at_acceptance)}→${short(r.sha_at_delivery)} | ${cell((r.reminders ?? []).map(x => short(x.id) + " " + (x.title ?? `${x.kind} r${x.task_revision}`)).join("；"))} | ${cell(r.screenshot?.split("/").slice(-2).join("/"))} | ${cell(r.driveVersion)} | ${r.injected ? "是" : "否"} | ${cell(verdict)} |`);
  }
}
