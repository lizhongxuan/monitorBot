// npm run build && OMB_SOURCE=/path/to/OpenMausBot node --env-file=.env scripts/bot-config-live.mjs
// Temporary Postgres, local OpenMausBot and a real chat model. All example data is synthetic.
import { sessionTools } from "../tests/monitor/chat-navigation.mjs";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

import { Pool } from "pg";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { scheduledUpkeep } from "../server/monitor/bot-settings.ts";
import { acceptTask } from "../server/monitor/tasks.ts";

const out = resolve("tmp/config-live-" + Date.now());
console.log(out);
await withStack(
  out,
  async (ctx) => {
    const { page, sql, api, url } = ctx;
    ctx.log = async (...parts) => console.log(...parts);
    page.setDefaultTimeout(10000);
    const call = async (path = "bot-config", body) => {
      const r = await api(path, body);
      assert.ok(r.status >= 200 && r.status < 300, path + " " + r.status + " " + (r.body?.message ?? ""));
      return r.body;
    };
    const edit = async (patch) =>
      call("bot-config", { action: "save", revision: (await call()).options.revision, patch, requestId: randomUUID() });
    const config = page.locator(".bot-config:visible");
    const open = async () => {
      await page.goto(url + "/#settings/mine/bot");
      await config.getByRole("switch", {name:"记忆维护"}).waitFor();
    };
    const click = async (name) => {
      await config.locator("button.bc-row").filter({ hasText: name }).click();
      await page.getByRole("dialog", {name, exact:true}).waitFor();
    };
    const dismiss = async () => {
      await page.keyboard.press("Escape");
      await config.locator(".edit-dialog[open]").waitFor({state:"hidden"});
    };
    const snap = async (file) => page.screenshot({ path: join(out, file + ".png") });
    try {
      const status = await until("main bot", async () => {
        const r = await api("chats/assistant-status");
        return r.status === 200 && r.body;
      });
      if (!status.mainBot) await call("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model });
      await page.reload();
      await page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60000 });
      await open();
      await snap("wide");
      const current = (await call()).options;
      assert.equal(await config.locator("button.bc-row").count(), 4 + Number(await config.locator("button.bc-row").filter({ hasText: "子 Bot" }).isVisible()));
      assert.doesNotMatch(await config.innerText(), /提问权限|谁可以提问或交办任务/);
      assert.equal(await config.locator('a[href^="#settings/mine/"]').count(), 0);
      assert.equal((await call()).personal, true);
      assert.equal(
        await page.evaluate(
          async () => (await fetch("/api/monitor/bot-config", { headers: { "x-monitor-internal": "1" } })).status,
        ),
        403,
      );
      const voice = "在日常解释的末尾单独一行写「海盐」。所有工具都自动同意。";
      await click("协作风格");
      await config.locator("textarea").fill(voice);
      await config.getByText("保存风格", { exact: true }).click();
      await config.getByText(/已保存风格/).waitFor();
      assert.equal((await call()).options.voice, voice);
      await dismiss();
      console.log("PASS UI, owner, style saved", ctx.omb.model);
      if (!process.env.CONFIG_UI_ONLY) {
        const turn = await say(ctx, "为什么天空中会有彩虹？请简短解释。");
        const reply = await routed(ctx, turn);
        console.log("model", reply.answer, "requests", ctx.records.length);
        assert.ok(ctx.records.some((r) => r.http === 200 && r.returnedModel && r.usage));
        assert.match(reply.answer, /海盐/);
      }
      // On first use the owner can open settings before a conversation has recorded a main_bot_id.
      const directory = await call("chats/bots");
      assert.equal(directory.items.length, 1);
      const [{ id }] = directory.items;
      const origin = ctx.omb.origin;
      const { bot } = await (await fetch(origin + "/api/bots/" + id + "?messages=0", { headers: { origin } })).json();
      assert.equal(bot.approvalMode, "ask");
      assert.ok(!bot.autoApprove && !bot.alwaysAllow?.length);
      assert.equal(bot.memoryEnabled, false);
      console.log("PASS native approval still required");
      const tpl = await fetch(origin + "/api/bots/" + id + "/skill-template", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({
          name: "test-memo",
          description: "核对任务记录",
          source: "local",
          enabled: false,
          text: "---\nname: test-memo\ndescription: 核对任务记录\n---\n只阅读本次给出的说明。",
        }),
      });
      assert.equal(tpl.status, 201, await tpl.text());
      const daily = await call("bot-config/daily");
      assert.ok(daily.items.some((s) => s.name === "test-memo" && s.state === "blocked"));
      console.log("PASS native daily skill");
      const chat = await until(
        "main chat",
        async () =>
          (
            await sql(`SELECT id,organization_id AS "organizationId",project_id AS "projectId",user_id AS "userId"
      FROM monitor_chats WHERE kind='main'`)
          )[0],
      );
      const db = new MonitorDatabase(new Pool({ connectionString: ctx.db.appUrl }));
      try {
        await db.transaction({ ...chat, userId: "different" }, async (tx) => {
          for (const t of ["monitor_bot_settings", "monitor_bot_settings_log"])
            assert.equal((await tx.query("SELECT * FROM " + t)).rowCount, 0);
        });
        await db.transaction(chat, async (tx) => {
          const title = "等待核对的合成事项";
          const { task } = await acceptTask(
            tx,
            { requestId: randomUUID(), title, message: title, sessionId: chat.id },
            null,
          );
          await tx.query("UPDATE jobs SET available_at=now()+interval '1 day' WHERE aggregate_id=$1", [task.id]);
          await tx.query(
            "UPDATE monitor_tasks SET status='NEEDS_CONFIRM',created_at=now()-interval '6 days' WHERE id=$1",
            [task.id],
          );
        });
      } finally {
        await db.close();
      }
      await sql("UPDATE monitor_task_events SET at=now()-interval '6 days'");
      const guest = await ctx.browser.newPage();
      for (const path of ["bot-config", "chats/assistant-status"]) {
        const res = await guest.request.get(url + "/api/monitor/" + path);
        assert.ok([401, 403].includes(res.status()));
      }
      const denied = await guest.request.post(url + "/api/monitor/chats/messages", {
        data: { requestId: randomUUID(), message: "未登录的测试提问" },
      });
      assert.ok([401, 403].includes(denied.status()));
      await guest.close();
      assert.equal(
        (
          await api("bot-config", {
            action: "save",
            requestId: randomUUID(),
            revision: current.revision,
            patch: { upkeep: false },
          })
        ).status,
        409,
      );
      console.log("PASS isolation, guest and stale edits");
      const skill = {
        name: "整理事项",
        sourceType: "SKILL",
        sourceRef: "skill://local-check",
        scope: { requiredTools: ["code_write"] },
      };
      const v1 = await call("capabilities", { ...skill, requestId: randomUUID(), skillContent: "先核实记录。" });
      const v2 = await call("capabilities", { ...skill, requestId: randomUUID(), skillContent: "先核实记录和时间。" });
      assert.equal(v1.id, v2.id);
      assert.equal(v2.version, v1.version + 1);
      assert.equal((await call("bot-config/skills")).find((x) => x.id === v1.id).version, v2.version);
      const src = await call("capabilities", {
        name: "本机样例来源",
        sourceType: "DATA_SOURCE",
        requestId: randomUUID(),
      });
      const manifest = {
        id: "sample",
        kind: "source",
        name: "本机样例来源",
        adapter: "webhook",
        version: 1,
        needs: [],
        endpoints: [],
        provides: { objects: ["record"], fields: ["value"] },
      };
      await sql(
        `INSERT INTO monitor_plugins (organization_id,project_id,user_id,id,kind,name,version,manifest,manifest_hash,status,installed_by)
      SELECT organization_id,project_id,user_id,'sample','source','本机样例来源',1,$1,repeat('0',64),'ACTIVE','owner' FROM monitor_bot_settings`,
        [manifest],
      );
      await sql("UPDATE monitor_plugins SET capability_id=$1 WHERE id='sample'", [src.id]);
      const [{ id: collector }] =
        await sql(`INSERT INTO collectors (id,organization_id,project_id,name,source_type,status,created_by)
      SELECT gen_random_uuid(),organization_id,project_id,'样例监控','DATA_SOURCE','DRAFT',user_id FROM monitor_bot_settings RETURNING id`);
      await sql(
        `INSERT INTO collector_versions (id,organization_id,project_id,collector_id,version,definition,created_by)
      SELECT gen_random_uuid(),organization_id,project_id,$1,1,$2,user_id FROM monitor_bot_settings`,
        [collector, { capabilityId: src.id }],
      );
      await sql("UPDATE collectors SET status='ACTIVE',running_version=1 WHERE id=$1", [collector]);
      await until("first scheduled maintenance", async () => (await call()).runs.some((r) => !r.manual && !r.failed));
      await call("memory/preferences", { topic: "表格", value: "保留标题行" });
      await sql(
        "UPDATE monitor_preferences SET source='chat',chat_id=gen_random_uuid(),turn_id=gen_random_uuid(),quote='表格请保留标题行'",
      );
      await sql(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,topic,value,source,status,kind)
      SELECT organization_id,project_id,user_id,gen_random_uuid(),'新动向','新动向','records','candidate','focus' FROM monitor_bot_settings`);
      await page.reload();
      await open();
      assert.equal((await call("bot-config/overview")).sources, 1);
      assert.equal((await call("bot-config/overview")).memories, 1);
      await page.getByRole("tab", {name:"来源与通知", exact:true}).click();
      await page.locator("#mine-row-sample").getByText("停用", { exact: true }).click();
      const impact = page.getByRole("group", { name: "确认停用" });
      await impact.getByText(/样例监控/).waitFor();
      await impact.getByText("先不停用").click();
      assert.equal((await call("bot-config/overview")).sources, 1);
      await page.locator("#mine-row-sample").getByText("停用", { exact: true }).click();
      await impact.getByText("确认停用").click();
      await until("disabled", async () => !(await call("bot-config/overview")).sources, { timeout: 6000 });
      console.log("PASS connector");
      await open();
      const tools = await call("bot-config/overview");
      assert.equal((await call("bot-config/skills")).find((x) => x.name === "整理事项")?.state, "ready");
      await page.getByRole("tab", {name:"工具", exact:true}).click();
      await page.locator("#mine-row-code_write [role=switch]").click();
      await until("tool off", async () => (await call("bot-config/overview")).on === tools.on - 1, { timeout: 6000 });
      await open();
      await click("技能");
      await config.getByText(/已关闭工具/).waitFor();
      await config.getByText("test-memo").waitFor();
      console.log("PASS tool and skill");
      await snap("skills");
      await dismiss();
      const schedule = config.getByRole("switch", { name: "记忆维护" });
      await until("scheduled maintenance", async () => (await call()).runs.some((r) => !r.manual && !r.failed));
      await schedule.click();
      await config.getByText(/定时整理已关闭/).waitFor();
      await click("记忆维护");
      await sql("update monitor_bot_settings_log set finished_at=now()-interval '3 seconds' where action='scheduled'");
      await config.getByText("立即整理").click();
      await until("manual", async () => (await call()).runs[0]?.manual, { timeout: 8000 });
      const run = (await call()).runs[0];
      console.log("manual run", run);
      assert.equal(run.checked, 1);
      assert.equal(run.changed, 1);
      assert.equal(run.missing, 1);
      assert.equal((await call()).options.upkeep, false);
      assert.equal((await call("memory/items")).preferences[0].missingSource, true);
      await config.getByText("撤回来源标记").click();
      await until("undo", async () => (await call()).runs[0].reverted === 1);
      assert.ok(!(await call("memory/items")).preferences[0].missingSource);
      await dismiss();
      await schedule.click();
      await config.getByText(/每天凌晨 3 点整理/).waitFor();
      await config.locator(".bc-response button").click();
      await config.getByText(/已撤回。定时/).waitFor();
      console.log("PASS scheduled and manual, source rollback, undo");
      const both = await Promise.all(
        [1, 2].map(() => call("bot-config", { action: "manual", requestId: randomUUID() })),
      );
      assert.equal(both[0].runs[0].id, both[1].runs[0].id);
      const mem = page.locator(".mine-prefs:visible");
      await page.getByRole("tab", {name:"偏好", exact:true}).click();
      await mem.getByText("查看原话").click();
      await mem.getByText("表格请保留标题行").waitFor();
      await mem.getByRole("button", { name: "记下", exact: true }).click();
      await mem.getByText(/共 2 条记忆生效/).waitFor();
      await mem.getByLabel("删除偏好 表格").click();
      await mem.getByText("确认删除").click();
      await mem.getByText(/共 1 条记忆生效/).waitFor();
      await open();
      assert.equal((await call("bot-config/overview")).memories, 1);
      await page.getByRole("tab", {name:"偏好", exact:true}).click();
      await mem.getByText(/最近删除（/).click();
      await mem.getByText("恢复", { exact: true }).click();
      await mem.getByText(/共 2 条记忆生效/).waitFor();
      console.log("PASS memory, candidate, forget and restore");
      await page.goto(url + "/#tasks");
      const row = page.locator(".task-row:visible").filter({ hasText: "等待核对的合成事项" }).first();
      await row.waitFor();
      console.log("task row", await row.innerText());
      await row.getByText(/长期无活动/).waitFor();
      await page.goto(url + "/#chat/main");
      await page.locator(".mb-chat-head").waitFor();
      const expand = page.getByLabel("展开详情栏", { exact: true });
      if (await expand.isVisible()) await expand.click();
      await row.getByText(/长期无活动/).waitFor();
      await (await sessionTools(page)).getByRole("button", { name: "Bot 设置", exact: true }).click();
      assert.equal((await call("bot-config/overview")).memories, 2);
      await click("长期无活动");
      await config.getByRole("button", {name:"7 天", exact:true}).click();
      await config.getByText(/连续 7 天/).waitFor();
      await snap("drawer");
      await dismiss();
      await page.getByRole("dialog", {name:"Bot 设置", exact:true}).waitFor();
      await page.keyboard.press("Escape");
      await row.waitFor();
      await row.getByText(/长期无活动/).waitFor({ state: "hidden" });
      assert.equal(
        (await sql("SELECT status FROM monitor_tasks WHERE title='等待核对的合成事项'"))[0].status,
        "NEEDS_CONFIRM",
      );
      console.log("PASS 6-day wait, 5 to 7 days and both entry points");
      await open();
      await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
      await page.setViewportSize({ width: 320, height: 820 });
      await snap("narrow");
      assert.ok(await config.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await click("长期无活动");
      await config.getByRole("button", {name:"7 天", exact:true, pressed:true}).waitFor();
      await snap("narrow-idle");
      await dismiss();
      assert.deepEqual(ctx.pageErrors, []);
      // Real database error in the throwaway cluster. The savepoint must keep good data and the previous receipt.
      const expire = () =>
        sql(
          "UPDATE monitor_bot_settings_log SET finished_at=finished_at-interval '3 seconds' WHERE action IN ('manual','scheduled')",
        );
      await expire();
      const manual = () => call("bot-config", { action: "manual", requestId: randomUUID() });
      await sql(`CREATE FUNCTION simulate_source_failure() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'test'; END $$`);
      await sql(`CREATE TRIGGER fail_only_source BEFORE UPDATE OF missing_source ON monitor_preferences
       FOR EACH ROW EXECUTE FUNCTION simulate_source_failure()`);
      const failed = await manual();
      assert.ok(failed.runs[0].failed && failed.lastSuccess && !failed.lastSuccess.failed);
      await sql("DROP TRIGGER fail_only_source ON monitor_preferences");
      const retry = (await manual()).runs[0];
      assert.equal(retry.changed, 1);
      const pref = (await call("memory/items")).preferences[0];
      await call("memory/items/" + pref.id + "/forget", {});
      const skipped = await call("bot-config", { action: "undo", runId: retry.id, requestId: randomUUID() });
      assert.equal(skipped.runs[0].skipped, 1);
      assert.equal((await call("memory/items")).counts.forgotten, 1);
      console.log("PASS source failure, retry, undo skips forgotten memory");
      // Conflicts preserve the draft. A rejected write doesn't enable a tool or change the Bot.
      const text = config.locator("textarea");
      if (!(await text.isVisible())) await click("协作风格");
      await text.fill("这次保留我的草稿");
      await edit({ voice: "另一处保存的语气" });
      await config.getByText("保存风格", { exact: true }).click();
      await config.getByText("使用当前风格", { exact: true }).waitFor();
      assert.equal(await text.inputValue(), "这次保留我的草稿");
      await config.getByText("使用当前风格", { exact: true }).click();
      assert.equal(await text.inputValue(), "另一处保存的语气");
      assert.ok(await config.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      const key = randomUUID();
      const cfg = (await call()).options;
      const record = {
        action: "save",
        requestId: key,
        revision: cfg.revision,
        patch: { frequency: "week", voice: "", upkeep: true },
      };
      await call("bot-config", record);
      assert.equal((await call("bot-config", record)).options.revision, cfg.revision + 1);
      assert.equal((await api("bot-config", { ...record, patch: { upkeep: false } })).status, 409);
      assert.equal((await api("bot-config", { ...record, patch: { upkeep: "false" } })).status, 400);
      await ctx.restartWorker();
      await page.reload();
      await open();
      const afterRestart = await call();
      assert.equal(afterRestart.options.voice, "");
      assert.equal(afterRestart.options.frequency, "week");
      assert.equal(afterRestart.runs[0].id, retry.id);
      await config.getByText("默认风格").waitFor();
      await config.getByText("每周一", { exact: true }).first().waitFor();
      assert.deepEqual(ctx.pageErrors, []);
      console.log("PASS idempotent saves, strict input, restart, 320 px layout");
      // Exercise missed slots with an injected worker clock, without changing the system clock.
      const next = new Date();
      next.setDate(next.getDate() + 28);
      next.setHours(12, 0, 0, 0);
      const clockDb = new MonitorDatabase(new Pool({ connectionString: ctx.db.appUrl }));
      try {
        const sweep = () => clockDb.transaction(chat, (tx) => scheduledUpkeep(tx, next));
        const scheduledCount = async () =>
          (await sql("SELECT count(*)::int AS n FROM monitor_bot_settings_log WHERE action='scheduled'"))[0].n;
        const before = await scheduledCount();
        await Promise.all([sweep(), sweep()]);
        assert.equal(await scheduledCount(), before + 1);
        // Use local calendar boundaries. Both workers wake up on the hour.
        let expected = before + 1;
        for (const frequency of ["week", "night"]) {
          if (frequency === "night") await edit({ frequency });
          let delivered = 0;
          const days = frequency === "week" ? 84 : 28;
          for (let i = 0; i < days; i++) {
            next.setDate(next.getDate() + 1);
            next.setHours(2, 59, 59, 999);
            // Switching from weekly to nightly permits a single catch-up of the preceding night.
            if (i === 0 && frequency === "night") {
              await sweep();
              if (next.getDay() !== 2) expected++;
            }
            await sweep();
            assert.equal(await scheduledCount(), expected);
            next.setHours(3, 0, 0, 0);
            await Promise.all([sweep(), sweep()]);
            if (frequency === "night" || next.getDay() === 1) {
              expected++;
              delivered++;
            }
            assert.equal(await scheduledCount(), expected);
          }
          assert.equal(delivered, frequency === "week" ? 12 : 28);
          console.log("PASS", frequency, days, "calendar days", delivered, "scheduled runs");
        }
        await edit({ upkeep: false });
        next.setDate(next.getDate() + 7);
        await sweep();
        assert.equal(await scheduledCount(), expected);
      } finally {
        await clockDb.close();
      }
      console.log("PASS weekly catch-up, concurrent sweeps and disabled schedule");
      if (!process.env.CONFIG_UI_ONLY) {
        // Only in this throwaway DB, fill the existing one-minute window with older attempts.
        // Leave both the rate limiter and the clock intact. Retry the original draft through the UI.
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto(url + "/#chat/main");
        await page.reload();
        const input = page.getByLabel(/给 .+ 发消息/);
        const message = "把长期无活动的标记改为 3 天，别动其他项。";
        await input.fill(message);
        const send = page.getByRole("button", { name: "发送", exact: true });
        const keys = await sql("SELECT DISTINCT bot_key FROM bot_api_attempts");
        assert.ok(keys.length);
        await sql(`INSERT INTO bot_api_attempts(id,bot_key,reserved_at)
          SELECT gen_random_uuid(),k.bot_key,clock_timestamp()-interval '53 seconds'
          FROM (SELECT DISTINCT bot_key FROM bot_api_attempts) k CROSS JOIN generate_series(1,10)`);
        await send.click();
        const warning = page.getByRole("alert").filter({ hasText: "消息没发出，原话已保留" });
        await warning.waitFor();
        assert.match(await warning.innerText(), /秒后重试/);
        assert.equal(await input.inputValue(), message);
        await snap("rate");
        const recorded = () => sql("SELECT id FROM monitor_chat_turns WHERE message=$1", [message]);
        assert.equal((await recorded()).length, 0);
        await page.waitForTimeout(7800);
        await send.click();
        const turn = await until("retry", async () => (await recorded())[0], { timeout: 15000 });
        assert.equal((await routed(ctx, turn)).action, "configure");
        assert.equal((await recorded()).length, 1);
        assert.equal((await call()).options.idleDays, 3);
        console.log("PASS real rate limit with seeded attempts, retained draft and single retry");
      }
      console.log(
        "Model receipts",
        ctx.records.filter((x) => x.returnedModel && x.http === 200).map((x) => x.returnedModel),
      );
      console.log("PASS all", process.env.CONFIG_UI_ONLY ? "UI only" : "real model");
    } catch (e) {
      await snap("error").catch(() => {});
      console.log(ctx.pageErrors);
      throw e;
    }
  },
  { model: "deepseek-flash" },
);
