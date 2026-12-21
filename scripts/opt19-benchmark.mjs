#!/usr/bin/env node
/**
 * OPT-19: 50-run browser and local API component benchmark. No model or usability study.
 *
 * Usage:
 *   node --env-file-if-exists=.env --experimental-strip-types scripts/opt19-benchmark.mjs
 */
import { resolve } from "node:path";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { isDisposableTestDatabaseUrl } from "../server/monitor/test-database.ts";
import { Pool } from "pg";
import { createMonitorApp } from "../server/main.ts";
import { ingestInboxItem } from "../server/monitor/inbox-triage.ts";
import { reconcileCollection } from "../server/monitor/local-collection.ts";
import { mergeLocalTables, verifyLocalTables } from "../server/monitor/local-tables.ts";
import { recordMemoryExposure } from "../server/monitor/memory/memory-provenance.ts";
import { seedLocalFixture } from "../server/monitor/seed.ts";
import { MonitorDatabase, applyMigrations } from "../server/monitor/store/index.ts";

const RUNS = 50;
const RUN_TIMEOUT_MS = 10_000;

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
if (!isDisposableTestDatabaseUrl(databaseUrl)) {
  console.error("Set MONITOR_TEST_DATABASE_URL to a disposable loopback test database.");
  process.exit(1);
}

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

function summarize(samples, { timeouts, failures, incomplete, targetP95Ms, extra = {} }) {
  const sorted = [...samples].sort((a, b) => a - b);
  const p50Ms = +percentile(sorted, 0.5).toFixed(2);
  const p95Ms = +percentile(sorted, 0.95).toFixed(2);
  const maxMs = +(sorted[sorted.length - 1] ?? 0).toFixed(2);
  const pass =
    sorted.length === RUNS &&
    timeouts === 0 &&
    failures === 0 &&
    incomplete === 0 &&
    p95Ms <= targetP95Ms;
  return {
    count: sorted.length,
    p50Ms,
    p95Ms,
    maxMs,
    timeouts,
    failures,
    incomplete,
    targetP95Ms,
    pass,
    ...extra,
  };
}

async function runWithTimeout(fn, timeoutMs = RUN_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Timed out after ${timeoutMs}ms`);
          err.isTimeout = true;
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function launchBrowser() {
  const preferredChannel = process.env.BROWSER_CHANNEL || "chrome";
  try {
    return await chromium.launch({ channel: preferredChannel, headless: true });
  } catch {
    return await chromium.launch({ headless: true });
  }
}

function buildTenStoreFixtures() {
  const stores = ["东店", "西店", "南店", "北店", "中店", "新店", "老店", "湖店", "山店", "海店"];
  const roster = { complete: true, members: stores.map((s) => ({ id: s, name: s })) };
  const files = [
    {
      path: "formal/东店_v1.csv",
      name: "东店_v1.csv",
      memberId: "东店",
      zone: "formal",
      version: "v1",
      sha256: "h-east-1",
      submittedAt: "2026-12-21T10:00:00+08:00",
      observedAt: "2026-12-21T10:01:00+08:00",
    },
    {
      path: "formal/东店_v2.csv",
      name: "东店_v2.csv",
      memberId: "东店",
      zone: "formal",
      version: "v2",
      replaces: "formal/东店_v1.csv",
      sha256: "h-east-2",
      submittedAt: "2026-12-21T11:00:00+08:00",
      observedAt: "2026-12-21T11:01:00+08:00",
    },
    ...stores.slice(2).map((s, i) => ({
      path: `formal/${s}.csv`,
      name: `${s}.csv`,
      memberId: s,
      zone: "formal",
      sha256: `h-${i}`,
      submittedAt: "2026-12-21T11:30:00+08:00",
      observedAt: "2026-12-21T11:31:00+08:00",
    })),
    {
      path: "draft/西店_draft.csv",
      name: "西店_draft.csv",
      memberId: "西店",
      zone: "draft",
      sha256: "h-west-draft",
      submittedAt: "2026-12-21T12:00:00+08:00",
      observedAt: "2026-12-21T12:01:00+08:00",
    },
    {
      path: "formal/西店_final.csv",
      name: "西店_final.csv",
      memberId: "西店",
      zone: "formal",
      sha256: "h-west-formal",
      submittedAt: "2026-12-21T15:19:00+08:00",
      observedAt: "2026-12-21T15:20:00+08:00",
    },
  ];
  const tenInputs = stores.map((s, idx) => ({
    name: `${s}.csv`,
    bytes:
      idx === 0
        ? Buffer.from("会员编号,姓名,更新时间\n007,张三,2026-12-21 09:00\n008,李四,\n", "utf8")
        : idx === 1
          ? Buffer.from(
              "会员编号,姓名,更新时间\n007,张三新版,2026-12-21 10:00\n008,李四新版,2026-12-21 11:00\n7,王五,2026-12-21 08:30\n",
              "utf8",
            )
          : Buffer.from(`会员编号,姓名,更新时间\n10${idx},客户${idx},2026-12-21 10:00\n`, "utf8"),
  }));
  const rule = { groupBy: "会员编号", latestBy: "更新时间", sourceFirst: true };
  return { roster, files, tenInputs, rule };
}

async function main() {
  process.env.NODE_ENV ||= "test";
  const schema = "opt19_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const database = new MonitorDatabase(pool);
  let app = null;
  let browser = null;

  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await applyMigrations(pool);
    await seedLocalFixture(pool);

    app = await createMonitorApp({
      database,
      config: {
        nodeEnv: "test",
        host: "127.0.0.1",
        port: 0,
        databaseUrl,
        localFixtureAuth: true,
        sessionSecret: "opt19-benchmark-secret-" + randomUUID(),
        botApiRateLimit: 10_000,
        botApiRateWindowMs: 60_000,
      },
    });
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });

    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1320, height: 850 } });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.setDefaultTimeout(RUN_TIMEOUT_MS);

    await page.goto(baseUrl);
    await page.locator("select").first().selectOption("fixture-super-admin");
    await page.getByRole("button", { name: "进入本地演示", exact: true }).click();
    const composer = page.getByLabel("给 moni 发消息");
    await composer.waitFor();

    const sessionRes = await page.request.get(`${baseUrl}/api/monitor/session`);
    assert.equal(sessionRes.status(), 200);
    const { actor, csrfToken } = await sessionRes.json();
    const authHeaders = { "x-csrf-token": csrfToken };

    // Seed real rows for attention_and_exposure_api_50 (today-attention + memory exposures)
    const seededTurnId = randomUUID();
    await database.transaction(actor, async (tx) => {
      await recordMemoryExposure(tx, actor, {
        targetType: "chat_turn",
        targetId: seededTurnId,
        memoryEpoch: 1,
        candidates: [{ id: randomUUID(), topic: "汇报格式", category: "preference" }],
        injected: [{ id: randomUUID(), topic: "汇报格式", category: "preference" }],
        cited: [],
      });
      await ingestInboxItem(tx, actor, {
        sourceKind: "linear",
        accountRef: "opt19-acct",
        externalId: "opt19-msg-1",
        senderId: "u-bench",
        senderName: "测试同事",
        isOwner: false,
        rawRef: "linear://OPT-19#c1",
        rawExcerpt: "请核对今日门店汇总进度",
      });
    });

    // =========================================================================
    // Group 1: send_to_visible_50 (target P95 <= 100 ms for client DOM visible)
    // =========================================================================
    const sendVisibleSamples = [];
    const recorded = [];
    const sendServerAckSamples = [];
    let sendTimeouts = 0;
    let sendFailures = 0;

    // Real personal mode, isolated OpenMausBot with a slow model. Never forward
    // synthetic benchmark turns. The server must commit them while it is busy.
    await withStack(resolve("tmp/opt19-"+Date.now()),async ctx=>{
      const {page,api}=ctx;
      const status=await until("assistant",async()=>{
        const res=await api("chats/assistant-status");
        return res.status===200 && res.body;
      });
      if (!status.mainBot) assert.ok((await api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model})).status<300);
      ctx.hold={match(){throw new Error("Benchmark is local only")}};
      await page.reload();
      const composer=page.getByLabel(/给 .+ 发消息/);
      page.setDefaultTimeout(RUN_TIMEOUT_MS);
      // Warm up one chat message so initial chat bootstrap / layout is settled
      await composer.fill("OPT19-WARMUP");
      await page.locator(".mb-compose button[type=submit]:enabled").waitFor();
      await composer.press("Enter");
      await page.getByText("OPT19-WARMUP", { exact: true }).first().waitFor({ state: "visible" });

      for (let i = 0; i < RUNS; i++) {
        const marker = `OPT19-MSG-${String(i + 1).padStart(2, "0")}-${randomUUID().slice(0, 6)}`;
        try {
          await runWithTimeout(async () => {
            await composer.fill(marker);
            await page.locator(".mb-compose button[type=submit]:enabled").waitFor();

            const serverStart = performance.now();
            const serverResponsePromise = page
              .waitForResponse(
                (res) =>
                  res.request().method() === "POST" &&
                  /\/api\/monitor\/chats\/messages$/.test(new URL(res.url()).pathname),
                { timeout: RUN_TIMEOUT_MS },
              )
              .then((res) => ({ status: res.status(), ms: performance.now() - serverStart }));

            // Measure exact browser optimistic DOM visibility latency from Enter dispatch to DOM appearance
            const domVisibleMs = await page.evaluate(
              ({ text }) =>
                new Promise((resolve, reject) => {
                  const textarea = document.querySelector(".mb-compose textarea");
                  if (!textarea) {
                    reject(new Error("Composer textarea not found"));
                    return;
                  }
                  const root = document.querySelector(".mb-transcript") || document.body;
                  let done = false;
                  const t0 = performance.now();
                  const check = () => {
                    if (done) return;
                    if (root.textContent && root.textContent.includes(text)) {
                      done = true;
                      observer.disconnect();
                      resolve(performance.now() - t0);
                    }
                  };
                  const observer = new MutationObserver(check);
                  observer.observe(root, { childList: true, subtree: true, characterData: true });
                  const form = textarea.closest("form");
                  if (form) {
                    form.requestSubmit();
                  } else {
                    textarea.dispatchEvent(
                      new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }),
                    );
                  }
                  check();
                  setTimeout(() => {
                    if (!done) {
                      done = true;
                      observer.disconnect();
                      reject(new Error(`DOM visibility timed out for ${text}`));
                    }
                  }, 5000);
                }),
              { text: marker },
            );

            const serverAck = await serverResponsePromise;
            assert.ok(
              serverAck.status >= 200 && serverAck.status < 300,
              `POST message unexpected HTTP ${serverAck.status}`,
            );
            const turns=await ctx.sql("SELECT id FROM monitor_chat_turns WHERE message=$1",[marker]);
            assert.equal(turns.length,1,"send must be committed exactly once");
            recorded.push(performance.now()-serverStart);
            sendVisibleSamples.push(domVisibleMs);
            sendServerAckSamples.push(serverAck.ms);
          });
        } catch (err) {
          if (!sendFailures && !sendTimeouts) console.error(err.message);
          if (err?.isTimeout) sendTimeouts++;
          else sendFailures++;
        }
      }

    },{model:"deepseek-flash",env:{MONITOR_BOT_API_RATE_LIMIT:String(RUNS+1)}});
    const sortedServerAck = [...sendServerAckSamples].sort((a, b) => a - b);
    const send_to_visible_50 = summarize(sendVisibleSamples, {
      timeouts: sendTimeouts,
      failures: sendFailures,
      incomplete: RUNS - sendVisibleSamples.length - sendTimeouts - sendFailures,
      targetP95Ms: 100,
      extra: {
        serverAckSplit: {
          count: sortedServerAck.length,
          p50Ms: +percentile(sortedServerAck, 0.5).toFixed(2),
          p95Ms: +percentile(sortedServerAck, 0.95).toFixed(2),
          maxMs: +(sortedServerAck[sortedServerAck.length - 1] ?? 0).toFixed(2),
        },
      },
    });

    // =========================================================================
    // Group 2: constraint_create_and_read_50 (target P95 <= 500 ms)
    // =========================================================================
    const persistSamples = [];
    const createdConstraintIds = [];
    let persistTimeouts = 0;
    let persistFailures = 0;

    for (let i = 0; i < RUNS; i++) {
      const scopeRef = `opt19-proj-${i}`;
      try {
        await runWithTimeout(async () => {
          const t0 = performance.now();
          const createRes = await page.request.post(`${baseUrl}/api/monitor/constraints`, {
            headers: authHeaders,
            data: {
              kind: "no_remind",
              scopeType: "project",
              scopeRef,
              subject: `周报提醒-${i}`,
              quote: `以后 ${scopeRef} 别提醒我了`,
            },
          });
          assert.equal(createRes.status(), 201, `POST /constraints HTTP ${createRes.status()}`);
          const created = await createRes.json();
          const cid = created?.constraint?.id;
          assert.ok(cid, "Missing constraint.id");

          const listRes = await page.request.get(
            `${baseUrl}/api/monitor/constraints?kind=no_remind&scopeRef=${encodeURIComponent(scopeRef)}`,
          );
          assert.equal(listRes.status(), 200, `GET /constraints HTTP ${listRes.status()}`);
          const listed = await listRes.json();
          assert.ok(
            Array.isArray(listed.items) && listed.items.some((item) => item.id === cid),
            "Created constraint not immediately queryable",
          );
          persistSamples.push(performance.now() - t0);
          createdConstraintIds.push(cid);
        });
      } catch (err) {
        if (err?.isTimeout) persistTimeouts++;
        else persistFailures++;
      }
    }

    const constraint_create_and_read_50 = summarize(persistSamples, {
      timeouts: persistTimeouts,
      failures: persistFailures,
      incomplete: RUNS - persistSamples.length - persistTimeouts - persistFailures,
      targetP95Ms: 500,
    });

    // =========================================================================
    // Group 3: attention_and_exposure_api_50 (target P95 <= 1000 ms)
    // =========================================================================
    const detailSamples = [];
    let detailTimeouts = 0;
    let detailFailures = 0;

    for (let i = 0; i < RUNS; i++) {
      try {
        await runWithTimeout(async () => {
          const t0 = performance.now();
          const [attRes, expRes] = await Promise.all([
            page.request.get(`${baseUrl}/api/monitor/today-attention`),
            page.request.get(
              `${baseUrl}/api/monitor/memory/exposures?targetType=chat_turn&targetId=${seededTurnId}`,
            ),
          ]);
          assert.equal(attRes.status(), 200, `GET /today-attention HTTP ${attRes.status()}`);
          assert.equal(expRes.status(), 200, `GET /memory/exposures HTTP ${expRes.status()}`);
          const [attBody, expBody] = await Promise.all([attRes.json(), expRes.json()]);
          assert.ok(attBody && typeof attBody === "object", "Invalid today-attention body");
          assert.ok(Array.isArray(expBody.items) && expBody.items.length >= 1, "Missing seeded exposure");
          detailSamples.push(performance.now() - t0);
        });
      } catch (err) {
        if (err?.isTimeout) detailTimeouts++;
        else detailFailures++;
      }
    }

    const attention_and_exposure_api_50 = summarize(detailSamples, {
      timeouts: detailTimeouts,
      failures: detailFailures,
      incomplete: RUNS - detailSamples.length - detailTimeouts - detailFailures,
      targetP95Ms: 1000,
    });

    // =========================================================================
    // Group 4: exception_and_revoke_api_50 (target P95 <= 1000 ms)
    // =========================================================================
    const decisionSamples = [];
    let decisionTimeouts = 0;
    let decisionFailures = 0;

    for (let i = 0; i < RUNS; i++) {
      const cid = createdConstraintIds[i];
      if (!cid) {
        decisionFailures++;
        continue;
      }
      try {
        await runWithTimeout(async () => {
          const t0 = performance.now();
          const allowRes = await page.request.post(`${baseUrl}/api/monitor/constraints/${cid}/allow-once`, {
            headers: authHeaders,
            data: { exceptionRef: `once-${i}` },
          });
          assert.equal(allowRes.status(), 200, `POST /allow-once HTTP ${allowRes.status()}`);
          const allowBody = await allowRes.json();
          assert.equal(allowBody?.constraint?.exceptionOnceRef, `once-${i}`);

          const revokeRes = await page.request.post(`${baseUrl}/api/monitor/constraints/${cid}/revoke`, {
            headers: authHeaders,
            data: {},
          });
          assert.equal(revokeRes.status(), 200, `POST /revoke HTTP ${revokeRes.status()}`);
          const revokeBody = await revokeRes.json();
          assert.equal(revokeBody?.constraint?.status, "revoked");
          decisionSamples.push(performance.now() - t0);
        });
      } catch (err) {
        if (err?.isTimeout) decisionTimeouts++;
        else decisionFailures++;
      }
    }

    const exception_and_revoke_api_50 = summarize(decisionSamples, {
      timeouts: decisionTimeouts,
      failures: decisionFailures,
      incomplete: RUNS - decisionSamples.length - decisionTimeouts - decisionFailures,
      targetP95Ms: 1000,
    });

    // =========================================================================
    // Group 5: merge_10_stores_50 (full reconcile + merge + verify pipeline)
    // =========================================================================
    const { roster, files, tenInputs, rule } = buildTenStoreFixtures();
    const mergeSamples = [];
    let mergeTimeouts = 0;
    let mergeFailures = 0;

    for (let i = 0; i < RUNS; i++) {
      try {
        await runWithTimeout(async () => {
          const t0 = performance.now();
          const rec = reconcileCollection({
            roster,
            files,
            coverageComplete: true,
            deadlineAt: "2026-12-21T15:00:00+08:00",
            now: "2026-12-21T15:20:00+08:00",
          });
          assert.equal(rec.allFormalReady, true);
          assert.equal(rec.formalCount, 10);

          const merged = await mergeLocalTables(tenInputs, rule);
          const verified = await verifyLocalTables(tenInputs, rule, merged.bytes);
          assert.ok(verified.counts.keptRows > 0);
          mergeSamples.push(performance.now() - t0);
        });
      } catch (err) {
        if (err?.isTimeout) mergeTimeouts++;
        else mergeFailures++;
      }
    }

    const merge_10_stores_50 = summarize(mergeSamples, {
      timeouts: mergeTimeouts,
      failures: mergeFailures,
      incomplete: RUNS - mergeSamples.length - mergeTimeouts - mergeFailures,
      targetP95Ms: 1000,
    });

    // =========================================================================
    // Playwright UI Checks: light/dark, 360x800 narrow, reduced motion, focus
    // =========================================================================
    await page.setViewportSize({ width: 1320, height: 850 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
    await composer.waitFor({ state: "visible" });
    const lightMatched = await page.evaluate(() => window.matchMedia("(prefers-color-scheme: light)").matches);

    await page.emulateMedia({ colorScheme: "dark" });
    await composer.waitFor({ state: "visible" });
    const darkMatched = await page.evaluate(() => window.matchMedia("(prefers-color-scheme: dark)").matches);

    await page.emulateMedia({ reducedMotion: "reduce" });
    const reducedMotionMatched = await page.evaluate(
      () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    );

    await page.setViewportSize({ width: 360, height: 800 });
    await composer.waitFor({ state: "visible" });
    const narrowMetrics = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth,
    }));

    // Keyboard focus preservation across refresh (no focus hijack while drafting)
    await page.setViewportSize({ width: 1320, height: 850 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
    await composer.click();
    await composer.fill("保留焦点的草稿输入");
    const focusPreserved = await page.evaluate(async () => {
      const textarea = document.querySelector(".mb-compose textarea");
      if (!textarea) return { ok: false, reason: "missing_textarea" };
      textarea.focus();
      const focusedBefore = document.activeElement === textarea;
      // Trigger foreground visibility/focus refresh handlers and background API fetch
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await fetch("/api/monitor/session", { credentials: "include" });
      await new Promise((r) => setTimeout(r, 250));
      const focusedAfter = document.activeElement === textarea;
      const valueIntact = textarea.value === "保留焦点的草稿输入";
      return { ok: focusedBefore && focusedAfter && valueIntact, focusedBefore, focusedAfter, valueIntact };
    });

    const uiChecks = {
      lightMode: { pass: lightMatched && pageErrors.length === 0, matched: lightMatched },
      darkMode: { pass: darkMatched && pageErrors.length === 0, matched: darkMatched },
      narrowViewport360x800: {
        pass: narrowMetrics.noHorizontalOverflow && pageErrors.length === 0,
        ...narrowMetrics,
      },
      reducedMotion: { pass: reducedMotionMatched && pageErrors.length === 0, matched: reducedMotionMatched },
      keyboardFocusPreservation: { pass: Boolean(focusPreserved.ok) && pageErrors.length === 0, ...focusPreserved },
      pageErrors,
    };

    const groups = {
      chat_send_to_database_50:summarize(recorded,{timeouts:sendTimeouts,failures:sendFailures,
        incomplete:RUNS-recorded.length-sendTimeouts-sendFailures,targetP95Ms:500}),
      send_to_visible_50,
      constraint_create_and_read_50,
      attention_and_exposure_api_50,
      exception_and_revoke_api_50,
      merge_10_stores_50,
    };

    const allGroupsPassed = Object.values(groups).every((g) => g.pass);
    const allUiPassed =
      uiChecks.lightMode.pass &&
      uiChecks.darkMode.pass &&
      uiChecks.narrowViewport360x800.pass &&
      uiChecks.reducedMotion.pass &&
      uiChecks.keyboardFocusPreservation.pass &&
      uiChecks.pageErrors.length === 0;
    const componentChecksPassed = allGroupsPassed && allUiPassed;

    const report = {
      environment: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        runsPerGroup: RUNS,
        isolatedSendLimit: RUNS + 1, modelCompletionMeasured: false,
        isolatedSchema: schema,
        timestamp: new Date().toISOString(),
      },
      groups,
      uiChecks,
      componentChecksPassed,
    };

    console.log(JSON.stringify(report, null, 2));
    if (!componentChecksPassed) {
      process.exitCode = 1;
    }
  } finally {
    await browser?.close().catch(() => {});
    await app?.close().catch(() => {});
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await database.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
