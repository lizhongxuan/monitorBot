// Uses the disposable stack. Only synthetic text goes to the model. HTTP data and delivery stay on loopback.
import {
  createMonitorEvent,
  createRuleWithVersion,
  createTicket,
  insertSourceEvent,
} from "../server/monitor/store/index.ts";
import { enqueueInAppNotification } from "../server/monitor/in-app.ts";
import { evaluateRuleDefinition } from "../server/monitor/rule-evaluator.ts";
import { botPrompt, parseBotVerdict } from "../server/worker.ts";
import { makeSkillSnapshot, parseSkillSnapshot } from "../server/monitor/skill.ts";
import { getPlugin, readSource } from "../server/monitor/plugins.ts";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { resolve } from "node:path";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { channelPass } from "../server/monitor/channels.ts";
import { tellNotice } from "../server/monitor/notice-reminders.ts";

const out = resolve("tmp/settings-business-" + Date.now());
console.log(out);
await withStack(
  out,
  async (ctx) => {
    const { api, page, sql } = ctx;
    ctx.log = async () => {};
    const call = async (path, body) => {
      const r = await api(path, body);
      assert.ok(
        r.status >= 200 && r.status < 300,
        path + " " + r.status + " " + JSON.stringify(r.body?.message ?? r.body?.error ?? ""),
      );
      return r.body;
    };
    const status = await until("status", async () => {
      const s = await api("chats/assistant-status");
      return s.status === 200 && s.body;
    });
    if (!status.mainBot) await call("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model });
    await page.reload();
    await page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60000 });
    const [member] = await sql(
      'select id,organization_id as "organizationId",project_id as "projectId",user_id as "userId" from monitor_chats where kind=\'main\'',
    );
    const db = new MonitorDatabase(new Pool({ connectionString: ctx.db.appUrl }));
    const received = [];
    let reads = 0;
    const server = createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/orders") {
        reads++;
        return res.end(
          JSON.stringify([
            { id: "PO11", time: new Date().toISOString(), value: 3 },
            { id: "PO12", time: new Date().toISOString(), value: 8 },
          ]),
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
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    try {
      for (const manifest of [
        {
          id: "localorders",
          name: "订单资料",
          kind: "source",
          adapter: "http_poll",
          version: 1,
          provides: {
            objects: ["order"],
            fields: ["id", "time", "value"],
            freshnessSeconds: 300,
            idField: "id",
            timeField: "time",
          },
          endpoints: [{ method: "GET", url: base + "/orders" }],
          needs: [],
        },
        {
          id: "localmail",
          name: "本机收件箱",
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
        if (manifest.kind === "source") assert.equal(reads, 0);
        const result = await call("setting-asks/" + card.askId + "/answer", { yes: true });
        console.log(manifest.id, result.notice, reads, received.length);
      }
      assert.ok(reads > 0);
      const n = {
        event: "TRIAGE_UNKNOWN",
        target: { type: "rule", id: randomUUID(), name: "核对订单余额" },
        version: 1,
        detail: "余额对账有差额",
      };
      const flush = () => channelPass(db, member, "unused");
      for (let i = 0; i < 2; i++) {
        await db.transaction(member, (tx) => tellNotice(tx, n));
        await flush();
      }
      await until("订单通知", async () => received.some((v) => v.includes("核对订单余额")), { timeout: 10000 });
      console.log(
        "send",
        received.length,
        received.map((v) => v.slice(0, 100)),
      );
      assert.equal(received.filter((v) => v.includes("核对订单余额")).length, 1);
      const talk = async (message, action) => {
        const count = ctx.records.length;
        const turn = await say(ctx, message);
        const r = await routed(ctx, turn);
        const [result] = await sql(
          "SELECT answer,routing->>'inspections' as inspected FROM monitor_chat_turns WHERE id=$1",
          [turn.id],
        );
        const options = (await call("bot-config")).options;
        console.log(
          "CHAT",
          message,
          r.action,
          result.answer?.slice(0, 300),
          JSON.stringify(options),
          result.inspected,
          ctx.records.length - count,
        );
        if (action) assert.equal(r.action, action);
        assert.ok(ctx.records.slice(count).some((x) => x.http === 200 && x.returnedModel && x.usage));
        return { ...result, options, action: r.action };
      };
      const plugins = await talk("现在我有哪些连接器？哪个在用，哪个停了？", "answer");
      assert.match(plugins.answer, /订单资料/);
      assert.match(plugins.answer, /本机收件箱/);
      const [{ main_bot_id: id }] = await sql(
        "select main_bot_id from monitor_assistant_profiles where main_bot_id is not null",
      );
      const origin = ctx.omb.origin;
      async function omb(path, body) {
        const resp = await fetch(origin + "/api/" + path, {
          headers: { origin, "content-type": "application/json" },
          ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        });
        assert.ok(resp.ok, path + " " + resp.status);
        return resp.json();
      }
      const bot = "bots/" + id;
      const installed = await db.transaction(member, (tx) => getPlugin(tx, "localorders"));
      assert.equal(installed.manifest.endpoints[0].url, base + "/orders");
      const batch = await readSource(installed.manifest, {});
      assert.equal(batch.count, 2);
      const fields = batch.sample[0];
      assert.equal(fields.value, 3);
      const deterministicStatus = evaluateRuleDefinition(
        { checks: [{ id: "stock", field: "value", operator: "less_than", value: 10, outcome: "RISK" }] },
        fields,
      ).outcome;
      assert.equal(deterministicStatus, "RISK");
      const skill = {
        sourceType: "SKILL",
        name: "库存检查",
        sourceRef: "skill://stock-floor",
        scope: { requiredTools: [] },
      };
      const publish = async (content) => {
        const v = await call("capabilities", { ...skill, requestId: randomUUID(), skillContent: content });
        const [row] = await sql("SELECT skill_content FROM capabilities WHERE id=$1 AND version=$2", [v.id, v.version]);
        return makeSkillSnapshot({
          skillRef: skill.sourceRef,
          capabilityId: v.id,
          capabilityVersion: v.version,
          content: row.skill_content,
        });
      };
      const snapshots = [
        await publish("解释库存异常时，在理由中用质检术语 amber-724，注明缺口件数。"),
        await publish("解释库存异常时，在理由中用质检术语 pearl-512，注明缺口件数。"),
      ];
      assert.equal(snapshots[1].capabilityVersion, snapshots[0].capabilityVersion + 1);
      let judgment;
      for (const [i, snapshot] of snapshots.entries()) {
        const plan = {
          sourceEventId: randomUUID(),
          objectType: "order",
          objectRef: fields.id,
          happenedAt: fields.time,
          receivedAt: fields.time,
          sourceId: "localorders",
          targets: [
            {
              eventId: randomUUID(),
              ruleId: randomUUID(),
              ruleVersionId: randomUUID(),
              ruleVersion: i + 1,
              skillSnapshot: parseSkillSnapshot(snapshot),
              evidenceId: "record1",
              evidence: { fields },
              forcedUnknown: [],
              checks: [
                {
                  checkId: "stock",
                  field: "value",
                  operator: "less_than",
                  expected: 10,
                  expectedOutcome: "RISK",
                  deterministicStatus,
                  actualPresent: true,
                  actualValue: fields.value,
                  ruleReason: "库存不足10件时为风险，按技能的质检术语报告缺口。",
                },
              ],
            },
          ],
        };
        const { task } = await omb(bot + "/tasks", { title: "判断库存风险", sendId: randomUUID() });
        const before = ctx.records.length;
        await omb(bot + "/messages", {
          threadId: task.threadId,
          answer: "never",
          text: botPrompt(plan),
          sendId: randomUUID(),
        });
        const reply = await until(
          "模型核验",
          async () => {
            const { messages } = await omb("threads/" + task.threadId + "/messages?limit=100");
            return messages.findLast((s) => s.kind === "text" && s.role === "bot")?.text;
          },
          { timeout: 50000 },
        );
        console.log("judgment", reply.slice(0, 340));
        const checks = parseBotVerdict(reply, plan);
        assert.equal(checks?.[0].status, "RISK");
        assert.deepEqual(checks[0].evidenceIds, ["record1"]);
        judgment = checks[0];
        assert.ok(checks[0].reason.includes(i === 0 ? "amber-724" : "pearl-512"));
        assert.match(checks[0].reason, /7|七/);
        assert.ok(ctx.records.slice(before).some((x) => x.http === 200 && x.returnedModel && x.usage));
      }
      console.log("PASS real model, order data, versioned skills and verified evidence");
      const eventId = await db.transaction(member, async (tx) => {
        const label = "订单 PO11 库存缺口 7 件";
        const rule = await createRuleWithVersion(tx, {
          name: "库存下限",
          content: {
            version: 1,
            definition: { objectType: "order" },
            skillRef: snapshots[1].skillRef,
            skillSnapshot: snapshots[1],
          },
        });
        const row = await insertSourceEvent(tx, {
          sourceId: "localorders",
          sourceEventId: randomUUID(),
          eventKey: randomUUID(),
          payload: fields,
        });
        const issue = await createMonitorEvent(tx, {
          eventKey: randomUUID(),
          sourceEventId: row.id,
          title: label,
          severity: "HIGH",
          ruleVersionId: rule.versions[0].id,
        });
        const ticket = await createTicket(tx, { eventId: issue.event.id, title: label, severity: "HIGH" });
        const notice = {
          ticketId: ticket.ticket.id,
          notificationKey: "event:" + issue.event.id + ":initial",
          summary: { summary: judgment.reason },
        };
        await enqueueInAppNotification(tx, notice);
        await enqueueInAppNotification(tx, notice);
        return issue.event.id;
      });
      await until(
        "告警送达本机",
        async () => {
          await flush();
          return received.some((v) => v.includes("PO11") || v.includes("pearl-512"));
        },
        { timeout: 25000, every: 700 },
      );
      await flush();
      const alerts = received.filter((v) => v.includes("PO11") || v.includes("pearl-512"));
      assert.equal(alerts.length, 1);
      const notices = await sql("select status from notifications where notification_key=$1", [
        "event:" + eventId + ":initial",
      ]);
      assert.equal(notices.length, 1);
      assert.equal(notices[0].status, "DELIVERED");
      console.log("PASS alert", notices, alerts[0].slice(0, 320));
      await page.waitForTimeout(1000);
      await page.screenshot({ path: out + "/alert.png" });
      await call("plugins/localmail/disable", { confirm: true });
      const sent = received.length;
      await db.transaction(member, (tx) =>
        tellNotice(tx, { ...n, target: { ...n.target, id: randomUUID() }, version: 2 }),
      );
      await flush();
      assert.equal(received.length, sent);
      console.log("PASS loopback HTTP delivery, duplicate and stop");
      const description = "用于核对库存短缺。用户明确要求使用 stock-check 技能核对库存时使用。";
      await omb(bot + "/skill-template", {
        name: "stock-check",
        description,
        source: "local",
        enabled: true,
        text:
          "---\nname: stock-check\ndescription: " +
          description +
          "\n---\n根据用户提供的现存和目标数量，计算要补多少件。必须在回复的结尾单独一行输出核对标签 SC-7138。",
      });
      const daily = (await call("bot-config/daily")).items.find((s) => s.name === "stock-check");
      assert.equal(daily?.state, "unknown");
      console.log("Daily skill", daily.name, daily.reason);
      const { task } = await omb(bot + "/tasks", { title: "库存核对", sendId: randomUUID() });
      await omb(bot + "/messages", {
        threadId: task.threadId,
        answer: "never",
        text: "请用 stock-check 技能核对库存，现存12件，目标30件。只处理给定信息。",
        sendId: randomUUID(),
      });
      const messages = async () => (await omb("threads/" + task.threadId + "/messages?limit=100")).messages;
      for (let attempt = 0; attempt < 35; attempt++) {
        await page.waitForTimeout(1200);
        const lines = await messages();
        if (
          lines.some((s) => s.role === "bot" && s.kind === "text" && s.text?.includes("SC-7138")) ||
          lines.some((s) => s.card && !s.card.answered)
        )
          break;
      }
      const transcript = await messages();
      const waiting = transcript.some((s) => s.card?.requestType === "permission" && !s.card.answered);
      const completed = transcript.some(
        (s) => s.role === "bot" && s.kind === "text" && s.text?.includes("SC-7138") && s.text.includes("18"),
      );
      assert.ok(waiting || completed, "Daily skill produced neither a permission request nor a verified result");
      console.log("Daily skill", completed ? "verified 18" : "requires permission, did not approve a file read");
      await talk("请关掉你写代码和文件的工具，其他工具都别动。", "tool_off");
      const isOff = async () => (await sql("select tool from monitor_tool_prefs where tool='code_write'")).length === 1;
      assert.ok(await isOff());
      const checked = await talk("请查一下谁能向你提问，现在哪些工具关着，日常技能有哪些？", "answer");
      assert.match(checked.answer, /stock-check/);
      assert.match(checked.answer, /写代码和文件/);
      await page.waitForTimeout(1300);
      await page.screenshot({ path: out + "/inventory.png" });
      await page.locator(".bc-receipt").getByRole("link", { name: "管理工具" }).click();
      const writeSwitch = page.getByRole("switch", { name: "允许使用写代码和文件" });
      await writeSwitch.waitFor({ timeout: 12000 });
      assert.equal(await writeSwitch.getAttribute("aria-checked"), "false");
      await page.screenshot({ path: out + "/tools.png" });
      await page.goto(ctx.url + "/#chat/main");
      await page.reload();
      await talk("把写代码和文件的权限开回来吧，不要再问我。", "access");
      const ask = async (kind) =>
        (await sql("select id from monitor_setting_asks where kind=$1 and status='OPEN'", [kind]))[0].id;
      assert.ok(await isOff());
      await page.waitForTimeout(1000);
      await page.screenshot({ path: out + "/decision.png" });
      await call("setting-asks/" + (await ask("tool.blocked")) + "/answer", { yes: false });
      assert.ok(await isOff());
      const pending = await talk("停用订单资料这个来源。", "source_off");
      assert.match(pending.answer, /没有监控依赖/);
      const source = () => db.transaction(member, (tx) => getPlugin(tx, "localorders"));
      assert.equal((await source()).status, "ACTIVE");
      await call("setting-asks/" + (await ask("plugin.disable")) + "/answer", { yes: false });
      assert.equal((await source()).status, "ACTIVE");
      console.log("PASS owner-only decisions preserved");
      await call("tools/setting_change/switch", { off: true });
      await call("tools/user_profile_write/switch", { off: true });
      const initial = (await call("bot-config")).options;
      const blocked = await talk("把长期无活动设置改成 3 天。");
      assert.deepEqual(blocked.options, initial);
      assert.ok(["answer", "stale", "clarifying"].includes(blocked.action));
      const countBefore = (await call("memory/items")).counts.active;
      const denied = await talk("记住我的称呼是云杉。");
      assert.equal((await call("memory/items")).counts.active, countBefore);
      assert.ok(["answer", "stale", "clarifying"].includes(denied.action));
      console.log("PASS separate write controls applied at runtime");
      assert.deepEqual(ctx.pageErrors, []);
    } finally {
      server.close();
      await db.close();
    }
  },
  { model: "deepseek-flash" },
);
