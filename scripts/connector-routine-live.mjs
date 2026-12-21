// Isolated owner, executor and database. The only model input is a synthetic arithmetic exercise.
// OMB_SOURCE=/path/to/OpenMausBot node --env-file=.env scripts/connector-routine-live.mjs
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
const out = resolve("tmp/focus/verify-" + Date.now());
console.log(out);
await withStack(
  out,
  async ({ api, omb, page, url, records }) => {
    const status = await until("main bot", async () => {
      const r = await api("chats/assistant-status");
      return r.status === 200 && r.body;
    });
    if (!status.mainBot)
      assert.ok((await api("chats/bots/main", { instanceId: "openaiCompat", model: omb.model })).status < 300);
    const btn = (name) => page.getByRole("button", { name, exact: typeof name === "string" });
    const tab = (name) => page.getByRole("tab", { name, exact: true }).click();
    const shot = (name) => page.screenshot({ path: resolve(out, name + ".png") });
    page.setDefaultTimeout(12000);
    await page.setViewportSize({ width: 814, height: 758 });
    await page.goto(url + "/#settings/mine/bot");
    await btn(/^人设 /).waitFor();
    await shot("bot");
    if (!process.env.ONLY_CONNECTORS) {
      await tab("定时任务");
      await btn("新建任务").click();
      await btn("仅一次").click();
      const t = new Date(Date.now() + 90000);
      const date = new Date(t.getTime() - t.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      await page.getByLabel("执行日期和时间").fill(date);
      await page.getByLabel("要做什么").fill("请计算 729 加 594，只返回算式和结果，不调用任何工具。");
      await page.getByLabel("任务名称", { exact: false }).fill("加法练习");
      await btn("创建定时任务").click();
      await btn(/^加法练习/).click();
      await page.getByText("暂无运行记录。").waitFor();
      const list = async () => (await api("bot-config/routines")).body.items;
      assert.equal((await list()).length, 1);
      assert.ok((await list())[0].limited);
      console.log("Created real timed task via UI, due in seconds", Math.round((Date.parse(date) - Date.now()) / 1000));
      await btn("编辑任务").focus();
      await page.locator(".bh-run").filter({ hasText: "1323" }).waitFor({ timeout: 180000 });
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), "编辑任务");
      const run = (await list())[0].runs[0];
      assert.equal(run.state, "已完成");
      assert.ok(run.time >= Date.parse(date));
      assert.match(run.result, /1323/);
      const receipt = records.find(
        (r) => r.http === 200 && r.completionId && r.usage && new Date(r.at).getTime() >= Date.parse(date),
      );
      assert.ok(receipt);
      console.log("PASS real model", receipt.returnedModel, receipt.finish, run.result, receipt.usage);
      await shot("result");
      await btn("刷新").click();
      await btn("‹ 全部定时任务").click();
      await btn(/加法练习.*已完成/).click();
      await btn("删除任务").click();
      await btn("取消").click();
      await btn("删除任务").click();
      await btn("确认删除").click();
      await page.getByText("已删除定时任务。").waitFor();
    }
    if (process.env.ONLY_ROUTINE) return;
    await tab("工具");
    await btn(/^连接器/).click();
    await btn(/^连接 Notion$/).waitFor();
    await shot("apps");
    for (const [name, origin] of [
      ["Linear", "https://mcp.linear.app"],
      ["Notion", "https://mcp.notion.com"],
      ["Sentry", "https://mcp.sentry.dev"],
      ["Atlassian", "https://auth.atlassian.com"],
    ]) {
      const app = btn(new RegExp("^连接 " + name + "$"));
      // Let the real executor start OAuth, stop at the provider boundary. Never log an authorization URL.
      const popupPromise = page.waitForEvent("popup");
      const response = page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().endsWith("bot-config/connectors"),
        { timeout: 40000 },
      );
      await app.click();
      const popup = await popupPromise;
      const r = await response;
      const body = await r.json();
      if (!r.ok()) console.error(name, r.status(), body.error?.message);
      assert.equal(r.status(), 200);
      assert.equal(new URL(body.url).origin, origin);
      await page.getByRole("link", { name: /继续授权/ }).waitFor();
      await popup.close();
      await btn("取消授权").click();
      await btn("保留").click();
      await btn("取消授权").click();
      await btn("确认取消授权").click();
      await page.getByText("已取消授权。").waitFor();
      const state = (await api("bot-config/connectors")).body.apps.find((a) => a.label === name);
      assert.equal(state.status, "available");
      console.log("PASS", name, "real OAuth initiated, pending, cancel, no account granted");
    }
  },
  { model: "deepseek-flash" },
);
