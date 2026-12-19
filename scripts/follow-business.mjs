// Opt-in end-to-end test. Separate local HOME, PostgreSQL, worker, browser and model relay.
// Only synthetic text is used. No task state, reminders or acceptance records are seeded.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { withStack, until, sha } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed, tasksAfter, settle, chain } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { sandboxAvailable } from "../server/monitor/sandbox.ts";

const late = process.argv[3] === "--late";
const reuse = process.argv[3] === "--reuse";
assert(
  process.argv.length === 3 || (process.argv.length === 4 && (late || reuse)),
  "Use <fresh-directory> [--late | --reuse]",
);
assert(process.argv[2], "Supply a fresh private directory");
assert(sandboxAvailable(), "Requires the local command sandbox");
const out = resolve(process.argv[2]);
await mkdir(out, { mode: 0o700 });
const log = (...args) => console.log(new Date().toISOString(), ...args);
await withStack(out, async (ctx) => {
  ctx.log = log;
  const status = await until("assistant", async () => (await ctx.api("chats/assistant-status")).body);
  if (!status.mainBot)
    assert((await ctx.api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model })).status < 300);
  await ctx.page.reload();
  await ctx.page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60_000 });
  const count = () => ctx.records.filter((r) => r.method === "POST").length;
  const ask = async (text) => {
    const n = count(),
      turn = await say(ctx, text);
    const result = await routed(ctx, turn);
    log(result.action, result.answer, "model calls", count() - n);
    assert.equal(result.action, "work");
    return turn;
  };
  const recommendation =
    "8 分钟后做演示。演示环境中退款和查单都已跑通，退款能多展示一步审批。根据退款审批自测结果，帮我挑一条演示流程，把理由写入本地 route.md，标题用「演示建议」。";
  const instruction =
    "每 1 分钟运行一次本机退款审批自测，有变化提醒我。这项检查请在它的任务目录里写 refund-check.mjs，由系统执行 node refund-check.mjs，读取同目录业务系统维护的 refund.json。仅当 approved 为 true 且退款金额 refundCents 不超过实付金额 paidCents 时退出码为 0，否则为 1。只写检查脚本，不要创建或修改业务数据，验收由系统运行。";
  const first = await ask(reuse ? instruction : recommendation + "演示前" + instruction);
  const rows = await tasksAfter(ctx, first, reuse ? 1 : 2, 15000);
  const [monitor] = await ctx.sql("SELECT id FROM monitor_tasks WHERE kind='monitor' AND id=ANY($1::uuid[])", [
    rows.map((r) => r.id),
  ]);
  const check = monitor?.id;
  assert(check, "Expected a monitoring task");
  const read = async (id) => (await ctx.sql("SELECT * FROM monitor_tasks WHERE id=$1", [id]))[0];
  const workspace = await until("watch workspace", async () => (await read(check)).workspace_path);
  const folder = await realpath(workspace);
  assert(folder.startsWith((await realpath(ctx.ws)) + sep));
  const publish = async (approved, refundCents) => {
    const order = { orderId: "DEMO-101", paidCents: 10000, refundCents, approved };
    log("order", JSON.stringify(order));
    await writeFile(join(folder, ".incoming"), JSON.stringify(order), { flag: "wx", mode: 0o600 });
    await rename(join(folder, ".incoming"), join(folder, "refund.json"));
  };
  await publish(true, 5000);
  const completed = async (id) => {
    const task = await settle(ctx, id, { timeout: 360000 });
    assert.equal(task.status, "DONE", task.summary);
    assert.equal(task.acceptance, "PASSED");
    return task;
  };
  const watch = await completed(check);
  const handover = reuse
    ? await ask(recommendation + "演示前沿用正在运行的本机退款审批自测，保持原频率，有变化提醒我。")
    : first;
  const [link] = await ctx.sql("SELECT * FROM monitor_follow_links WHERE source_turn_id=$1", [handover.id]);
  assert.equal(link?.check_task_id, check);
  assert.equal(link.owns_watch, !reuse);
  const result = await completed(link.result_task_id);
  log("delivered", watch.receipt, result.receipt);
  const evidence = { deliveries: [], events: [], deadline: link.until_at };
  const save = () => writeFile(join(out, "business.json"), JSON.stringify(evidence, null, 2) + "\n");
  const delivery = async (task, name) => {
    const [rev] = await ctx.sql("SELECT result_id FROM monitor_task_revisions WHERE task_id=$1 AND revision=$2", [
      task.id,
      task.revision,
    ]);
    assert(rev.result_id);
    const c = await chain(ctx, task.id);
    const last = c.results.at(-1);
    assert.equal(last.verdict, "PASSED");
    const proof = last.checks.find((a) => a.path === name && a.ok && a.sha256);
    assert(proof, JSON.stringify(last.checks).slice(0, 500));
    const local = await readFile(join(task.workspace_path, name));
    assert.equal(sha(local), proof.sha256);
    const card = ctx.page.locator('[data-delivery="' + rev.result_id + '"]').filter({ hasText: name });
    await card.waitFor({ timeout: 40000 });
    await card.hover();
    const [download, response] = await Promise.all([
      ctx.page.waitForEvent("download"),
      ctx.page.waitForResponse((r) =>
        r.url().startsWith(ctx.url + "/api/monitor/deliveries/" + rev.result_id + "/files/"),
      ),
      card.getByTitle("下载 " + name).click(),
    ]);
    assert.equal(response.status(), 200);
    assert.equal(download.suggestedFilename(), name);
    await download.saveAs(join(out, name));
    assert.equal(sha(await readFile(join(out, name))), proof.sha256);
    evidence.deliveries.push({
      name,
      sha256: proof.sha256,
      receipt: task.receipt,
      attempt: task.attempt,
      acceptedAt: last.checked_at,
      received: response.status(),
    });
    await save();
    log("verified file", name, proof.sha256, local.toString().slice(0, 160));
    return local.toString("utf8");
  };
  const alerts = async () =>
    (await ctx.api("reminders")).body.items.filter(
      (r) => r.task?.id === check && (r.problem || r.title.endsWith("已恢复正常")),
    );
  const event = async (ok, since) => {
    const state = await until(
      "scheduled watch " + ok,
      async () => {
        const t = await read(check);
        if (t.status !== "DONE" || t.watch_state.ended) throw new Error("watch stopped " + t.summary);
        const w = t.watch_state;
        return w.runs > since && w.lastOk === ok && w;
      },
      { timeout: 105000, every: 1000 },
    );
    const items = await alerts();
    log("watch", state.runs, state.lastOk, state.lastDetail, "alerts", items.length, items[0]?.impact);
    const [row] = await ctx.sql("SELECT title,created_at FROM monitor_reminders WHERE task_id=$1 AND dedupe_key=$2", [
      check,
      `watch:${check}:r${watch.revision}:${state.changeRun}`,
    ]);
    assert(row, "missing persisted transition");
    evidence.events.push({
      ok: state.lastOk,
      runs: state.runs,
      at: state.lastRunAt,
      title: row.title,
      alerts: items.length,
      impact: items[0]?.impact,
    });
    await save();
    return state;
  };
  const current = await read(result.id);
  assert.equal(current.follow_guard?.[link.id]?.ok, true, "no verified baseline on the first recommendation");
  const ready = (await read(check)).watch_state;
  assert(ready.lastOk);
  const start = count();
  const [criteria] = await ctx.sql(
    "SELECT checks,frozen_inputs FROM monitor_task_acceptance_criteria WHERE task_id=$1 AND task_revision=$2",
    [check, watch.revision],
  );
  assert(
    criteria.checks.some((c) => c.kind === "exit_code" && c.command?.join(" ") === "node refund-check.mjs"),
    "Missing live check",
  );
  evidence.command = "node refund-check.mjs";
  const script = await readFile(join(folder, "refund-check.mjs"));
  assert.equal(criteria.frozen_inputs["refund-check.mjs"], sha(script));
  assert(!criteria.frozen_inputs["refund.json"]);
  evidence.scriptSha256 = sha(script);
  evidence.baseline = true;
  await publish(false, 5000);
  assert.match(await delivery(result, "route.md"), /退款/);
  const fail = await event(false, ready.runs);
  assert.equal((await alerts()).length, 1);
  const [firstAlert] = await alerts();
  assert(firstAlert.impact?.includes("退款"));
  const impact = ctx.page.locator(".mb-reminder.is-problem .mb-impact").filter({ hasText: "退款" });
  await impact.waitFor({ timeout: 30000 });
  assert.equal(await impact.count(), 1);
  await until(
    "shown receipt",
    async () => (await alerts()).find((a) => a.id === firstAlert.id && a.state === "SHOWN"),
    { timeout: 30000 },
  );
  evidence.shown = true;
  await ctx.page.reload();
  assert.equal((await alerts()).length, 1);
  assert.equal((await alerts())[0].id, firstAlert.id);
  assert.equal(count(), start, "a model was called during the scheduled check");
  if (reuse) {
    const stop = await say(ctx, "演示取消了，结束这次跟进。原来的退款审批自测按原设置继续。");
    await routed(ctx, stop);
    const [detached] = await ctx.sql("SELECT detached_at FROM monitor_follow_links WHERE id=$1", [link.id]);
    assert(detached.detached_at);
    assert.equal((await alerts())[0].impact, undefined);
    const n = count();
    await publish(true, 5000);
    await event(true, fail.runs);
    assert.equal(count(), n);
    assert.equal((await alerts()).length, 2);
    assert.equal((await ctx.sql("SELECT id FROM monitor_tasks WHERE kind='monitor'")).length, 1);
    assert((await read(check)).watch_state.nextAt);
    assert.deepEqual(ctx.pageErrors, []);
    evidence.reused = { detached: true, stillRunning: true };
    await save();
    log("PASS", JSON.stringify(evidence.reused));
    return;
  }
  const opening = await ask("请根据这次演示建议写两句话作开场白，单独保存到本地 opening.md，标题用「演示开场白」。");
  const [file] = await tasksAfter(ctx, opening);
  assert.equal((await read(file.id)).follow_link_id, link.id, "missing file binding");
  // Delay only visibility of the real receipt. The worker, sandbox, check
  // schedule, model responses and accepted files are all unmodified.
  if (late) {
    const sent = await until(
      "guarded file dispatch",
      async () => {
        const task = await read(file.id);
        if (task.status !== "RUNNING" || !task.native_run?.request) return;
        const response = await fetch(ctx.omb.origin + "/api/threads/" + task.thread_id + "/messages?limit=100", {
          headers: { Origin: ctx.omb.origin },
        });
        if (!response.ok) return;
        const line = (await response.json()).messages.find((m) => m.id === task.native_run.request);
        return line && { task, at: line.at };
      },
      { timeout: 180000, every: 200 },
    );
    assert.equal(sent.task.follow_guard[link.id]?.ok, false);
    const delayed = (ctx.freeze = { thread: sent.task.thread_id, at: sent.at });
    const path = join(sent.task.workspace_path, "opening.md");
    let digest;
    try {
      digest = await until(
        "local draft",
        async () => {
          const bytes = await readFile(path);
          return bytes.length && delayed.hidden && sha(bytes);
        },
        { timeout: 120000 },
      );
      assert.equal((await read(file.id)).status, "RUNNING");
      await publish(true, 5000);
      await event(true, fail.runs);
      assert.equal((await read(file.id)).status, "RUNNING");
    } finally {
      ctx.freeze = undefined;
    }
    const stopped = await settle(ctx, file.id, { timeout: 90000 });
    assert.equal(stopped.status, "PAUSED", stopped.summary);
    assert.equal(sha(await readFile(path)), digest);
    const stale = await chain(ctx, file.id);
    assert.equal(stale.results.length, 0);
    assert(stale.audit.some((e) => e.action === "follow.delivery.withheld"));
    assert(!stale.plans.some((p) => p.purpose === "improve"));
    const [revision] = await ctx.sql("SELECT result_id FROM monitor_task_revisions WHERE task_id=$1 AND revision=$2", [
      file.id,
      stopped.revision,
    ]);
    assert.equal(revision.result_id, null);
    assert.deepEqual(ctx.pageErrors, []);
    evidence.withheld = { status: stopped.status, hidden: delayed.hidden, draftSha256: digest, delivered: false };
    await save();
    log("PASS", JSON.stringify(evidence.withheld));
    return;
  }
  const draft = await delivery(await completed(file.id), "opening.md");
  assert.match(draft, /演示开场白/);
  assert(
    !draft.includes("退款") && !draft.includes("审批") && !draft.includes("查单"),
    "draft relies on a failed step",
  );
  const idle = count();
  await publish(true, 5000);
  const back = await event(true, fail.runs);
  const before = await alerts();
  assert.equal(before.length, 2);
  assert(before.find((x) => x.problem)?.impact?.includes("已复验通过"));
  await ctx.restartWorker();
  await publish(true, 12000);
  const second = await event(false, back.runs);
  assert.equal((await alerts()).length, 3);
  assert(second.changeRun > back.changeRun);
  await publish(true, 5000);
  await event(true, second.runs);
  assert.equal((await alerts()).length, 4);
  await until("deadline", async () => (await read(check)).watch_state?.ended === "deadline", {
    timeout: 300000,
    every: 1500,
  });
  const final = (await read(check)).watch_state;
  assert(!final.nextAt);
  await until("no scheduled checks remain", async () => {
    const live = await ctx.sql(
      "SELECT 1 FROM jobs WHERE aggregate_id=$1 AND kind='task.watch' AND status IN ('QUEUED','RUNNING')",
      [check],
    );
    return !live.length;
  });
  assert.equal((await alerts()).length, 4);
  assert(!(await alerts()).some((a) => a.impact));
  assert.equal(count(), idle);
  assert.deepEqual(ctx.pageErrors, []);
  const logs = join(ctx.tmp, "home", ".monitorbot", "sandbox", "checks");
  const history = [];
  for (const name of (await readdir(logs)).sort()) {
    const r = JSON.parse(await readFile(join(logs, name), "utf8"));
    if (r.workspace === folder && r.command.some((a) => a === "refund-check.mjs" || a === "./refund-check.mjs")) {
      assert(r.sandboxed && !r.timedOut);
      if (history.at(-1) !== r.exitCode) history.push(r.exitCode);
    }
  }
  assert.deepEqual(history, [0, 1, 0, 1, 0]);
  evidence.sandboxedTransitions = history;
  evidence.final = { runs: final.runs, ended: final.ended, alerts: 4, calls: count(), idleModelCalls: count() - idle };
  await save();
  log("PASS", JSON.stringify(evidence.final));
});
