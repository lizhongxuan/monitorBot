// §15–16. Disposable PostgreSQL + real local OpenMausBot + DeepSeek. No real files or model-visible rows.
import assert from "node:assert/strict";
import { writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import Papa from "papaparse";
import { withStack, until, sha } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";

const out = resolve("tmp/assistant-demo-" + Date.now());
console.log(out);
const marker = "DEMO_PRIVATE_ROW_";
const headers = ["客户编号", "更新时间", "备注"];
const pair = (n) =>
  [0, 1].map((i) => {
    const name = "本地示例" + n + "_" + (i + 1) + ".csv";
    const data = [
      [n + "01", i ? "11:00" : "10:00", marker + n + i + "X"],
      [n + "02", i ? "09:00" : "", marker + n + i + "Y"],
    ];
    return { name, path: join(out, name), data, bytes: Buffer.from("\uFEFF" + Papa.unparse([headers, ...data])) };
  });
const groups = [1, 2, 3, 4, 5, 6].map(pair);
await withStack(
  out,
  async (ctx) => {
    const { page, api, sql } = ctx;
    ctx.log = async () => {};
    const status = await until("main bot service", async () => {
      const r = await api("chats/assistant-status");
      return r.status === 200 && r.body;
    });
    if (!status.mainBot)
      assert.ok((await api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model })).status < 300);
    for (const f of groups.flat()) await writeFile(f.path, f.bytes, { flag: "wx" });
    let leaked = false;
    ctx.hold = {
      match: (_, text) => {
        if (
          text.includes(marker) ||
          groups.flat().some((f) => text.includes(f.name) || text.includes(f.bytes.toString("base64")))
        ) {
          leaked = true;
          throw Error("Attachment was blocked at relay");
        }
        return false;
      },
    };
    const shot = (name) => page.screenshot({ path: join(out, name + ".png") });
    const panel = page.getByRole("region", { name: "合表示范", exact: true });
    const suggestion = page.getByRole("region", { name: "合表建议", exact: true });
    const button = (name, within = page) => within.getByRole("button", { name, exact: true });
    const click = (name, within = page) => button(name, within).click();
    const choose = async (label, files) => {
      const [picker] = await Promise.all([page.waitForEvent("filechooser"), click(label)]);
      await picker.setFiles(files.map((f) => f.path));
    };
    const observed = async () => {
      await click("对话工具");
      await click("示范一次合表");
      await click("开始示范");
      await button("停止示范").waitFor();
    };
    const issued = async () =>
      sql(
        "SELECT f.id,f.content,d.output_digest FROM monitor_chat_files f JOIN monitor_merge_results d ON d.file_id=f.id ORDER BY d.checked_at",
      );
    const state = async () => (await sql("SELECT * FROM monitor_merge_demo"))[0];
    const merge = async (n) => {
      await click("对话工具");
      await choose("附加文件", groups[n - 1]);
      await page.locator(".mb-compose .composer-choice .fp-draft").nth(1).waitFor();
      const from = ctx.records.length;
      const turn = await say(
        ctx,
        "把刚附上的这两份新客户表合并成一个 CSV，按客户编号去重，每组保留更新时间最新的一条。缺少更新时间的整组留待核对，把来源放在首列。不要改原件。",
      );
      const result = await routed(ctx, turn);
      console.log("merge", n, result.status, result.action);
      assert.equal(result.status, "READY");
      assert.ok(ctx.records.slice(from).some((r) => r.http === 200 && r.returnedModel && r.usage));
      const [event] = await sql("SELECT evidence FROM monitor_local_events WHERE case_id=$1 AND file_id IS NOT NULL", [
        turn.id,
      ]);
      assert.deepEqual(event?.evidence.plan, {
        method: "merge",
        options: { groupBy: "客户编号", latestBy: "更新时间", sourceFirst: true },
      });
      await page
        .locator(".local-delivery button.chat-file")
        .nth(n - 1)
        .waitFor();
      return "merge-demo/" + turn.chat_id;
    };
    try {
      await page.reload();
      await page.getByPlaceholder("交代任务、提问，或拖入文件…").waitFor({ timeout: 60_000 });
      const path = await merge(1);
      assert.equal((await api(path)).body.state, "off");
      await merge(2);
      await suggestion.waitFor();
      await shot("01-repeat");
      assert.equal((await api(path)).body.evidence.length, 2);
      if (process.argv.includes("--adopt")) {
        await click("查看草稿", suggestion);
        await choose("选新表试跑", groups[4]);
        await button("确认生成这一次").waitFor();
        await shot("01-adopt");
        await click("丢弃草稿");
        await until("discarded", async () => (await state()).state === "off");
      } else await click("不再建议", suggestion);
      await suggestion.waitFor({ state: "hidden" });
      assert.equal((await state()).state, "off");
      assert.equal((await issued()).length, 0);
      await observed();
      await shot("02-observe");
      await page.reload();
      await click("停止示范");
      await until("stopped", async () => (await state()).state === "off");
      await merge(3);
      assert.equal((await api(path)).body.state, "off");
      await observed();
      await merge(4);
      await button("选新表试跑").waitFor();
      await shot("03-rule");
      const draft = await state();
      assert.equal(draft.evidence_ids.length, 1);
      assert.ok(!JSON.stringify(draft).includes(marker) && !JSON.stringify(draft).includes("本地示例"));
      assert.equal((await issued()).length, 0);
      await click("修改规则");
      await panel.getByLabel("时间列").fill("未知列");
      await choose("选新表试跑", groups[4]);
      await panel.getByRole("alert").waitFor();
      await shot("04-failure");
      assert.equal((await issued()).length, 0);
      await panel.getByLabel("时间列").fill("更新时间");
      await panel.getByLabel("来源位置").selectOption("last");
      await click("重新试跑");
      await button("确认生成这一次").waitFor();
      await panel.getByText("查看试跑样例").click();
      await panel.getByText("本地示例5_1.csv 第 1 条 · 已去重").waitFor();
      await panel.getByText("本地示例5_2.csv 第 1 条 · 保留").waitFor();
      await shot("04-examples");
      await panel.getByText("查看试跑样例").click();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
      await shot("05-preview-mobile");
      assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.emulateMedia({ colorScheme: "light" });
      const trial = (await api(path)).body;
      assert.equal(trial.options.sourceFirst, false);
      assert.equal(trial.trial.keptRows, 1);
      assert.equal(trial.trial.reviewRows, 2);
      assert.equal(trial.trial.droppedRows, 1);
      const confirm = (view, group) =>
        api(path, {
          action: "confirm",
          session: view.session,
          revision: view.revision,
          files: group.map((f) => ({ name: f.name, data: f.bytes.toString("base64") })),
        });
      assert.equal((await confirm(trial, groups[5])).status, 409);
      assert.equal((await issued()).length, 0);
      await click("确认生成这一次");
      await button("合并表.csv", panel).waitFor();
      await shot("06-saved");
      assert.equal((await confirm(trial, groups[4])).status, 409);
      const delivered = await issued();
      assert.equal(delivered.length, 1);
      const row = (i, r) => [
        ...groups[4][i].data[r],
        groups[4][i].name,
        String(r + 1),
        r ? "需要核对" : "合并结果",
        r ? "同组缺少更新时间" : "",
      ];
      assert.deepEqual(Papa.parse(delivered[0].content.toString("utf8")).data, [
        [...headers, "来源", "来源行号", "处理结果", "核对原因"],
        row(1, 0),
        row(0, 1),
        row(1, 1),
      ]);
      await click("合并表.csv", panel);
      const viewer = page.locator("dialog.fp-viewer");
      const [download] = await Promise.all([page.waitForEvent("download"), click("下载原件", viewer)]);
      assert.deepEqual(await readFile(await download.path()), delivered[0].content);
      await click("关闭预览", viewer);
      await click("再次合表");
      await choose("选新表试跑", groups[5]);
      await button("确认生成这一次").waitFor();
      const revoked = (await api(path)).body;
      await click("停用规则");
      await until("revoked", async () => (await state()).state === "off");
      assert.equal((await confirm(revoked, groups[5])).status, 409);
      await page.reload();
      await page.getByLabel(/给 .+ 发消息/).waitFor();
      assert.equal((await api(path)).body.state, "off");
      assert.equal((await issued()).length, 1);
      assert.equal((await sql("SELECT 1 FROM monitor_chat_files")).length, 13);
      assert.equal((await sql("SELECT 1 FROM monitor_local_cases WHERE state IN ('pending','active')")).length, 0);
      for (const f of groups.flat()) assert.deepEqual(await readFile(f.path), f.bytes);
      assert.equal(leaked, false);
      assert.deepEqual(ctx.pageErrors, []);
      const calls = ctx.records.filter((r) => r.http === 200 && r.returnedModel && r.usage);
      const report = {
        calls: calls.length,
        models: [...new Set(calls.map((r) => r.returnedModel))],
        rawInputAtRelay: leaked,
        issued: 1,
        sha256: sha(delivered[0].content),
        actions: (await sql("SELECT action FROM audit_log WHERE action LIKE 'merge.demo.%' ORDER BY occurred_at")).map(
          (r) => r.action,
        ),
      };
      await writeFile(join(out, "acceptance.json"), JSON.stringify(report, null, 2));
      console.log("PASS §§15–16", report);
    } catch (e) {
      await shot("failure").catch(() => {});
      console.log("page errors", ctx.pageErrors);
      throw e;
    }
  },
  { model: "deepseek-flash" },
);
