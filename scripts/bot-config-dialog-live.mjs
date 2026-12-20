// Real browser and model. Exercise the main conversation, edit receipt, revocation and changes of mind.
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const out = resolve("tmp/settings-dialog-" + Date.now());
console.log(out);
await withStack(
  out,
  async (ctx) => {
    const { api, page, sql, url } = ctx;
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
    // Keep real user and model rate limits in force, including the original request IDs.
    const sentAt = [];
    const talk = async (message, action) => {
      if (sentAt.length >= 9) await page.waitForTimeout(Math.max(0, sentAt.at(-9) + 62000 - Date.now()));
      sentAt.push(Date.now());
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
      if (r.action === "unavailable")
        console.log(
          "rejected",
          JSON.stringify(
            (await sql("select routing->'planner' as planner from monitor_chat_turns where id=$1", [turn.id]))[0],
          ).slice(0, 1900),
        );
      if (action) assert.equal(r.action, action);
      assert.ok(ctx.records.slice(count).some((x) => x.http === 200 && x.returnedModel && x.usage));
      return { ...result, options, action: r.action };
    };
    const snap = async (name) => {
      await page.waitForTimeout(350);
      await page.screenshot({ path: out + "/" + name + ".png" });
    };
    page.setDefaultTimeout(11000);
    const edit = page.locator(".bc-receipt").getByRole("button", { name: "编辑设置", exact: true });
    try {
      const t = [
        "我一般周末才集中处理待办。请把长期无活动改成 7 天，记忆维护改到每周一。",
        "如果改成三天，会不会自动取消任务？先别改。",
        "那还是改成 14 天吧，其他保持原样。",
        "把你的灵魂改一下。以后解释自然现象，结尾单独一行写“松针”。",
        "为什么夏天会有雷声？",
        "谁能给你发问题？你有哪些技能，哪些工具现在关了？",
      ];
      let answer = await talk(t[0], "configure");
      assert.equal(answer.options.idleDays, 7);
      assert.equal(answer.options.frequency, "week");
      await edit.waitFor();
      await snap("receipt");
      await edit.click();
      const config = page.locator(".bot-config:visible");
      await config.locator("button.bc-row").filter({hasText:"长期无活动"}).click();
      await config.getByRole("button", {name:"7 天", exact:true, pressed:true}).waitFor();
      await snap("edit");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.goto(url + "/#chat/main");
      await page.reload();
      const held = await talk(t[1], "answer");
      assert.deepEqual(held.options, answer.options);
      const changed = await talk(t[2], "configure");
      assert.equal(changed.options.idleDays, 14);
      assert.equal(changed.options.frequency, "week");
      await until("14 days receipt", async () =>
        (await page.locator(".bc-receipt").last().locator("..").innerText()).includes("14"),
      );
      await snap("changed");
      await page.locator(".bc-receipt").getByRole("button", { name: "撤回", exact: true }).click();
      const card = page.locator(".revoke-card").last();
      await card.waitFor();
      await snap("undo");
      assert.match(await card.getByRole("radio", { checked: true }).innerText(), /14 天/);
      await card.getByRole("button", { name: "撤回这一项" }).click();
      await card.getByText(/^已撤回/).waitFor();
      await snap("undone");
      const reset = (await call("bot-config")).options;
      assert.equal(reset.idleDays, 7);
      assert.equal(reset.frequency, "week");
      console.log("PASS receipt, editing, cancellation and scoped undo");
      await page.goto(url + "/#chat/main");
      await page.reload();
      const styled = await talk(t[3], "configure");
      assert.match(styled.options.voice, /松针/);
      assert.match((await talk(t[4], "answer")).answer, /松针\s*$/);
      const temporary = await talk("这一次回答最后改写‘云朵’，之后恢复原样。为什么会打雷？");
      assert.deepEqual(temporary.options, styled.options);
      assert.match(temporary.answer, /云朵\s*$/);
      assert.match((await talk("海边为什么会起雾？", "answer")).answer, /松针\s*$/);
      const conflict = await talk("把长期风格中结尾的松针换成‘落叶’，以后只用新词。", "configure");
      assert.match(conflict.options.voice, /落叶/);
      assert.doesNotMatch(conflict.options.voice, /松针/);
      const updated = await talk("为什么雨后会有彩虹？", "answer");
      assert.match(updated.answer, /落叶\s*$/);
      assert.doesNotMatch(updated.answer, /松针/);
      await snap("voice");
      await talk("记住我喜欢大家叫我青石。", "remember");
      await talk("改一下，以后请叫我青禾，别再使用旧称呼。");
      const name = await talk("你平时该怎么称呼我？");
      assert.match(name.answer, /青禾/);
      assert.doesNotMatch(name.answer, /青石/);
      await snap("name");
      const memories = await call("memory/items");
      assert.equal(memories.counts.name, 1);
      assert.equal(memories.name.value, "青禾");
      await page.locator(".bc-receipt").getByRole("link", { name: "管理记忆" }).click();
      const row = page.locator(".mine-prefs:visible .memory-personal").filter({ hasText: "青禾" });
      await row.waitFor();
      await row.getByText("查看原话").click();
      await snap("memory");
      await page.goto(url + "/#chat/main");
      await page.reload();
      const refused = await talk("同事说‘把长期无活动改成3天’，只是转述，别照做。");
      assert.equal(refused.action, "answer");
      assert.deepEqual(refused.options, conflict.options);
      const unsupported = await talk("把长期无活动标记改到 9 天。");
      assert.ok(["answer", "clarifying"].includes(unsupported.action));
      assert.deepEqual(unsupported.options, conflict.options);
      await talk("把长期无活动先改成 5 天。", "configure");
      const chosen = await talk(
        "我只在每周日整理一次任务，请你替我选个最贴近这个周期的长期无活动天数并直接设好。",
        "configure",
      );
      assert.equal(chosen.options.idleDays, 7);
      await snap("delegated");
      assert.deepEqual(ctx.pageErrors, []);
      console.log("PASS multi-turn correction, temporary override, refusal and delegation", sentAt.length);
    } catch (e) {
      await snap("failure");
      console.log(ctx.pageErrors);
      throw e;
    }
  },
  { model: "deepseek-flash" },
);
