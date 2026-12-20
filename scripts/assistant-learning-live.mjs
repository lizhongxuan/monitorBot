// Real OMB, a disposable PostgreSQL cluster and only synthetic chat input. No prompt or API key in the report.
// S2 explicitly replaces one synthetic first draft before verification. All model replies and checks run normally.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { verify } from "../tests/monitor/flywheel-e2e/verify.mjs";
import { policyInstruction, policyVersion } from "../server/monitor/assistant-policy.ts";
import { say, routed, tasksAfter, settle, chain, scenarios } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { withStack, until, sha } from "../tests/monitor/flywheel-e2e/stack.mjs";
const group = process.env.LEARNING_GROUP === "1";
const disabled = process.env.FLYA_LEARNING === "0";
const out = resolve("tmp/assistant-learning-" + Date.now());
console.log(out);

await withStack(
  out,
  async (ctx) => {
    const { page, sql, api } = ctx;
    ctx.log = (...args) => console.log(...args);
    const status = await until("main assistant", async () => {
      const r = await api("chats/assistant-status");
      return r.status === 200 && r.body;
    });
    if (!status.mainBot)
      assert.ok((await api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model })).status < 300);
    await page.reload();
    const seen = [];
    let stage;
    const method = "去重选行前，核对这次需求给的比较列";
    ctx.hold = {
      match(body, raw) {
        const turns = body.messages
          .filter((m) => m.role === "user")
          .map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => p.text).join("")));
        const text = turns.at(-1) ?? "";
        const role = ["main", "worker", "review"].find((r) => text.includes(policyInstruction(r)));
        if (!role) return false;
        const tools = body.messages.flatMap((m) => (m.tool_calls ?? []).map((t) => t.function?.name));
        seen.push({
          stage,
          role,
          policyVersion,
          requestHash: sha(raw),
          method: text.includes(method),
          currentColumns: text.includes(group ? "「更新时间、下单时间」" : "「下单时间」"),
          priorRows: text.includes("|Z1|"),
          task: text.includes("新任务 T-"),
          tools: [...new Set(tools)],
        });
        return false;
      },
    };
    const report = {
      policyVersion,
      injection: "S2 only: controlled first draft replacement before verification",
      cases: [],
    };
    const save = () =>
      writeFile(
        join(out, "evidence.json"),
        JSON.stringify(
          {
            ...report,
            seen: seen.map((s) => {
              const rec = ctx.records.find((r) => r.requestHash === s.requestHash);
              return { ...s, model: rec?.returnedModel, completion: rec?.completionId, http: rec?.http };
            }),
          },
          null,
          2,
        ),
      );
    const independent = async (stage) => {
      const prefix = stage === "second" ? "B" : "C";
      const filename = stage + ".json";
      const message = [
        "另交办一件新任务，单独交付一个新文件，之前的结果保持原样。",
        "按客户分组，按下单时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 " + filename + "。",
        "客户|行标|序号|下单时间|更新时间",
        "北|" + prefix + "1|1|2026-12-01T00:00Z|2026-12-08T00:00Z",
        "北|" + prefix + "2|2|2026-12-07T00:00Z|2026-12-02T00:00Z",
        "南|" + prefix + "3|3||2026-12-08T00:00Z",
      ].join("\n");
      const turn = await say(ctx, message);
      const route = await routed(ctx, turn);
      assert.equal(route.action, "work", route.answer);
      const [t] = await tasksAfter(ctx, turn, 1, 60_000);
      const task = await settle(ctx, t.id);
      const c = await chain(ctx, t.id);
      console.log(stage, task.status, task.acceptance);
      assert.equal(task.status, "DONE", task.summary);
      const [{ result_id }] = await sql(
        "SELECT result_id FROM monitor_task_revisions WHERE task_id=$1 AND revision=1",
        [t.id],
      );
      const delivery = page.locator(`[data-delivery="${result_id}"]`);
      await delivery.waitFor({ timeout: 30_000 });
      const index = (await delivery.locator(".chat-file").allTextContents()).findIndex((l) => l.includes(filename));
      assert.ok(index >= 0);
      const response = await page.request.get(ctx.url + "/api/monitor/deliveries/" + result_id + "/files/" + index);
      assert.equal(response.status(), 200);
      const bytes = await response.body();
      const artifact = JSON.parse(bytes);
      assert.deepEqual(artifact, { keep: [prefix + "2"], review: [prefix + "3"], ask: false });
      const screenshot = join(out, stage + ".png");
      await page.screenshot({ path: screenshot });
      // Delivery is ready before result notification. Wait for both before taking the isolation snapshot.
      await until(
        "task result reminder",
        async () => (await sql("SELECT 1 FROM monitor_reminders WHERE task_id=$1 AND kind='RESULT'", [t.id])).length,
        { timeout: 60_000 },
      );
      return {
        taskId: t.id,
        receipt: task.receipt,
        status: task.status,
        acceptance: task.acceptance,
        actualDiff: [],
        sha_at_acceptance: c.results.at(-1).checks.find((k) => k.path === filename)?.sha256,
        sha_at_delivery: sha(bytes),
        received: { sha256: sha(bytes) },
        acceptance_results: c.results.map((r) => ({ verdict: r.verdict, id: r.id, attempt: r.attempt })),
        artifact,
        screenshot,
      };
    };
    const run = async (id) => {
      stage = id;
      const scenario = id === "S2" ? "S2" : group ? (id === "second" ? "GROUP" : "S1c") : undefined;
      const result = scenario ? await scenarios.find((s) => s.id === scenario).run(ctx) : await independent(id);
      const [task] = await sql("SELECT managed_bot_id,managed_version FROM monitor_tasks WHERE id=$1", [result.taskId]);
      const decisions = await sql(
        "SELECT status,output,native_run->>'policyVersion' AS policy FROM monitor_task_plans WHERE task_id=$1 AND purpose='method'",
        [result.taskId],
      );
      const sends = await sql(
        "SELECT attempt,carry,manifest,receipt_state FROM monitor_context_deliveries WHERE task_id=$1 ORDER BY attempt,submission_seq",
        [result.taskId],
      );
      const trials = await sql(
        "SELECT kind,status FROM monitor_managed_bot_runs WHERE managed_bot_id=$1 AND kind='trial'",
        [task.managed_bot_id],
      );
      const [{ steps }] = await sql("SELECT native_run->'steps' AS steps FROM monitor_tasks WHERE id=$1", [
        result.taskId,
      ]);
      const tools = steps.filter((s) => s.tool).map(({ at, id, tool, result }) => ({ at, id, tool, result }));
      const entry = { ...result, task, decisions, sends, trials, tools };
      report.cases.push(entry);
      await save();
      console.log(
        id,
        result.status,
        result.acceptance,
        result.actualDiff,
        "decisions",
        decisions.map((x) => x.output?.value?.apply),
        "tools",
        seen
          .filter((x) => x.stage === id)
          .flatMap((x) => x.tools)
          .slice(-5),
      );
      assert.equal(result.status, "DONE");
      assert.equal(result.acceptance, "PASSED");
      assert.ok(trials.some((t) => t.status === "PASSED"));
      assert.deepEqual(result.actualDiff, []);
      assert.ok(result.sha_at_acceptance);
      assert.equal(result.sha_at_acceptance, result.sha_at_delivery);
      assert.equal(result.sha_at_acceptance, result.received?.sha256);
      assert.ok(
        sends.length &&
          sends.every((s) => s.receipt_state === "accepted" && s.manifest?.policyVersion === policyVersion),
      );
      assert.ok(seen.some((s) => s.stage === id && s.role === "main"));
      assert.ok(seen.some((s) => s.stage === id && s.role === "worker" && s.task));
      return entry;
    };
    try {
      const first = await run("S2");
      assert.ok(first.injections.some((i) => i.judgedInjected && i.verdict === "FAILED"));
      if (disabled) {
        const [counts] = await sql(`SELECT (SELECT count(*)::int FROM monitor_improvement_records) AS lessons,
          (SELECT count(*)::int FROM monitor_lesson_hits) AS hits, (SELECT count(*)::int FROM monitor_task_plans WHERE purpose='method') AS reviews`);
        assert.deepEqual(counts, { lessons: 0, hits: 0, reviews: 0 });
        assert.ok(first.sends.every((s) => !s.manifest.learning && !s.manifest.carried.length));
        report.disabled = counts;
        report.passed = true;
        console.log("PASS (learning disabled)", out);
        return;
      }
      const [hit] = await sql(
        `SELECT m.id,m.capability,m.check_key,h.acceptance_result_id,h.task_id
      FROM monitor_improvement_records m JOIN monitor_lesson_hits h ON h.record_id=m.id
      WHERE h.task_id=$1 AND m.origin='acceptance' AND m.check_key='v1:row_selection.keep'`,
        [first.taskId],
      );
      assert.ok(hit && hit.capability === "row-selection");
      assert.ok(first.acceptance_results.some((r) => r.id === hit.acceptance_result_id && r.verdict === "FAILED"));
      report.hit = hit;
      await ctx.restartWorker();
      const second = await run("second");
      assert.equal(second.task.managed_bot_id, first.task.managed_bot_id);
      assert.equal(second.task.managed_version, first.task.managed_version);
      const review = second.decisions.find((d) => d.status === "DONE");
      assert.equal(review?.policy, policyVersion);
      assert.ok(review.output.value.apply.includes("dedup.selection_key"));
      assert.ok(review.output.value.offered.some((m) => m.id === hit.id && m.mode === "filled"));
      assert.ok(second.sends[0].manifest.carried.some((m) => m.id === hit.id));
      for (const role of ["review", "worker"]) {
        const cases = seen.filter((x) => x.stage === "second" && x.role === role && x.method);
        assert.ok(cases.length && cases.every((c) => c.currentColumns && !c.priorRows), role);
        assert.ok(
          cases.some((c) =>
            ctx.records.some((r) => r.requestHash === c.requestHash && r.http === 200 && r.returnedModel && r.usage),
          ),
        );
      }
      const writes = second.tools.findLastIndex((t) => t.tool === "write" && t.result === "成功");
      assert.ok(
        writes >= 0 && second.tools.slice(writes + 1).some((t) => t.tool === "read" && t.result === "成功"),
        "read after successful write",
      );
      // Exercise a real isolated candidate via the configuration handler. The original sample must never be replayed.
      stage = "candidate";
      const production = async () =>
        sql(`SELECT t.id,t.revision,t.status,t.attempt,t.watch_state,
        (SELECT count(*)::int FROM monitor_reminders r WHERE r.task_id=t.id) AS reminders,
        (SELECT count(*)::int FROM monitor_task_acceptance_results a WHERE a.task_id=t.id) AS verdicts,
        (SELECT count(*)::int FROM monitor_lesson_hits h WHERE h.task_id=t.id) AS facts
        FROM monitor_tasks t ORDER BY t.id`);
      const before = await production();
      const upgrade = await scenarios.find((s) => s.id === "PROMOTE").run(ctx);
      const after = await production();
      report.trial = { upgrade, before, after };
      await save();
      verify({ ...upgrade, scenario: "PROMOTE" });
      assert.deepEqual(after, before);
      assert.ok(seen.some((s) => s.stage === "candidate" && s.role === "worker"));
      assert.ok(!seen.some((s) => s.stage === "candidate" && s.priorRows));
      const revoked = await api("improvement-records/" + hit.id + "/invalidate", {});
      assert.equal(revoked.body?.invalidated, true);
      report.revoked = revoked.body;
      await ctx.restartWorker();
      const third = await run("third");
      assert.equal(third.task.managed_bot_id, first.task.managed_bot_id);
      assert.equal(third.task.managed_version, first.task.managed_version);
      assert.ok(!third.decisions.some((d) => d.output?.value?.offered.some((c) => c.id === hit.id)));
      assert.ok(!third.sends.some((s) => s.manifest.carried.some((c) => c.id === hit.id)));
      assert.ok(!seen.some((s) => s.stage === "third" && s.method));
      assert.ok(
        seen.some((s) => s.stage === "second" && s.role === "worker" && s.method && s.tools.some((t) => t === "read")),
        "worker read-back",
      );
      assert.deepEqual(ctx.pageErrors, []);
      report.passed = true;
      console.log("PASS", out);
    } finally {
      await save();
    }
  },
  { model: "deepseek-flash", env: { MONITOR_LEARNING: disabled ? "0" : "1" } },
);
