// Real chain, main session in a real browser -> MonitorBot -> own OpenMausBot -> DeepSeek.
//   OMB_SOURCE=~/Desktop/bot-project/OpenMausBot node --env-file=<main workspace>/.env \
//     tests/monitor/flywheel-e2e/run.mjs <out dir> [S1,S2,...]
// Synthetic tables only, nothing uploaded. Evidence goes to <out dir>/evidence.json and shots/.
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withStack, until, sha } from "./stack.mjs";
import { scenarios } from "./scenarios.mjs";

const out = resolve(process.argv[2] ?? "");
const only = (process.argv[3] ?? "").split(",").filter(Boolean);
await mkdir(join(out, "shots"), { recursive: true });
const log = (...a) => { const line = `[${new Date().toISOString()}] ${a.join(" ")}`; console.log(line); return appendFile(join(out, "run.log"), line + "\n"); };

// R2c (design 7.5 case 4): FLYA_LEARNING=0 runs the whole stack with learning off.
const options = process.env.FLYA_LEARNING === "0" ? { env: { MONITOR_LEARNING: "0" } } : {};
await withStack(out, async ctx => {
  ctx.log = log;
  await log("stack up", ctx.url, "omb", ctx.omb.origin, "model", ctx.omb.model);
  // Bot 设置: the owner picks the model service once (MonitorBot never picks a paid service by itself).
  const status = await until("assistant status", async () => { const r = await ctx.api("chats/assistant-status"); return r.status === 200 && r.body; });
  await log("assistant-status", JSON.stringify(status));
  if (!status.mainBot) {
    const made = await ctx.api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model });
    await log("main bot", made.status, JSON.stringify(made.body).slice(0, 300));
  }
  await ctx.page.reload();
  await ctx.page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60_000 });
  // Environment only: this harness runs inside a sandbox, so sandbox-exec cannot nest and every command check asks
  // the owner once to run unisolated. Only that card is answered here (as the owner, through the page), and each
  // answer is logged; on the user's own machine the sandbox works and this card never appears.
  const approvals = [];
  let approving = true;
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
  const evidence = [];
  for (const s of scenarios) {
    if (only.length && !only.includes(s.id)) continue;
    await log("scenario", s.id, "start");
    const started = Date.now();
    try {
      const rows = await s.run(ctx);
      for (const r of [rows].flat()) evidence.push({ scenario: s.id, ...r, ms: Date.now() - started });
      await log("scenario", s.id, "done");
    } catch (e) {
      evidence.push({ scenario: s.id, error: String(e?.stack ?? e).slice(0, 2000), ms: Date.now() - started });
      await log("scenario", s.id, "error", String(e?.message ?? e));
      await ctx.page.screenshot({ path: join(out, "shots", s.id + "-error.png"), fullPage: false }).catch(() => undefined);
    }
    await writeFile(join(out, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  }
  approving = false;
  await approver;
  await writeFile(join(out, "relay-summary.json"), JSON.stringify({ calls: ctx.records.length,
    completions: ctx.records.filter(r => r.completionId).length, errors: ctx.records.filter(r => r.error || (r.http && r.http !== 200)).length,
    models: [...new Set(ctx.records.map(r => r.returnedModel).filter(Boolean))] }, null, 2) + "\n");
  await writeFile(join(out, "page-errors.json"), JSON.stringify(ctx.pageErrors, null, 2) + "\n");
}, options);
