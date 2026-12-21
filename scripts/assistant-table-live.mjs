// §11.1 on a disposable local stack. Only synthetic text, headers and processing rules may reach the model.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import Papa from "papaparse";
import { withStack, until, sha } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";

const out = resolve("tmp/assistant-table-" + Date.now());
console.log(out);
const header = ["客户编号", "下单时间", "更新时间", "备注"];
const request = "把这两份客户表合成一份，按客户编号去重，只留最新一条。原表别动。";
const supplement = "按更新时间。缺更新时间的客户整组留待核对，再加一列来源。";
const move = "把来源放第一列。";
const more = "另把这两份新客户表合成一份，按客户编号去重，只留最新一条。原表别动。";
const add = "这次按更新时间。缺更新时间的客户整组留待核对，来源放在第一列。";
const marker = "LOCAL_ONLY_CELL_";
const rows = [
  [
    ["007", "11:00", "09:00"],
    ["008", "09:00", ""],
  ],
  [
    ["007", "08:00", "10:00"],
    ["008", "10:00", "11:00"],
    ["7", "08:00", "08:30"],
  ],
];
function fixture(name, index) {
  const records = rows[index].map((cells, i) => [...cells, marker + name + (i + 1)]);
  const filename = name + ".csv";
  return {
    filename,
    path: join(out, filename),
    records,
    content: Buffer.from("\uFEFF" + Papa.unparse([header, ...records])),
  };
}
const pair = [fixture("甲", 0), fixture("乙", 1)];
const second = [fixture("丙", 0), fixture("丁", 1)];
const removed = fixture("移除样本", 0);
const originals = [...pair, ...second, removed];

// Assert against the five source rows directly, without importing the implementation or its verifier.
function expected(files, first) {
  const row = (file, n, review) => [
    ...files[file].records[n - 1],
    files[file].filename,
    String(n),
    review ? "需要核对" : "合并结果",
    review ? "同组缺少更新时间" : "",
  ];
  const table = [
    [...header, "来源", "来源行号", "处理结果", "核对原因"],
    row(1, 1, false),
    row(1, 3, false),
    row(0, 2, true),
    row(1, 2, true),
  ];
  if (first) for (const cells of table) cells.unshift(...cells.splice(header.length, 1));
  return table;
}

await withStack(
  out,
  async (ctx) => {
    const { page, api, sql } = ctx;
    ctx.log = async () => {};
    const status = await until("main bot service", async () => {
      const r = await api("chats/assistant-status");
      return r.status === 200 && r.body;
    });
    if (!status.mainBot) {
      const created = await api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model });
      assert.ok(created.status < 300);
    }
    for (const f of originals) await writeFile(f.path, f.content, { flag: "wx" });
    // The relay invokes match before forwarding a request. Block raw rows or encoded attachments.
    let attemptedLeak = false;
    function guard(_, text) {
      if (
        text.includes(marker) ||
        originals.some((f) => text.includes(f.filename) || text.includes(f.content.toString("base64")))
      ) {
        attemptedLeak = true;
        throw new Error("Synthetic table data reached the model boundary");
      }
      return false;
    }
    ctx.hold = { match: guard };
    await page.reload();
    await page.getByPlaceholder("交代任务、提问，或拖入文件…").waitFor({ timeout: 60_000 });
    const cards = page.locator(".local-delivery button.chat-file");
    const drafts = page.locator(".mb-compose .composer-choice .fp-draft");
    const preview = page.locator("dialog.fp-viewer");
    const shot = (name) => page.screenshot({ path: join(out, name + ".png") });
    const select = async (files, selected = files) => {
      await page.getByRole("button", { name: "对话工具", exact: true }).click();
      const [picker] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.getByRole("button", { name: "附加文件", exact: true }).click(),
      ]);
      await picker.setFiles(files.map((f) => f.path));
      await drafts.nth(selected.length - 1).waitFor();
      assert.deepEqual(
        await drafts.allTextContents(),
        selected.map((f) => f.filename),
      );
    };
    const talk = async (message) => {
      const from = ctx.records.length;
      const turn = await say(ctx, message);
      const result = await routed(ctx, turn);
      console.log("CHAT", message, result.action, result.answer);
      assert.equal(result.status, "READY");
      assert.ok(ctx.records.slice(from).some((r) => r.http === 200 && r.returnedModel && r.usage));
      return { ...turn, ...result };
    };
    const events = () =>
      sql(`SELECT e.case_id,e.turn_id,e.revision,e.evidence,f.filename,f.content
    FROM monitor_local_events e JOIN monitor_chat_files f ON f.id=e.file_id
      AND (e.organization_id,e.project_id,e.user_id)=(f.organization_id,f.project_id,f.user_id)
    ORDER BY e.at,e.revision`);
    const checkInputs = async (id, files) => {
      const saved = await sql(
        `SELECT f.filename,f.content FROM monitor_local_cases c
      CROSS JOIN LATERAL unnest(c.inputs) WITH ORDINALITY k(id,n)
      JOIN monitor_chat_files f ON f.id=k.id AND (f.organization_id,f.project_id,f.user_id)=(c.organization_id,c.project_id,c.user_id)
      WHERE c.id=$1 ORDER BY k.n`,
        [id],
      );
      assert.deepEqual(
        saved,
        files.map(({ filename, content }) => ({ filename, content })),
      );
    };
    async function open(index, event, files, first, name) {
      const table = expected(files, first);
      await cards.nth(index).click();
      await preview.locator("tbody tr").nth(3).waitFor();
      const headers = await preview.locator("thead button").allTextContents();
      assert.deepEqual(
        headers.map((h) => h.replace(/\s*↕$/, "")),
        table[0],
      );
      const cells = await preview
        .locator("tbody tr")
        .evaluateAll((trs) => trs.map((tr) => Array.from(tr.querySelectorAll("td"), (td) => td.textContent)));
      assert.deepEqual(cells, table.slice(1));
      await shot(name);
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        preview.getByRole("button", { name: "下载原件", exact: true }).click(),
      ]);
      assert.equal(download.suggestedFilename(), event.filename);
      const bytes = await readFile(await download.path());
      assert.deepEqual(bytes, event.content);
      const { output, sources, proof, receipt } = event.evidence;
      assert.equal(output, sha(bytes));
      assert.deepEqual(
        sources,
        files.map((f) => sha(f.content)),
      );
      assert.deepEqual(proof, [
        { file: 0, row: 1, decision: "drop" },
        { file: 0, row: 2, decision: "review" },
        { file: 1, row: 1, decision: "keep" },
        { file: 1, row: 2, decision: "review" },
        { file: 1, row: 3, decision: "keep" },
      ]);
      assert.deepEqual(receipt, {
        type: "merge",
        inputRows: 5,
        keptRows: 2,
        reviewRows: 2,
        reviewGroups: 1,
        droppedRows: 1,
        latestBy: "更新时间",
      });
      const parsed = Papa.parse(bytes.toString(), { delimiter: ",", skipEmptyLines: true });
      assert.deepEqual(parsed.errors, []);
      assert.deepEqual(parsed.data, table);
      await writeFile(join(out, name + ".csv"), bytes, { flag: "wx" });
      await preview.getByRole("button", { name: "关闭预览", exact: true }).click();
      await preview.waitFor({ state: "hidden" });
      await until("visible card acknowledged", async ()=>(await sql(
        "SELECT id FROM monitor_local_events WHERE case_id=$1 AND revision=$2 AND file_id IS NOT NULL AND display_state='displayed'",
        [event.case_id,event.revision]))[0], {timeout:10000});
      console.log("OPEN", name, event.revision, sha(bytes));
      return sha(bytes);
    }
    try {
      await select([pair[0], removed]);
      await page.getByRole("button", { name: "移除 " + removed.filename, exact: true }).click();
      assert.deepEqual(await drafts.allTextContents(), [pair[0].filename]);
      await select([pair[1]], pair);
      await shot("01-selected");
      const initial = await talk(request);
      assert.equal(initial.action, "clarifying");
      assert.match(initial.answer, /下单/);
      assert.match(initial.answer, /更新/);
      await page.locator(".mb-reply").filter({ hasText: /下单/ }).last().waitFor();
      assert.equal((await events()).length, 0);
      assert.equal(await cards.count(), 0);
      await checkInputs(initial.id, pair);
      await shot("02-clarification");

      const filled = await talk(supplement);
      const [v1] = await events();
      assert.equal(v1?.turn_id, filled.id);
      assert.equal(v1.case_id, initial.id);
      assert.equal(v1.revision, 1);
      await cards.first().waitFor();
      assert.equal(await cards.count(), 1);
      await shot("03-result");
      const originalHash = await open(0, v1, pair, false, "04-v1");

      const revision = await talk(move);
      const versions = await events();
      assert.equal(versions.length, 2);
      const v2 = versions[1];
      assert.equal(v2.turn_id, revision.id);
      assert.equal(v2.case_id, v1.case_id);
      assert.equal(v2.revision, 2);
      assert.notEqual(await open(1, v2, pair, true, "05-source-first"), originalHash);
      await page.reload();
      await cards.nth(1).waitFor();
      assert.equal(await cards.count(), 2);
      assert.equal(await open(0, v1, pair, false, "06-old-after-refresh"), originalHash);
      await checkInputs(initial.id, pair);

      // Hold the first real model request until the second utterance is recorded.
      await select(second);
      let release, one, two;
      const gate = {
        match: (obj, text) => guard(obj, text) || text.includes(more),
        released: new Promise((r) => {
          release = r;
        }),
      };
      const from = ctx.records.length;
      ctx.hold = gate;
      try {
        one = await say(ctx, more);
        await until("first request in flight", () => gate.taken);
        ctx.hold = { match: guard };
        two = await say(ctx, add);
      } finally {
        release();
      }
      const [joined, reply] = await Promise.all([one, two].map((turn) => routed(ctx, turn)));
      console.log("BATCH", joined.action, reply.action, reply.answer);
      assert.equal(joined.action, "joined");
      assert.equal(joined.answer, "");
      assert.equal(reply.status, "READY");
      assert.ok(ctx.records.slice(from).some((r) => r.http === 200 && r.returnedModel && r.usage));
      const final = await events();
      assert.equal(final.length, 3);
      assert.equal(final[2].case_id, one.id);
      assert.equal(final[2].revision, 1);
      assert.equal(final[2].turn_id, two.id);
      await checkInputs(one.id, second);
      await open(2, final[2], second, true, "07-batch");
      await page.reload();
      await cards.nth(2).waitFor();
      assert.equal(await cards.count(), 3);
      const messages = await sql(
        "SELECT message FROM monitor_chat_turns WHERE chat_id=$1 AND message IS NOT NULL ORDER BY seq",
        [one.chat_id],
      );
      assert.deepEqual(
        messages.map((t) => t.message),
        [request, supplement, move, more, add],
      );
      assert.equal((await events()).length, 3);
      assert.equal((await sql("SELECT 1 FROM monitor_local_cases")).length, 2);
      assert.deepEqual(
        await page.locator(".mb-mine .chat-file span").allTextContents(),
        [...pair, ...second].map((f) => f.filename),
      );
      await cards.first().click();
      await preview.getByRole("button", { name: "引用这一版", exact: true }).click();
      await preview.waitFor({ state: "hidden" });
      await page.getByPlaceholder("输入回复…").waitFor();
      const restored = await talk("按引用的这一版重新合并，沿用这一版的去重条件和来源列位置，恢复成当前版本。");
      const next = await events();
      assert.equal(next.length, 4);
      assert.equal(next[3].turn_id, restored.id);
      assert.equal(next[3].case_id, initial.id);
      assert.equal(next[3].revision, 3);
      assert.equal(await open(3, next[3], pair, false, "08-restore"), originalHash);
      for (const f of originals) assert.deepEqual(await readFile(f.path), f.content);
      assert.equal(attemptedLeak, false);
      assert.deepEqual(ctx.pageErrors, []);
      await shot("08-final");
      console.log(
        "PASS §11.1 original files, clarification, direct preview, download, revision, old version and grouped turns",
      );
    } catch (error) {
      await shot("failure").catch(() => {});
      console.log("browser errors", ctx.pageErrors, "blocked file content", attemptedLeak);
      throw error;
    }
  },
  { model: "deepseek-flash" },
);
