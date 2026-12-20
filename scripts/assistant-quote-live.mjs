// Opt-in §18 rehearsal. Requires the built UI and flywheel-e2e's private local stack.
// Only the scenario clock is accelerated. No real user files or production DB.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import Papa from "papaparse";
import { Pool } from "pg";
import { withStack, until, sha } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { sweepLocalCases } from "../server/monitor/local-deliveries.ts";

const out = resolve("tmp/assistant-quote-" + Date.now());
const quotes = join(out, "quotes");
const results = join(out, "results");
const minute = 60_000;
const together = process.argv.includes("--together");
const revise = process.argv.includes("--revise");
const notify = process.argv.includes("--notify");
const decline = process.argv.includes("--decline");
const buttonStop = process.argv.includes("--stop");
assert.ok([revise, notify, decline, buttonStop].filter(Boolean).length < 2);
// withStack pins the server, worker and browser to Asia/Shanghai.
const local = (ms) => new Date(ms + 8 * 60 * minute).toISOString();
const day = (ms) => local(ms).slice(0, 10);
const time = (ms) => local(ms).slice(11, 16);
console.log(out);

await withStack(
  out,
  async (ctx) => {
    const { page, sql, api } = ctx;
    ctx.log = async () => {};
    await mkdir(quotes);
    await mkdir(results);
    const status = await until("main assistant", async () => {
      const result = await api("chats/assistant-status");
      return result.status === 200 && result.body;
    });
    if (!status.mainBot)
      assert.ok((await api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model })).status < 300);
    await page.reload();
    await page.getByPlaceholder("交代任务、提问，或拖入文件…").waitFor({ timeout: 60_000 });
    const marker = randomUUID();
    const now = Date.now();
    const friday = now + ((5 - new Date(now + 480 * minute).getUTCDay() + 7) % 7 || 7) * 1440 * minute;
    const shared = {
      date: day(friday),
      people: 20,
      scope: "会议场地、音响与茶歇",
      localMarker: marker,
      currency: "CNY",
      mandatoryFees: 0,
      freeCancellationUntil: day(friday - 1440 * minute) + "T18:00:00+08:00",
    };
    const source = [
      { ...shared, vendor: "甲", price: 4800, taxIncluded: true, version: "1" },
      { ...shared, vendor: "乙", price: 4500, taxIncluded: null, version: "1" },
      { ...shared, vendor: "乙", price: 4650, taxIncluded: true, version: "2", replaces: "1" },
    ].map((q) => ({ ...q, file: q.vendor + "-" + q.version + ".json", bytes: Buffer.from(JSON.stringify(q)) }));
    const path = (q) => join(quotes, q.file);
    const put = (q) => writeFile(path(q), q.bytes, { flag: "wx" });
    await Promise.all(source.slice(0, 2).map(put));

    // This intercept runs before the stack's relay can forward text. Never forward file data.
    let rejected = false;
    const guard = (ctx.hold = {
      match(_obj, text) {
        if (
          text.includes(marker) ||
          text.includes(shared.scope) ||
          source.some((q) => text.includes(q.bytes.toString("base64")) || text.includes(q.file))
        ) {
          rejected = true;
          throw Error("local quote appeared in model request");
        }
        return false;
      },
    });
    const talk = async (message) => {
      const start = ctx.records.length;
      const turn = await say(ctx, message);
      const route = await routed(ctx, turn);
      assert.equal(rejected, false);
      assert.ok(
        ctx.records.slice(start).some((r) => r.http === 200 && r.returnedModel && r.usage),
        "model receipt missing",
      );
      console.log("CHAT", message, route.action, route.status, route.answer);
      assert.equal(route.status, "READY");
      return turn;
    };
    const state = async () => {
      const all =
        await sql(`SELECT id,organization_id AS "organizationId", project_id AS "projectId", user_id AS "userId",
      inputs,state,plan,revision,checked_at,next_at,until_at,due_at,reminded_at,problem,directory IS NOT NULL AS granted FROM monitor_local_cases`);
      assert.equal(all.length, 1, "both messages must share a case");
      return all[0];
    };
    const events = async (versions, reminders) => {
      const rows = await sql(`SELECT e.at,e.slot_at,e.kind,e.revision,e.file_id,e.notice,e.evidence,f.content
      FROM monitor_local_events e LEFT JOIN monitor_chat_files f
      ON (f.organization_id,f.project_id,f.user_id,f.id)=(e.organization_id,e.project_id,e.user_id,e.file_id)
      ORDER BY e.revision,e.at`);
      const files = rows.filter((r) => r.file_id);
      assert.equal(files.length, versions, "delivered versions");
      assert.equal(rows.filter((r) => r.kind === "missing").length, reminders, "missing reminders");
      return { rows, files };
    };
    const check = async (file, version) => {
      const parsed = Papa.parse(file.content.toString(), { delimiter: "," });
      assert.deepEqual(parsed.errors, []);
      const lines = parsed.data;
      const revised = version === 2;
      assert.equal(file.evidence.output, sha(file.content));
      assert.deepEqual(
        [...file.evidence.sources].sort(),
        source
          .slice(0, version + 1)
          .map((q) => sha(q.bytes))
          .sort(),
      );
      assert.deepEqual(file.evidence.receipt.recommended, revised ? ["乙"] : ["甲"]);
      assert.deepEqual(file.evidence.receipt.missing, revised ? [] : ["乙"]);
      assert.equal(file.evidence.receipt.savings, revised ? 15000 : null);
      assert.equal(lines[0][1], revised ? "建议选 乙" : "建议选 甲");
      const [a, b] = lines.slice(-2);
      for (const [row, q] of [
        [a, source[0]],
        [b, source[version]],
      ]) {
        assert.deepEqual(row.slice(0, 6), [q.vendor, "20", q.date, q.scope, q.currency, q.price.toFixed(2)]);
        assert.equal(row[7], "0.00");
        assert.equal(row[8], q.taxIncluded ? q.price.toFixed(2) : "未知");
        assert.equal(row[9], shared.freeCancellationUntil);
        assert.equal(row[10], q.taxIncluded ? "是" : "未知");
        assert.equal(row[13], q.version);
        assert.equal(row[15], sha(await readFile(path(q))));
      }
      if (revised) {
        const gap = (source[0].price - source[2].price).toFixed(2);
        assert.equal(lines.find((row) => row[0] === "差价")?.[1], "比甲省 " + gap + " 元");
        assert.equal(b[14], "1");
      }
      await writeFile(join(results, "对比-" + version + ".csv"), file.content, { flag: "wx" });
      console.log("VERIFIED", version, sha(file.content));
    };
    const buttons = page.locator(".local-delivery button.chat-file");
    const preview = async (index, file, name) => {
      await buttons.nth(index).click();
      const dialog = page.locator("dialog.fp-viewer");
      const table = dialog.locator(".fp-preview table");
      await table.waitFor();
      const [header, ...rows] = Papa.parse(file.content.toString(), { delimiter: "," }).data;
      assert.ok((await table.locator("thead").innerText()).includes(header[1]));
      assert.deepEqual(
        await table
          .locator("tbody tr")
          .evaluateAll((trs) => trs.map((row) => Array.from(row.querySelectorAll("td"), (td) => td.textContent))),
        rows,
      );
      await page.screenshot({ path: join(out, name + ".png") });
      await dialog.getByRole("button", { name: "关闭预览", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
    };

    const address = new URL(ctx.db.appUrl);
    assert.equal(address.hostname, "127.0.0.1");
    assert.equal(address.port, String(ctx.pg.port));
    assert.match(address.pathname, /_test$/);
    const db = new MonitorDatabase(new Pool({ connectionString: ctx.db.appUrl }));
    try {
      await page.getByRole("button", { name: "对话工具", exact: true }).click();
      const [picker] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.getByRole("button", { name: "附加文件", exact: true }).click(),
      ]);
      await picker.setFiles(source.slice(0, 2).map(path));
      for (const q of source.slice(0, 2))
        await page.locator(".mb-compose").getByText(q.file, { exact: true }).waitFor();
      const startTime = Date.now();
      const afternoon = together && time(startTime) < "14:32";
      const endTime = afternoon
        ? Date.parse(day(startTime) + "T16:00:00+08:00")
        : Math.min(startTime + 90 * minute, Date.parse(day(startTime) + "T23:59:00+08:00"));
      const deadline = afternoon
        ? Date.parse(day(startTime) + "T15:00:00+08:00")
        : Math.min(startTime + 30 * minute, endTime - 16 * minute);
      assert.ok(deadline > startTime + 15 * minute, "今天剩余时间不足以安排两次检查");
      const instruction =
        (together && new Date(now + 480 * minute).getUTCDay() !== 5 ? "周五" : shared.date) +
        " 办 20 人的活动。看看这两份场地报价，总价不超过 5,000 元，优先能免费取消的。帮我选一家，做一页对比，先别订。";
      const followText =
        afternoon && !notify
          ? "乙还会补含税价。今天每 15 分钟查一下报价文件夹，下午 3 点还没收到就提醒我，补价后更新对比表和建议，4 点停。"
          : "乙还会补含税价。今天每 15 分钟查一下报价文件夹，今天 " +
            time(deadline) +
            " 还没收到就提醒我，" +
            (notify ? "收到后也只提醒，不要改表，" : "补价后更新对比表和建议，") +
            "今天 " +
            time(endTime) +
            " 停。";
      let start, follow;
      if (together) {
        let release;
        const gate = {
          match: (o, t) => guard.match(o, t) || t.includes(instruction),
          released: new Promise((r) => {
            release = r;
          }),
        };
        ctx.hold = gate;
        try {
          start = await say(ctx, instruction);
          await until("first request in flight", () => gate.taken);
          ctx.hold = guard;
          follow = await say(ctx, followText);
        } finally {
          release();
        }
        const [joined, reply] = await Promise.all([start, follow].map((t) => routed(ctx, t)));
        console.log("BATCH", joined.action, reply.action, reply.answer);
        assert.equal(joined.action, "joined");
        assert.equal(reply.action, "local_files");
        assert.ok(ctx.records.some((r) => r.http === 200 && r.returnedModel && r.usage));
      } else start = await talk(instruction);
      const initial = await state();
      assert.equal(initial.id, start.id);
      assert.equal(initial.inputs.length, 2);
      assert.deepEqual(initial.plan, {
        ...(together ? { track: { minutes: 15, deadline: time(deadline), end: time(endTime), update: !notify } } : {}),
        method: "compare",
        options: {
          date: shared.date,
          people: 20,
          budget: 5000,
          preferFreeCancellation: true,
        },
      });
      const [original] = (await events(1, 0)).files;
      await check(original, 1);
      await page
        .locator(".local-delivery")
        .filter({ hasText: /建议选\s*甲/ })
        .waitFor();
      await preview(0, original, "preview-1");

      if (!follow) follow = await talk(followText);
      assert.equal(follow.chat_id, start.chat_id);
      assert.equal((await state()).state, "pending");
      await events(1, 0);
      if (decline) {
        await page.getByRole("button", { name: "不跟进", exact: true }).click();
        await until("declined", async () => (await state()).state === "declined");
        await page.reload();
        await buttons.first().waitFor();
        assert.equal(await page.getByLabel("本机报价文件夹").count(), 0);
        assert.equal((await state()).granted, false);
        await events(1, 0);
        console.log("PASS declined once, no grant after reload");
        return;
      }
      await page.getByLabel("本机报价文件夹").waitFor();
      await page.screenshot({ path: join(out, "request.png") });
      if (buttonStop) {
        await page.setViewportSize({ width: 320, height: 730 });
        await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
        const field = page.getByLabel("本机报价文件夹");
        await field.fill(results);
        await page.getByRole("button", { name: "允许读取并跟进" }).click();
        const error = page.locator(".local-delivery [role=alert]");
        await error.waitFor();
        assert.equal((await state()).granted, false);
        assert.equal((await state()).state, "pending");
        assert.equal(await field.inputValue(), results);
        await field.fill("");
        await error.waitFor({ state: "hidden" });
        await field.fill("尚未选择报价文件夹");
        await page.getByRole("button", { name: "允许读取并跟进" }).click();
        await error.waitFor();
        assert.ok(
          await page
            .locator(".local-delivery .mb-action")
            .evaluate(
              (el) =>
                el.scrollWidth <= el.clientWidth + 1 &&
                el.getBoundingClientRect().right <= innerWidth &&
                el.getBoundingClientRect().left >= 0,
            ),
        );
        const errorBox = await error.boundingBox(),
          composeBox = await page.locator(".mb-compose form").boundingBox();
        assert.ok(
          errorBox.y + errorBox.height <= composeBox.y && errorBox.y > 0,
          "directory error must stay above the composer",
        );
        await page.screenshot({ path: join(out, "retry.png") });
      }
      await page.getByLabel("本机报价文件夹").fill(quotes);
      await page.getByRole("button", { name: "允许读取并跟进" }).click();
      const active = await until("approved baseline", async () => {
        const s = await state();
        return s.state === "active" && s.checked_at && s;
      });
      assert.equal(active.problem, null);
      assert.deepEqual(active.plan, {
        ...initial.plan,
        track: { minutes: 15, deadline: time(deadline), end: time(endTime), update: !notify },
      });
      assert.equal(time(+active.due_at), time(deadline));
      assert.equal(time(+active.until_at), time(endTime));
      await events(1, 0);
      await page.getByRole("button", { name: "停止检查", exact: true }).waitFor();
      await page
        .locator(".local-check")
        .filter({ hasText: /跟进中/ })
        .waitFor();
      await page.screenshot({ path: join(out, "active.png") });
      if (buttonStop) {
        const stop = page.getByRole("button", { name: "停止检查", exact: true });
        await stop.focus();
        await stop.press("Enter");
        await page.locator(".local-check").filter({ hasText: "已停止检查" }).waitFor();
        await put(source[2]);
        await db.transaction(active, (tx) => sweepLocalCases(tx, active.next_at));
        await page.reload();
        await buttons.first().waitFor();
        assert.equal((await state()).state, "stopped");
        assert.equal((await state()).granted, false);
        assert.equal((await events(1, 0)).rows.filter((r) => r.slot_at).length, 0);
        await page.screenshot({ path: join(out, "stopped.png") });
        assert.deepEqual(ctx.pageErrors, []);
        assert.equal(rejected, false);
        console.log("PASS 320px dark mode, inline retry, stopped by keyboard, no more reads");
        return;
      }
      if (revise) {
        await talk("这次预算改成 4,700，其他不变。");
        const edited = await state();
        assert.equal(edited.state, "active");
        assert.deepEqual(edited.plan, { ...active.plan, options: { ...active.plan.options, budget: 4700 } });
        const { files } = await events(2, 0);
        assert.deepEqual(files[1].evidence.receipt.recommended, []);
        await buttons.nth(1).waitFor();
        await page.screenshot({ path: join(out, "budget.png") });
        // Only bring the due time forward. The independent worker must discover the quote and commit while the tab is gone.
        await page.goto("about:blank");
        await put(source[2]);
        await db.transaction(active, (tx) =>
          tx.query("UPDATE monitor_local_cases SET next_at=clock_timestamp() WHERE id=$1 AND state='active'", [
            active.id,
          ]),
        );
        await until("worker detected supplement while away", async () => (await state()).revision === 3, {
          timeout: 30_000,
        });
        console.log("WORKER supplement committed with UI closed");
        const fresh = await events(3, 0);
        await page.goto(ctx.url + "/#chat/main");
        assert.deepEqual(fresh.files[2].evidence.receipt.recommended, ["乙"]);
        await buttons.nth(2).waitFor();
        await talk("停止检查这次报价，保留已有文件。");
        assert.equal((await state()).state, "stopped");
        await db.transaction(active, (tx) => sweepLocalCases(tx, active.until_at));
        await events(3, 0);
        await page
          .locator(".local-check")
          .filter({ hasText: /已停止/ })
          .waitFor();
        await page.screenshot({ path: join(out, "stopped.png") });
        assert.equal(rejected, false);
        assert.deepEqual(ctx.pageErrors, []);
        console.log("PASS budget edit, authorized folder reused, changed recommendation, stopped in chat");
        return;
      }

      // Keep every next_at in the future relative to the running worker. Shift the
      // test schedule, never the operating system clock or another database.
      const at = (n) => new Date(+active.checked_at + n * minute);
      const run = (fn) => db.transaction(active, fn);
      const step = async (n) => {
        await run((tx) => sweepLocalCases(tx, at(n)));
        const s = await state();
        console.log("SLOT", n, s.state, s.revision, s.checked_at, s.problem);
        assert.equal(s.problem, null);
        assert.equal(s.state, n >= 90 ? "expired" : "active");
        assert.equal(+s.checked_at, +at(Math.min(n, 75)));
      };
      await run(async (tx) => {
        const changed = await tx.query(
          `UPDATE monitor_local_cases SET next_at=$2,due_at=$3,until_at=$4
        WHERE id=$1 AND state='active' AND $2 > clock_timestamp()`,
          [active.id, at(15), at(30), at(90)],
        );
        assert.equal(changed.rowCount, 1);
      });
      await page.goto("about:blank");
      await step(15);
      await events(1, 0);
      await step(30);
      const due = await events(1, 1);
      const notice = due.rows.find((r) => r.kind === "missing").notice;
      assert.ok(notice);
      await page.goto(ctx.url + "/#chat/main");
      await page.getByText(notice, { exact: true }).waitFor();
      await page.screenshot({ path: join(out, "missing.png") });
      await page.reload();
      await step(30);
      await step(45);
      await events(1, 1);
      await put(source[2]);
      await step(60);
      if (notify) {
        await step(75);
        await step(90);
        const rows = (await events(1, 1)).rows;
        assert.equal(rows.filter((r) => r.kind === "received").length, 1);
        await page.getByText(rows.find((r) => r.kind === "received").notice, { exact: true }).waitFor();
        assert.equal(await buttons.count(), 1);
        await page.screenshot({ path: join(out, "notify.png") });
        console.log("PASS notify only, no rewritten file");
        return;
      }
      // Simulate losing the caller just after the delivery transaction commits.
      // Restart the worker and repeat the same slot before opening either file.
      const committed = await events(2, 1);
      await ctx.restartWorker();
      await step(60);
      const { files, rows: replayed } = await events(2, 1);
      assert.equal(replayed.length, committed.rows.length);
      assert.deepEqual(files, committed.files);
      console.log("PASS restart after delivery and replay without duplicate output");
      assert.equal(sha(files[0].content), sha(original.content));
      await check(files[1], 2);
      await page
        .locator(".local-delivery")
        .filter({ hasText: /建议选\s*乙.*150/ })
        .waitFor();
      assert.equal(await page.getByText(notice, { exact: true }).count(), 1);
      assert.equal(await buttons.count(), 2);
      await preview(1, files[1], "preview-2");
      await preview(0, original, "preview-1-after-update");
      await step(75);
      await step(90);
      const stopped = await events(2, 1);
      await ctx.restartWorker();
      await step(105);
      const final = await events(2, 1);
      assert.equal(final.rows.length, stopped.rows.length, "no checks after expiration");
      assert.deepEqual(
        final.rows.filter((r) => r.slot_at).map((r) => +r.slot_at),
        [15, 30, 45, 60, 75].map((n) => +at(n)),
      );
      assert.equal(final.rows.filter((r) => r.kind === "expired").length, 1);
      assert.equal(final.rows.filter((r) => r.notice).length, 1);
      assert.equal((await state()).next_at, null);
      assert.equal((await sql("SELECT 1 FROM monitor_tasks")).length, 0, "no booking or external contact tasks");
      assert.deepEqual((await readdir(quotes)).sort(), source.map((q) => q.file).sort());
      for (const q of source) assert.equal(sha(await readFile(path(q))), sha(q.bytes));
      assert.equal(rejected, false);
      assert.deepEqual(ctx.pageErrors, []);
      await page
        .locator(".local-check")
        .filter({ hasText: /到期|已结束/ })
        .waitFor();
      await page.screenshot({ path: join(out, "expired.png") });
      console.log("PASS 2 verified files, 1 reminder, last complete slot +75, expired +90. Simulated sweep times.");
    } catch (error) {
      await page.screenshot({ path: join(out, "failure.png") });
      throw error;
    } finally {
      await db.close();
    }
  },
  { model: "deepseek-flash" },
);
