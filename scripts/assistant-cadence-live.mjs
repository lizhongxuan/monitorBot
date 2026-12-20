// OMB_SOURCE=/path/to/OpenMausBot node --env-file=.env scripts/assistant-cadence-live.mjs
// A disposable stack with a real model. Only the remote Git advertisement is synthetic.
// No worker runs queued polls. Check the committed schedule before tearing the stack down.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Pool } from "pg";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { reviewTab, leaveReview } from "../tests/monitor/chat-navigation.mjs";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { registerDemand } from "../server/routes/monitor/requests.ts";
import { prepareRequest } from "../server/monitor/request-analysis.ts";
import { requestInstall, answerAsk } from "../server/monitor/setting-asks.ts";
import { HEAD_OBJECT, headManifest, headScope } from "../server/monitor/github-head.ts";
import { tryPlugin, usePluginFetch } from "../server/monitor/my-settings.ts";
import { localScope } from "../server/monitor/personal.ts";

const repo = "demo/clock", branch = "release";
const out = resolve("tmp/assistant-cadence-" + Date.now());
console.log(out);

async function installSource(ctx) {
  const scope = localScope("local");
  const pool = new Pool({ connectionString: ctx.db.appUrl });
  const db = new MonitorDatabase(pool);
  const words = `帮我盯 ${repo} 的 ${branch} 分支`;
  try {
    const trial = await db.transaction(scope, async tx => {
      const actor = { ...scope, displayName: "owner", roles: ["super_admin"], authMode: "fixture", csrfToken: "" };
      const demand = await registerDemand(tx, actor, {
        requestId: randomUUID(), title: words, description: words, objectType: HEAD_OBJECT,
        scope: headScope(repo, branch), timeWindow: {},
      }, "chat");
      const draft = await prepareRequest(tx, String(demand.id));
      const offer = await requestInstall(tx, headManifest(repo, branch), { gapId: draft.gapIds[0], gapTitle: words, words });
      assert.equal(offer.kind, "card");
      return answerAsk(tx, offer.askId, true);
    });
    const row = "a".repeat(40) + " refs/heads/" + branch + "\n";
    const packet = (Buffer.byteLength(row) + 4).toString(16).padStart(4, "0") + row;
    usePluginFetch(async () => ({ status: 200, text: async () => "001e# service=git-upload-pack\n0000" + packet + "0000" }));
    const tried = await tryPlugin(db, scope, randomUUID(), trial.trialNeeded);
    assert.equal(tried.trial.ok, true, tried.trial.reason);
  } finally {
    usePluginFetch(undefined);
    await pool.end();
  }
}

await withStack(out, async ctx => {
  const { api, sql, page } = ctx;
  ctx.log = () => {};
  const call = async (path, body) => {
    const r = await api(path, body);
    assert.ok(r.status >= 200 && r.status < 300, path + " " + r.status);
    return r.body;
  };
  await until("assistant", async () => (await api("chats/assistant-status")).status === 200);
  await call("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model });
  await page.reload();
  await page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60000 });
  await installSource(ctx);
  const rule = async () => (await call("rules")).items.find(r => r.watch?.repo === repo);
  for (const action of ["confirmRule", "start"]) {
    const r = await rule();
    await call("rules/" + r.id + "/watch", { action, revision: r.watch.revision, requestId: randomUUID() });
  }
  const original = await rule();
  assert.equal(original.watch.seconds, 300);
  const first = await routed(ctx, await say(ctx, "GitHub 好像限制读取了，帮我把 release 的请求间隔调长一点。"));
  assert.equal(first.action, "clarifying");
  await page.locator("#chat-feed").getByText(first.answer.replaceAll("`", "").slice(0, 10)).last().waitFor();

  const start = Date.now();
  const turn = await say(ctx, "1小时");
  const inline = page.locator("#chat-feed [data-ask]:visible");
  await inline.waitFor({ timeout: 120000 });
  const visibleMs = Date.now() - start;
  const id = await inline.getAttribute("data-ask");
  const [result] = await sql(`SELECT routing->>'action' AS action, routing->>'inspections' AS inspections,
    round(extract(epoch from updated_at-created_at)*1000)::int AS elapsed FROM monitor_chat_turns WHERE id=$1`, [turn.id]);
  assert.equal(result.action, "github_cadence");
  assert.equal(result.inspections, "2");
  assert.deepEqual(await sql(`SELECT id, payload->>'to' AS seconds, payload->>'turnId' AS turn
    FROM monitor_setting_asks WHERE kind='cadence.change' AND status='OPEN'`), [{ id, seconds: "3600", turn: turn.id }]);
  assert.equal((await rule()).watch.seconds, 300);
  await inline.screenshot({ path: out + "/card.png" });
  await (await reviewTab(page)).click();
  await page.locator(`#chat-reviews [data-ask="${id}"]:visible`).waitFor();
  assert.equal(await inline.count(), 0);
  await leaveReview(page);
  await inline.getByRole("button", { name: "同意改成每 1 小时" }).click();
  await until("approved", async () =>
    (await sql("SELECT status FROM monitor_setting_asks WHERE id=$1", [id]))[0].status === "APPROVED");
  const { id: ruleId, watch } = await rule();
  assert.equal(ruleId, original.id);
  assert.equal(watch.collectorId, original.watch.collectorId);
  assert.equal(watch.branch, branch);
  assert.ok(watch.active && watch.ready);
  assert.equal(watch.seconds, 3600);
  assert.equal(watch.collectorVersion, 2);
  const jobs = await sql(`SELECT round(extract(epoch from available_at-now()))::int AS delay FROM jobs
    WHERE kind='collector.poll' AND status='QUEUED' AND aggregate_id=$1 AND payload->>'collectorVersion'='2'`, [watch.collectorId]);
  assert.equal(jobs.length, 1);
  assert.ok(jobs[0].delay > 3570 && jobs[0].delay <= 3600);
  assert.deepEqual(ctx.pageErrors, []);
  console.log("PASS", { model: ctx.omb.model, visibleMs, ...result, nextPollSeconds: jobs[0].delay });
}, { routingOnly: true, model: "deepseek-flash" });
