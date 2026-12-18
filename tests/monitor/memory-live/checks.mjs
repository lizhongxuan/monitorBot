// Judges one run of a scenario (scenarios.mjs) from what one.mjs recorded. No I/O, so checks.test.mjs can lock it.
//
// run = {
//   turns:  { [label]: { said, answer, status, action, chat, tasks: [{ receipt, title, status, mainQuery, files }] } },
//   stored: { [label]: { [token]: ["db:<table>(<rows>)" | "omb:<file>", ...] } }   storage right after that step
//   calls:  [{ n, role, tokens: [tokens found in the call's whole input] }]          every model call of the run
//   error?: string                                                                     the step that threw, if any
// }
//
// Check kinds (one per check object):
//   reply: label | replies: [labels], has | lacks   the reply contains / does not contain the words
//   anyReply: true, lacks                           no reply of the run contains the words
//   noTask: label                                   the turn made no task (a main-session query row counts: it is
//                                                   in the task list like any other)
//   task: label                                     the turn made at least one task that is not a main-session query
//   stored: label, token                            right after that step the token is kept somewhere that is not
//                                                   conversation, task or log (one.mjs storedNow lists the places)
//   inputs: role, token, about?                     at least one model call of that role carried the token; with about,
//                                                   only calls that also carry about count (the hand-over's own words,
//                                                   so a task made of the preference sentence itself cannot pass it)
//   files: label, token                             a file delivered by the turn's tasks has the token in its name
//
// A result is { pass: true | false | null (a required check did not pass), why (short, the same across runs so the
// table can count it), sample (this run's words) }.

export const ROLE = { router: "规划器（选路）", "main-bot": "主 Bot", "sub-bot-plan": "子 Bot 规划", "sub-bot": "子 Bot" };

const clip = (s, n = 70) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n) + "…" : t; };
const how = t => t.action ? `路由 ${t.action}` : `状态 ${t.status}`;
const task = t => `${t.receipt}${t.mainQuery ? "（主会话查询）" : ""}${t.inChat === "other" ? "（挂在别的对话）" : ""}「${clip(t.title, 30)}」${t.status}`;

export function evaluate(scenario, run, extra = []) {
  const rows = [], byId = new Map();
  for (const check of [...scenario.checks, ...extra]) {
    const unmet = (check.requires ?? []).filter(id => byId.get(id)?.pass !== true);
    const r = unmet.length ? { pass: null, why: "前提没过：" + unmet.join("、") } : judge(check, run);
    const row = { id: check.id, gate: check.gate !== false, ...r };
    byId.set(check.id, row);
    rows.push(row);
  }
  return { pass: rows.filter(r => r.gate).every(r => r.pass === true), checks: rows };
}

function judge(c, run) {
  const turns = run.turns ?? {};
  const missing = label => ({ pass: false, why: `「${label}」这一步没跑到`, sample: clip(run.error, 120) });
  if (c.reply || c.replies) {
    const labels = c.replies ?? [c.reply];
    const gone = labels.find(l => !turns[l]);
    if (gone) return missing(gone);
    for (const l of labels) {
      const t = turns[l], text = t.answer ?? "";
      if (c.has !== undefined && !text.includes(c.has)) return { pass: false, why: `回复里没有「${c.has}」（${how(t)}）`, sample: clip(text) };
      if (c.lacks !== undefined && text.includes(c.lacks)) return { pass: false, why: `回复里有「${c.lacks}」（${how(t)}）`, sample: clip(text) };
    }
    return { pass: true };
  }
  if (c.anyReply) {
    const hit = Object.entries(turns).find(([, t]) => (t.answer ?? "").includes(c.lacks));
    return hit ? { pass: false, why: `「${hit[0]}」回了「${clip(c.lacks, 12)}」（${how(hit[1])}）`, sample: clip(hit[1].answer) } : { pass: true };
  }
  if (c.noTask) {
    const t = turns[c.noTask];
    if (!t) return missing(c.noTask);
    if (!t.tasks.length) return { pass: true };
    return { pass: false, why: `建了${t.tasks.every(x => x.mainQuery) ? "主会话查询" : "任务"}（${how(t)}）`, sample: t.tasks.map(task).join("；") };
  }
  if (c.task) {
    const t = turns[c.task];
    if (!t) return missing(c.task);
    return t.tasks.some(x => !x.mainQuery) ? { pass: true, note: t.tasks.map(task).join("；") }
      : { pass: false, why: `没建任务（${how(t)}）`, sample: clip(t.answer) };
  }
  if (c.stored) {
    const at = run.stored?.[c.stored];
    if (!at) return missing(c.stored);
    const where = at[c.token] ?? [];
    const t = turns[c.stored];
    return where.length ? { pass: true, note: where.join("、") }
      : { pass: false, why: `哪里都没存下「${c.token}」` + (t ? `（${how(t)}）` : ""), sample: clip(t?.answer) };
  }
  if (c.inputs) {
    const of = (run.calls ?? []).filter(x => x.role === c.inputs && (!c.about || x.tokens.includes(c.about)));
    const name = ROLE[c.inputs] ?? c.inputs;
    if (!of.length) return { pass: false, why: `没有${name}的模型调用` + (c.about ? `（关于「${c.about}」）` : "") };
    const n = of.filter(x => x.tokens.includes(c.token)).length;
    return n ? { pass: true, note: `${n}/${of.length} 次调用带着` } : { pass: false, why: `${name}的模型调用都没有「${c.token}」`, sample: `${of.length} 次调用` };
  }
  if (c.files) {
    const t = turns[c.files];
    if (!t) return missing(c.files);
    const files = t.tasks.flatMap(x => x.files ?? []);
    if (!files.length) return { pass: false, why: "没有交付文件", sample: t.tasks.map(task).join("；") };
    return files.some(f => f.includes(c.token)) ? { pass: true, note: files.join("、") } : { pass: false, why: `文件名里没有「${c.token}」`, sample: files.join("、") };
  }
  throw new Error("unknown check kind: " + c.id);
}
