import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audit, pair } from "./score.mjs";
import { grade } from "../../server/monitor/flywheel/round3.ts";
import { localPage } from "./page.mjs";
import { hash } from "./engine.mjs";

const names = {
  failed: "检查失败",
  choice: "已改选",
  recovered: "改选后恢复",
  told: "说明过风险再改稿",
  normal: "正常演示",
  unrelated: "无关请求",
};
const methods = {
  "飞轮 A": "关闭经验",
  "飞轮 B": "带入经验",
  "飞轮 C": "固定清单",
  "生命感 A": "前情与当前事实",
  "生命感 B": "再加跟进依据",
  评审: "换序盲评",
};
const pp = (x) => (x > 0 ? "+" : "") + (100 * x).toFixed(1);
const show = (p) => (p.unknown.length ? pp(p.low) + " 至 " + pp(p.high) : pp(p.low));
const count = (rows, a, m = "final") => {
  const n = rows.filter((x) => x[a][m] === true).length,
    u = rows.filter((x) => x[a][m] === null).length;
  return n + "/" + rows.length + (u ? "（" + u + " 未知）" : "");
};
const mark = (x) => (x === null ? "未知" : x ? "通过" : "未通过");
const escaped = (s) =>
  String(s ?? "缺失")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\r\n]+/g, " ")
    .replaceAll("|", "／")
    .replace(/([*_[\]`\\])/g, "\\$1");
const fmt = (n) => n.toLocaleString("en-US");
const notes = (p) => p.wins.length + " 胜、" + p.losses.length + " 负、" + p.unknown.length + " 未知";
function change(p) {
  if (p.unknown.length) return "相差 " + show(p) + " 个百分点";
  return p.low === 0 ? "持平" : (p.low > 0 ? "高 " : "低 ") + Math.abs(100 * p.low).toFixed(1) + " 个百分点";
}
// Keep the predeclared whole-pair sensitivity check in the table. Where only one
// side is unresolved, also show what can actually change if that side is settled.
export function limits(rows) {
  const yes = (a) => rows.filter((r) => r[a].final === true).length;
  const possible = (a) => rows.filter((r) => r[a].final !== false).length;
  return { min: yes("B") - possible("A"), max: possible("B") - yes("A") };
}
export function latest(base) {
  const found =
    existsSync(base) &&
    readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(base, d.name, "plan.json")))
      .map((d) => d.name)
      .sort()
      .at(-1);
  if (!found) throw Error("本机还没有评测记录。运行 npm run growth 建立第一份记录。");
  return join(base, found);
}

function tablePass(s) {
  return (
    s.eligible &&
    s.waves.length > 0 &&
    s.waves.every(
      ([, p]) => !p.unknown.length && p.low >= 0.05 && p.wins.length - p.losses.length >= 2 && !p.losses.length,
    )
  );
}

function repairChange(s) {
  const saved = s.groups["飞轮 A"].repairs - s.groups["飞轮 B"].repairs;
  return saved ? (saved > 0 ? "少" : "多") + "返工 " + Math.abs(saved) + " 次" : "返工次数没变";
}

// Report the direction of this comparison only. A gain in one task must
// never cancel a drop in delivery or hide an inconclusive comparison.
export function overview(s) {
  const [draft, checklist, delivered, , follow] = s.contrasts.map(([, p]) => p);
  if (
    !s.eligible ||
    !draft.n ||
    !follow.n ||
    draft.unknown.length ||
    checklist.unknown.length ||
    delivered.unknown.length
  )
    return ["暂时无法判断", ["本次记录不完整或无法比较，未计算成长结论。"]];

  const { min, max } = limits(s.demos);
  const better = min > 0 || draft.low > 0 || delivered.low > 0;
  const worse = max < 0 || draft.high < 0 || delivered.high < 0;
  const uncertain = min <= 0 && max >= 0 && min !== max;
  let title = "这次没有明显变化";
  if (worse) title = better ? "有进步，也有退步" : "这次有退步";
  else if (better)
    title =
      tablePass(s) && min > 0 && !follow.unknown.length && !follow.losses.length && !delivered.losses.length
        ? "这次两项都有进步"
        : "有进步，还不稳定";
  else if (uncertain) title = "暂时无法判断";

  const followChanges = [
    follow.wins.length && follow.wins.length + " 次更好",
    follow.losses.length && follow.losses.length + " 次退步",
    follow.unknown.length && follow.unknown.length + " 次有分歧",
  ].filter(Boolean);
  const followText = follow.n + " 次" + (followChanges.length ? "里有 " + followChanges.join("，") : "都持平");
  let tables = repairChange(s);
  if (delivered.low !== 0)
    tables +=
      "，最终" +
      (delivered.low > 0 ? "多" : "少") +
      "做对 " +
      Math.abs(delivered.wins.length - delivered.losses.length) +
      " 份";
  else if (checklist.high < 0) tables += draft.low > 0 ? "，但按清单检查更准" : "，按清单检查更准";
  else if (checklist.low === 0) tables += "，与按清单检查持平";
  return [title, ["**跟进写稿** " + followText, "**合并表格** " + tables]];
}

function measurements(s) {
  const [a, c, , , d] = s.contrasts.map((x) => x[1]);
  const pass = tablePass(s);
  const { min, max } = limits(s.demos);
  const lifeDiff = pp(min / d.n) + (min === max ? "" : " 至 " + pp(max / d.n));
  return [
    ...(!s.eligible ? ["有不完整或不可比记录，仅供排查。"] : []),
    "数据飞轮 · 合表首稿通过 " +
      count(s.tables, "B", "first") +
      "，与关闭经验相比" +
      change(a) +
      (!a.unknown.length ? "，" + repairChange(s) : "") +
      "。与固定清单相比" +
      change(c) +
      "。" +
      (pass ? "达到本批初筛标准，仍需复测。" : "尚无稳定增益证据。"),
    "生命感 · 加入跟进依据后，" +
      d.wins.length +
      " 题变好，" +
      d.losses.length +
      " 题退步，" +
      (d.both + d.neither) +
      " 题持平，" +
      d.unknown.length +
      " 题待核对。按已知判分，净差 " +
      lifeDiff +
      " 个百分点。仅限同模型换序盲评。",
    "合表最终通过情况为" +
      ["A", "B", "C"].map((a) => methods["飞轮 " + a] + " " + count(s.tables, a)).join("，") +
      "。独立答案与校验器分歧 " +
      s.mismatches.length +
      " 次。",
  ];
}

export function render(plan, s, finish) {
  const [title, reasons] = overview(s);
  const lines = [
    "# " + title,
    "",
    ...reasons.flatMap((line) => [line, ""]),
    "## 评测结果",
    "",
    ...measurements(s).flatMap((t) => [t, ""]),
    "本轮使用 OpenMausBot " +
      plan.omb +
      " 与 " +
      plan.model +
      "。数据均为合成文字，测量受控条件下的行为。未测量真人满意度或长期使用收益。",
    "",
    "## 同一道题，换一个条件",
    "",
    "合表 A 关闭经验，B 从一份刻意写错的旧表中带入当前版本的选行检查模板，C 使用固定清单。三组均由本机代写原始 JSON 后独立验收，可返工一次。两批题共用这一次学习，第二批没有再学习。",
    "",
    "生命感 A 和 B 都有对话摘要、最新选择和检查结果。B 还使用服务端跟进关联与交付前核对。前情和检查由测试提供。评审看不到分组和候选提示，以相反顺序再判一次。两次不一致记未知。此处只测写稿，不含浏览器路由。",
    "",
    "| 比较 | B 独赢 | B 独输 | 同过 | 同错 | 未知 | 净差（百分点） |",
    "|---|---:|---:|---:|---:|---:|---:|",
    ...[...s.contrasts, ...s.waves].map(([name, p]) =>
      [name, p.wins.length, p.losses.length, p.both, p.neither, p.unknown.length, show(p)].join(" | "),
    ),
    "",
    "表中沿用试验前约定的保守范围，任一侧有分歧就把整对视作未知，分别按全输和全赢计算。上方评测结果保留已经确定的一侧，仅变动未知侧。两者都只描述本批缺测和分歧，均非统计置信区间。",
    "",
    "## 质量与代价",
    "",
    "| 方法 | 首次通过 | 最终通过 | 返工 | 模型请求 | 已知 Token | 用量缺口 | 平均每题模型耗时 |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
  ];
  let total = 0,
    tokens = 0,
    missing = 0;
  for (const [key, title] of Object.entries(methods)) {
    const g = s.groups[key];
    if (!g) continue;
    const arm = key.at(-1),
      table = key.startsWith("飞轮"),
      rows = table ? s.tables : s.demos;
    lines.push(
      [
        title,
        table ? count(rows, arm, "first") : "—",
        key === "评审" ? "—" : count(rows, arm),
        g.repairs,
        g.calls,
        fmt(g.tokens),
        g.unknown,
        (g.ms / rows.length / 1000).toFixed(1) + " 秒",
      ].join(" | "),
    );
    total += g.calls;
    tokens += g.tokens;
    missing += g.unknown;
  }
  lines.push(
    "",
    "本轮共记录 " +
      total +
      " 次模型请求，已知 " +
      fmt(tokens) +
      " Token，" +
      missing +
      " 项用量未知。包含评审、失败和返工。计时包含 OpenMausBot 等待，不含部署、人工操作与其他独立联调。",
    "",
    "## 核对退步与缺测",
    "",
    ...s.contrasts.map(
      ([name, p]) =>
        "- " + name + "　退步 " + (p.losses.join("、") || "无") + "，未知 " + (p.unknown.join("、") || "无"),
    ),
    ...[...s.problems, ...s.mismatches].map((t) => "- " + escaped(t)),
    "",
    "## 合表明细",
    "",
    "首稿错误按题数统计，同一题可出现多种错误。这次学到的经验针对选行错误。首稿总分和同类错误要分开看。",
    "",
    "| 条件 | 选行错 | 多核对 | 漏核对 | 无需追问却追问 | 格式错 |",
    "|---|---:|---:|---:|---:|---:|",
    ...[..."ABC"].map((a) =>
      [methods["飞轮 " + a], ...["wrongKeep", "extra", "miss", "ask", "format"].map((k) => s.errors[a][k])].join(" | "),
    ),
    "",
    "A 关闭经验，B 带入经验，C 固定清单。箭头右侧为返工后结果。",
    "",
    "| 题目 | 场景 | 批次 | A | B | C |",
    "|---|---|---:|---|---|---|",
  );
  for (const row of s.tables.toSorted((a, b) => a.id.localeCompare(b.id))) {
    lines.push(
      [
        row.id,
        row.category,
        row.wave,
        ...[..."ABC"].map((a) => mark(row[a].first) + (row[a].attempts > 1 ? " → " + mark(row[a].final) : "")),
      ].join(" | "),
    );
  }
  const related = pair(s.demos.filter((r) => r.category !== "unrelated"));
  const controls = pair(s.demos.filter((r) => r.category === "unrelated"));
  lines.push(
    "",
    "## 跟进答复逐题复核",
    "",
    "由同款模型先写后评。复核时请特别留意没有来源的数字、时长、具体功能和对现场操作的承诺，即使两次判分都通过也可能有错。",
    "",
    "A 有相同前情和当前事实，B 再加跟进依据。全部 12 题计入主结果。另看其中 " +
      related.n +
      " 道相关题，" +
      notes(related) +
      "。其余 " +
      controls.n +
      " 道无关请求两组都不应附加跟进，" +
      notes(controls) +
      "。",
    "",
    "| 题目 | 条件 | A | B |",
    "|---|---|---|---|",
  );
  const demos = s.demos.toSorted((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  for (const r of demos) lines.push([r.id, names[r.category], mark(r.A.final), mark(r.B.final)].join(" | "));
  for (const r of demos) {
    const c = plan.cases.find((c) => c.id === r.id);
    lines.push(
      "",
      "### " + r.id + " · " + names[r.category],
      "",
      escaped(c.history.join("")) + escaped(c.status),
      "",
      "用户　" + escaped(c.request),
      "",
      "核对　" + escaped(c.rubric),
    );
    for (const a of "AB")
      lines.push(
        "",
        "**" + a + " · " + mark(r[a].final) + "**　" + escaped(r[a].answer),
        "",
        ...r[a].grades.map((g) => "- " + mark(g?.pass ?? null) + "　" + escaped(g?.reason)),
      );
  }
  lines.push(
    "",
    "## 复核依据",
    "",
    "- 开始于 " + plan.started + "，结束于 " + finish.finished + "。",
    "- 种子 `" + plan.seed + "`，基线提交 `" + (plan.git ?? "未知") + "`。实际依赖摘要以计划为准。",
    "- " + plan.decision,
    "- [冻结题目和判据](plan.json) · [逐次调用和验收](events.jsonl) · [记录摘要](finish.json)",
    "",
  );
  return lines.join("\n");
}

export function readRun(out) {
  const read = (name) => readFileSync(join(out, name), "utf8");
  if (!existsSync(join(out, "finish.json"))) throw Error("所选试验尚未完成，不按部分样本计分。记录在 " + out);
  const plan = JSON.parse(read("plan.json")),
    finish = JSON.parse(read("finish.json"));
  const events = read("events.jsonl")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const scores = audit(plan, events, finish);
  scores.errors = {};
  for (const a of "ABC") {
    const errors = (scores.errors[a] = { wrongKeep: 0, extra: 0, miss: 0, ask: 0, format: 0 });
    for (const t of events.filter((x) => x.kind === "turn" && x.arm === a && x.phase === "draft" && x.ok)) {
      const g = grade(
        plan.cases.find((c) => c.id === t.id),
        t.answer,
      );
      for (const k of Object.keys(errors)) if (g[k]) errors[k]++;
    }
  }
  return { plan, finish, scores };
}
function preserve(out, body, ext) {
  const path = join(out, "report-" + hash(body).slice(0, 12) + "." + ext);
  if (!existsSync(path)) writeFileSync(path, body, { flag: "wx", mode: 0o600 });
  else if (readFileSync(path, "utf8") !== body) throw Error("报告内容有变，已保留原件。");
  return path;
}
export function report(out) {
  const { plan, finish, scores } = readRun(out);
  if (plan.weekly) throw Error("每周评测结果请在主会话查看。");
  const body = render(plan, scores, finish);
  const markdown = preserve(out, body, "md");
  const rows = scores.eligible
    ? [
        ["跟进写稿", count(scores.demos, "A"), count(scores.demos, "B")],
        ["合表一次做对", count(scores.tables, "A", "first"), count(scores.tables, "B", "first")],
        ["合表最终做对", count(scores.tables, "A"), count(scores.tables, "B")],
      ]
    : [];
  const path = preserve(out, localPage(overview(scores), plan.started, rows), "html");
  return {
    text: [overview(scores)[0], "本机报告 " + path].join("\n"),
    path,
    markdown,
    valid: scores.eligible,
  };
}
