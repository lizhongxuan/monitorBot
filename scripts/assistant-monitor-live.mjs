// All messages and source records are synthetic. The worker, the OMB conversation, the model,
// the HTTP source, PostgreSQL and both delivery receipts run really, in a disposable stack.
import { randomUUID, createHash } from "node:crypto";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { policyInstruction, policyVersion } from "../server/monitor/assistant-policy.ts";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { runPatrol } from "../server/monitor/patrol.ts";
import { Pool } from "pg";

const out = resolve("tmp/assistant-monitor-" + Date.now());
console.log(out);
await withStack(out, async (ctx) => {
  const { api, page, sql } = ctx;
  ctx.log = async () => {};
  const evidenceByHash = new Map();
  ctx.hold = {
    match(body, raw) {
      const user = body.messages.findLast((m) => m.role === "user");
      const prompt =
        typeof user?.content === "string" ? user.content : (user?.content ?? []).map((p) => p.text).join("");
      const role = ["main", "worker", "review"].find((r) => prompt.includes(policyInstruction(r)));
      if (role)
        evidenceByHash.set(createHash("sha256").update(raw).digest("hex"), {
          role,
          policyVersion,
          order: prompt.includes("PO1"),
          triage: prompt.includes("verdict.json"),
          quote: prompt.includes("引用的监控记录"),
        });
      return false;
    },
  };
  const call = async (path, body) => {
    const result = await api(path, body);
    assert.ok(
      result.status >= 200 && result.status < 300,
      path + " " + result.status + " " + JSON.stringify(result.body).slice(0, 450),
    );
    return result.body;
  };
  const status = await until("status", async () => (await api("chats/assistant-status")).body);
  if (!status.mainBot) await call("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model });
  await page.reload();
  await page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60000 });
  const [member] = await sql(
    'select id,organization_id as "organizationId",project_id as "projectId",user_id as "userId" from monitor_chats where kind=\'main\'',
  );
  const pool = new Pool({ connectionString: ctx.db.appUrl });
  const db = new MonitorDatabase(pool);
  const received = [],
    reads = [];
  let records = [],
    fail = false,
    observed,
    reuseSnapshot = false;
  const source = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && ["/orders", "/orders?offset=second"].includes(req.url)) {
      reads.push(req.url);
      const last = req.url !== "/orders";
      if (last && fail) {
        res.writeHead(503);
        return res.end();
      }
      if (!last && !reuseSnapshot) observed = new Date().toISOString();
      const more = !last && records.length > 100;
      return res.end(
        JSON.stringify({
          items: last ? records.slice(100) : records.slice(0, 100),
          observed,
          total: records.length,
          next: more ? "second" : null,
        }),
      );
    }
    if (req.method === "POST" && req.url === "/inbox") {
      let body = "";
      for await (const part of req) body += part;
      received.push(body);
      return res.end(JSON.stringify({ code: 0 }));
    }
    res.writeHead(404);
    res.end();
  });
  source.listen(0, "127.0.0.1");
  await once(source, "listening");
  const base = "http://127.0.0.1:" + source.address().port;
  const talk = async (message, eventId) => {
    const before = ctx.records.length;
    const requestId = randomUUID();
    if (eventId) await call("chats/messages", { chatId: member.id, eventId, requestId, message });
    const turn = eventId
      ? (await sql("SELECT id FROM monitor_chat_turns WHERE request_id=$1", [requestId]))[0]
      : await say(ctx, message);
    const r = await routed(ctx, turn);
    const [{ answer }] = await sql("SELECT answer FROM monitor_chat_turns WHERE id=$1", [turn.id]);
    console.log("CHAT", r.action, answer?.slice(0, 500));
    assert.ok(ctx.records.slice(before).some((x) => x.http === 200 && x.returnedModel && x.usage));
    return answer;
  };
  try {
    for (const manifest of [
      {
        id: "watchorders",
        name: "订单复核台",
        kind: "source",
        adapter: "http_poll",
        version: 1,
        provides: {
          objects: ["order"],
          fields: ["id", "time", "amount", "state", "stage", "version"],
          freshnessSeconds: 600,
          idField: "id",
          timeField: "time",
          versionField: "version",
          asOfField: "observed",
          records: "items",
          pagination: { nextField: "next", cursorParam: "offset" },
        },
        endpoints: [{ method: "GET", url: base + "/orders" }],
        needs: [],
      },
      {
        id: "watchmail",
        name: "验收站内信",
        kind: "channel",
        adapter: "webhook",
        version: 1,
        provides: { sends: ["alert", "decision"], to: "本机验收" },
        endpoints: [{ method: "POST", url: base + "/inbox", sender: "server-only" }],
        needs: [],
      },
    ]) {
      const card = await call("plugins", { manifest });
      assert.equal(card.kind, "card");
      assert.equal(received.length, 0);
      if (manifest.kind === "source") assert.equal(reads.length, 0);
      const result = await call("setting-asks/" + card.askId + "/answer", { yes: true });
      console.log(manifest.id, result.notice);
    }
    const [{ id: capabilityId }] = await sql("SELECT id FROM capabilities WHERE source_ref='plugin://watchorders'");
    const register = async (type, name, definition, fields = {}) => {
      const { id } = await call(type, { name, definition, ...fields, requestId: randomUUID() });
      await call(type + "/" + id + "/versions/1/reviews", {
        requestId: randomUUID(),
        expectedVersion: 1,
        decision: "approve",
      });
      await call(type + "/" + id + "/actions", { requestId: randomUUID(), expectedVersion: 1, action: "activate" });
      return id;
    };
    const binding = { capabilityId, objectType: "order" };
    const collector = await register("collectors", "订单检查", binding, { cadenceSeconds: 600 });
    const audits = () =>
      sql(
        "SELECT outcome,details,occurred_at FROM audit_log WHERE object_id=$1 AND action='collector.poll' ORDER BY occurred_at",
        [collector],
      );
    await until("建立后首次检查", async () => (await audits()).length);
    const rule = await register(
      "rules",
      "订单阻塞",
      {
        ...binding,
        checks: [
          {
            id: "blocked",
            field: "state",
            operator: "equals",
            value: "BLOCKED",
            outcome: "RISK",
            reason: "订单未获放行",
          },
        ],
        defaultOutcome: "PASS",
      },
      { severity: "HIGH" },
    );
    const amount = await register("rules", "订单超额", {
      ...binding,
      checks: [
        { id: "over", field: "amount", operator: "greater_than", value: 10000, outcome: "RISK", reason: "订单超预算" },
      ],
      defaultOutcome: "PASS",
    });
    const poll = async () => {
      const n = (await audits()).length;
      const queued = await sql(
        "UPDATE jobs SET available_at=now() WHERE kind='collector.poll' AND status='QUEUED' AND aggregate_id=$1 RETURNING id",
        [collector],
      );
      assert.equal(queued.length, 1);
      const row = await until("采集回执", async () => (await audits())[n], { timeout: 45000 });
      console.log("POLL", row.outcome, JSON.stringify(row.details));
      return row;
    };
    const verdicts = (ruleId, ref) =>
      sql(
        `SELECT v.outcome,v.reason,e.id,e.status,n.status as delivery FROM verdicts v
      JOIN monitor_events e ON e.id=v.event_id JOIN rule_versions rv ON rv.id=e.rule_version_id
      LEFT JOIN LATERAL (SELECT status FROM notifications WHERE ticket_id=v.ticket_id ORDER BY created_at DESC LIMIT 1) n ON true
      WHERE rv.rule_id=$1 AND e.object_ref=$2 ORDER BY v.created_at`,
        [ruleId, ref],
      );
    const blocked = async (ref) =>
      until(
        "订阅风险送达 " + ref,
        async () => (await verdicts(rule, ref)).find((v) => v.outcome === "RISK" && v.delivery === "DELIVERED"),
        { timeout: 100000 },
      );
    const time = new Date().toISOString();
    records = Array.from({ length: 101 }, (_, i) => ({
      id: "PO" + (i + 1),
      time,
      amount: 3,
      state: i === 100 ? "BLOCKED" : "OPEN",
      version: 1,
    }));
    const success = await poll();
    assert.equal(success.outcome, "SUCCEEDED");
    assert.equal(success.details.read, 101);
    assert.ok(reads.includes("/orders?offset=second"));
    console.log("101", await blocked("PO101"));
    const trust = async () =>
      (await sql("SELECT last_success_at FROM collector_poll_cursors WHERE collector_id=$1", [collector]))[0]
        .last_success_at;
    const before = await trust();
    records[0] = { id: "PO1", time, state: "BLOCKED", version: 2 };
    const arrival = await register("rules", "等待签收单", {
      ...binding,
      expectedArrival: {
        objectRef: "DO-9",
        dueAt: new Date(Date.now() - 10000).toISOString(),
        graceSeconds: 5,
        stopAt: new Date(Date.now() + 3600000).toISOString(),
      },
    });
    const firstPageArrival = await register("rules", "等待首单", {
      ...binding,
      expectedArrival: {
        objectRef: "PO1",
        dueAt: new Date(Date.now() + 60000).toISOString(),
        stopAt: new Date(Date.now() + 3600000).toISOString(),
      },
    });
    fail = true;
    const gap = await poll();
    assert.equal(gap.outcome, "FAILED");
    assert.deepEqual(await trust(), before);
    const known = await blocked("PO1");
    console.log("risk", known);
    const seen = await verdicts(firstPageArrival, "PO1");
    assert.deepEqual(seen.map((v) => v.outcome), ["PASS"]);
    assert.match(seen[0].reason, /未查全/);
    assert.equal(seen[0].delivery, null);
    assert.deepEqual(
      (await verdicts(arrival, "DO-9")).map((v) => v.outcome),
      ["UNKNOWN"],
    );
    const unknown = await until(
      "独立证据缺口",
      async () => (await verdicts(amount, "PO1")).find((v) => v.outcome === "UNKNOWN"),
      { timeout: 180000 },
    );
    console.log("unknown", unknown);
    const triage = await sql(
      "SELECT verdict,status,array_length(source_event_ids,1) n FROM monitor_event_investigations WHERE object_ref='PO1'",
    );
    console.log("triage", triage);
    assert.ok(triage.some((t) => t.verdict === "UNKNOWN" && t.status === "DECIDED"));
    const patrol = () => runPatrol(db, member);
    await patrol();
    const fault = async () =>
      (
        await sql(
          "SELECT status,recovery FROM monitor_patrol_faults WHERE collector_id=$1 AND kind='SILENT' ORDER BY detected_at DESC",
          [collector],
        )
      )[0];
    assert.equal((await fault()).status, "OPEN");
    const coverage = await call("collectors/" + collector + "/coverage");
    console.log("coverage", coverage);
    assert.match(coverage.reason, /第 2 页/);
    const answer = await talk("查一下我接入的订单复核台和验收站内信，两个都已启用吗？");
    assert.match(answer, /订单复核台/);
    assert.match(answer, /验收站内信/);
    const receipt = async (id) =>
      await sql(
        `SELECT ch.outcome,ch.attempts,n.delivery_ref='local-in-app:'||n.id::text AS local
      FROM monitor_reminders m JOIN monitor_channel_sends ch ON ch.ref='reminder:'||m.id::text
      JOIN notifications n ON n.id=m.notification_id WHERE m.event_id=$1 AND ch.plugin_id='watchmail'`,
        [id],
      );
    await until(
      "核对金额与阻塞提醒回执",
      async () =>
        (await receipt(known.id)).some((r) => r.local && r.outcome === "SENT") &&
        (await receipt(unknown.id)).some((r) => r.local && r.outcome === "SENT"),
    );
    assert.deepEqual(await receipt(known.id), [{ outcome: "SENT", attempts: 1, local: true }]);
    assert.equal(received.filter((r) => r.includes("确认风险：PO1\\n")).length, 1);
    assert.equal(received.filter((r) => r.includes("等你决定：PO1")).length, 1);
    assert.equal(
      received.some((r) => r.includes("判不了，要你看") || r.includes(" · 已完成")),
      false,
    );
    const notified = received.filter((v) => v.includes("确认风险：PO1\\n")).length;
    const response = await talk(
      "引用的订单发生了什么？这轮全部读完了吗？帮我核对这条提醒的送达记录，别重发。",
      known.id,
    );
    assert.match(response, /PO1|放行|阻塞/);
    assert.match(response, /页|未查全|没读完/);
    assert.match(response, /送达|已发|接收|投递|收到/);
    assert.equal(received.filter((v) => v.includes("确认风险：PO1\\n")).length, notified);
    const { items } = await call("triage");
    const item = items.find((i) => i.objectRef === "PO1");
    assert.deepEqual(item.eventIds, [unknown.id]);
    assert.deepEqual(await call("triage/" + item.id + "/decide", { choice: "pass" }), { choice: "pass", events: 1 });
    assert.equal((await verdicts(rule, "PO1")).at(-1).outcome, "RISK");
    assert.equal((await verdicts(amount, "PO1")).at(-1).outcome, "PASS");
    fail = false;
    await patrol();
    assert.equal((await fault()).status, "OPEN");
    const retried = await poll();
    assert.equal(retried.outcome, "SUCCEEDED");
    assert.ok((await trust()) > before);
    await patrol();
    assert.equal((await fault()).status, "RECOVERED");
    console.log("fault", await fault());
    const recovered = await call("collectors/" + collector + "/coverage");
    assert.equal(recovered.current, "OK");
    assert.ok(recovered.gaps.find((g) => g.cause === "SOURCE_ERROR" && g.status === "MISSING"));
    await poll();
    assert.equal((await verdicts(rule, "PO1")).filter((v) => v.outcome === "RISK").length, 1);
    const missing = await verdicts(arrival, "DO-9");
    assert.deepEqual(
      missing.map((v) => v.outcome),
      ["UNKNOWN", "RISK"],
    );
    assert.equal(missing[0].id, missing[1].id);
    records.push({ id: "DO-9", amount: 1, state: "OPEN", version: 1, time: new Date().toISOString() });
    await poll();
    const settled = await verdicts(arrival, "DO-9");
    assert.deepEqual(
      settled.map((v) => v.outcome),
      ["UNKNOWN", "RISK", "PASS"],
    );
    assert.equal(settled.at(-1).status, "RESOLVED");
    await until(
      "到期缺口和异常分别收到回执",
      async () => (await receipt(settled[0].id)).filter((r) => r.outcome === "SENT").length === 2,
    );
    assert.deepEqual(
      (await receipt(settled[0].id)).map((r) => r.outcome),
      ["SENT", "SENT"],
    );
    const evidence = await sql(
      "SELECT content->>'result' AS result FROM evidence WHERE event_id=$1 ORDER BY created_at",
      [settled[0].id],
    );
    assert.deepEqual(
      evidence.map((e) => e.result),
      ["UNKNOWN", "MISSING", "LATE"],
    );
    console.log("arrival", settled);
    console.log("sent", await sql("SELECT title,outcome,attempts FROM monitor_channel_sends ORDER BY created_at"));
    await until("回环渠道送达", async () => received.some((v) => v.includes("PO101")), { timeout: 30000 });
    assert.equal(received.filter((v) => v.includes("PO101")).length, 1);
    console.log(
      "receipts",
      received.map((v) => v.slice(0, 100)),
    );
    const policy = ctx.records
      .filter((c) => c.http === 200 && c.usage && evidenceByHash.has(c.requestHash))
      .map((c) => ({ requestHash: c.requestHash, ...evidenceByHash.get(c.requestHash) }));
    console.log("POLICY", JSON.stringify(policy));
    assert.ok(policy.some((p) => p.role === "worker" && p.triage && p.order));
    assert.ok(policy.some((p) => p.role === "main" && p.quote && p.order));
    // A narrow, explicitly approved rename. No change to the threshold, severity, access or recipients.
    await call("rules/" + rule + "/field-remap-grants", { requestId: randomUUID(), fields: ["state"] });
    const proof = async () =>
      (
        await sql(
          "SELECT m.status,m.reason,m.evidence->'liveRead' AS live,m.checks,m.mapping,f.status AS fault FROM monitor_field_remap_runs m JOIN monitor_patrol_faults f ON f.id=m.fault_id WHERE m.rule_id=$1 ORDER BY m.created_at DESC LIMIT 1",
          [rule],
        )
      )[0];
    records = [1, 2, 3].map((i) => ({
      id: "B" + i,
      time: new Date().toISOString(),
      amount: 1,
      stage: i === 2 ? "BLOCKED" : "OPEN",
      version: 1,
    }));
    await poll();
    const scan = await patrol();
    console.log("SCAN", JSON.stringify(scan.checks), scan.remap);
    assert.equal(scan.remap.length, 1);
    const repair = await until("自动修复", async () => {
      const r = await proof();
      return r && r.status !== "SWITCHING" && r;
    });
    console.log("REMAP", JSON.stringify(repair));
    assert.equal(repair.status, "SWITCHED");
    assert.deepEqual(repair.mapping, { state: "stage" });
    assert.equal(repair.live, null);
    await patrol();
    assert.equal((await proof()).fault, "OPEN");
    reuseSnapshot = true;
    const cached = await poll();
    await patrol();
    assert.equal((await proof()).fault, "OPEN");
    assert.equal((await proof()).live, null);
    reuseSnapshot = false;
    const verify = await poll();
    assert.equal(verify.details.emitted, 0);
    await patrol();
    const liveProof = await proof();
    assert.equal(liveProof.live?.count, 3);
    assert.equal(liveProof.fault, "RECOVERED");
    const liveHealth = await call("patrol");
    assert.ok(
      liveHealth.latest && liveHealth.faults.some((f) => f.kind === "FIELD_CHANGE" && f.status === "RECOVERED"),
    );
    console.log("RECOVERED", JSON.stringify(liveProof.live));
    records.push({ id: "NEW-ORDER", time: new Date().toISOString(), amount: 6, stage: "BLOCKED", version: 1 });
    await poll();
    const postRisk = await blocked("NEW-ORDER");
    console.log("RISK-AFTER-REMAP", postRisk);
    assert.equal(liveProof.live.sourceObservedAt, verify.details.lastSourceObservedAt);
    assert.ok(liveProof.live.sourceObservedAt > cached.details.lastSourceObservedAt);
    const calls = ctx.records.filter((x) => x.http === 200 && x.usage).length;
    const report = {
      model: ctx.omb.model,
      calls,
      policyVersion,
      policy,
      inputs:
        "授权卡与配置走浏览器 API，主对话走浏览器，引用原异常走对话 API。临时数据库只将已排队轮询时间提前，来源和收件箱均为本机合成 HTTP 数据。",
      first: success.details,
      gap: gap.details,
      coverage,
      known,
      seen,
      unknown,
      triage,
      answer,
      response,
      receipt: await receipt(known.id),
      retry: retried.details,
      history: recovered.gaps,
      arrival: evidence,
      remap: repair,
      patrol: scan.checks,
      staleRejected: cached.details.lastSourceObservedAt,
      verified: liveProof.live,
      postRisk,
    };
    await writeFile(out + "/monitor-proof.json", JSON.stringify(report, null, 2) + "\n");
    console.log("PASS", ctx.omb.model, ctx.records.filter((x) => x.http === 200 && x.usage).length);
  } finally {
    source.closeAllConnections();
    source.close();
    await pool.end();
  }
});
