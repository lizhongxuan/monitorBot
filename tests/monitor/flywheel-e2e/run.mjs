// Real chain, main session in a real browser -> MonitorBot -> own OpenMausBot -> DeepSeek.
//   OMB_SOURCE=~/Desktop/bot-project/OpenMausBot node --env-file=<main workspace>/.env \
//     tests/monitor/flywheel-e2e/run.mjs <out dir> [S1,S2,...]
// Synthetic tables only, nothing uploaded. Evidence goes to <out dir>/evidence.json and shots/.
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withStack, until } from "./stack.mjs";
import { scenarios } from "./scenarios.mjs";
import { verify, verifyReconciliation } from "./verify.mjs";

if (!process.argv[2]) throw new Error("Supply a private test output directory");
const out = resolve(process.argv[2]);
const only = (process.argv[3] ?? "").split(",").filter(Boolean);
const off = process.env.FLYA_LEARNING === "0";
const requested = only.length ? only : off ? ["L4"] : scenarios.map(s => s.id).filter(id => !["L4", "PROMOTE", "REPLAY"].includes(id));
for (const id of requested) {
  if (!scenarios.some(s => s.id === id)) throw new Error("Unknown scenario " + id);
  if ((id === "L4" && !off) || (off && ["L13", "REPLAY", "PROMOTE"].includes(id))) throw new Error("Check FLYA_LEARNING for " + id);
  if (["REPLAY", "PROMOTE"].includes(id) && !requested.includes("S2")) throw new Error("Run " + id + " together with S2");
}
await mkdir(join(out, "shots"), { recursive: true });
const log = (...a) => { const line = `[${new Date().toISOString()}] ${a.join(" ")}`; console.log(line); return appendFile(join(out, "run.log"), line + "\n"); };

// R2c (design 7.5 case 4): FLYA_LEARNING=0 runs the whole stack with learning off.
const options = off ? { env: { MONITOR_LEARNING: "0" } } : {};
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
  // Approval belongs to the owner. Never auto-approve a scope expansion in a live test.
  const evidence = [];
  for (const s of scenarios) {
    if (!requested.includes(s.id)) continue;
    await log("scenario", s.id, "start");
    const started = Date.now();
    try {
      const rows = await s.run(ctx);
      for (const r of [rows].flat()) {
        const record = { scenario: s.id, ...r, ms: Date.now() - started };
        evidence.push(record);
        if (!(process.env.FLYA_ROUTE_ONLY === "1" && r.routes)) verify(record);
      }
      await log("scenario", s.id, "done");
    } catch (e) {
      process.exitCode = 1;
      const record = evidence.find(r => r.scenario === s.id) ?? { scenario: s.id, ms: Date.now() - started };
      record.error = String(e?.stack ?? e).slice(0, 2000);
      if (!evidence.includes(record)) evidence.push(record);
      await log("scenario", s.id, "error", String(e?.message ?? e));
      await ctx.page.screenshot({ path: join(out, "shots", s.id + "-error.png"), fullPage: false }).catch(() => undefined);
    }
    await writeFile(join(out, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  }
  await writeFile(join(out, "relay-summary.json"), JSON.stringify({ calls: ctx.records.length,
    completions: ctx.records.filter(r => r.completionId).length, errors: ctx.records.filter(r => r.error || (r.http && r.http !== 200)).length,
    models: [...new Set(ctx.records.map(r => r.returnedModel).filter(Boolean))] }, null, 2) + "\n");
  await writeFile(join(out, "page-errors.json"), JSON.stringify(ctx.pageErrors, null, 2) + "\n");
  if (ctx.pageErrors.length || !ctx.records.some(r => r.completionId)
    || ctx.records.some(r => r.error || (r.http && r.http !== 200))) process.exitCode = 1;
}, options);
if (!process.exitCode && process.env.FLYA_ROUTE_ONLY !== "1") await verifyReconciliation(out);
