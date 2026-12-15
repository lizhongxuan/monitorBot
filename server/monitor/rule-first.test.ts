// PA-12 rule first, model on demand. Verifies existing behaviour first; gaps are marked.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MONITOR_JOB_KINDS, pollCollector, processJob, runJobLoop } from "../worker.ts";
import type { AppConfig } from "../config.ts";
import type { OpenMausBotAdapter } from "./adapters/openmausbot/index.ts";
import { MODEL_JOB_KINDS, SOURCE_EVENT_MODEL } from "./model-budget.ts";
import { hasB2Database, openB2Fixture, type B2Fixture } from "./b2-test-fixture.ts";
import {
  claimJobs, completeJob, createCollectorWithVersion, createRuleWithVersion, enqueueJob,
  reviewCollectorVersion, reviewRuleVersion, setCollectorAction, setRuleAction, upsertCapability,
  type StoredJob,
} from "./store/index.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Counts every model call; a slow model is simulated by delaying the reply. */
function fakeBot(delayMs = 0) {
  const calls: string[] = [];
  const adapter = {
    async submit(input: { message: string }) {
      calls.push(input.message);
      if (delayMs) await sleep(delayMs);
      return { status: "completed", thread: "thread-b2-fake", reply: "{}" };
    },
    async inspect() { return { status: "unknown", reason: "fake" }; },
  } as unknown as OpenMausBotAdapter;
  return { adapter, calls };
}

const config = (extra: Partial<AppConfig> = {}) => ({
  nodeEnv: "production", localFixtureAuth: false, botApiRateLimit: 1_000, botApiRateWindowMs: 60_000,
  openMausBotBotId: "fake-bot", openMausBotBaseUrl: "http://127.0.0.1:9", ...extra,
}) as unknown as AppConfig;

(hasB2Database ? describe : describe.skip)("PA-12 rule first and model budget", () => {
  let f: B2Fixture;
  let collectorId: string;
  const capabilityId = randomUUID();
  const counts = async () => (await f.database.transaction(f.scope, (tx) => tx.query<{
    sources: number; evaluateJobs: number; verdicts: number;
  }>(`SELECT (SELECT count(*)::int FROM source_events WHERE source_id=$1) AS sources,
             (SELECT count(*)::int FROM jobs WHERE kind='source.event.evaluate') AS "evaluateJobs",
             (SELECT count(*)::int FROM verdicts) AS verdicts`, [capabilityId]))).rows[0]!;

  async function drain(kinds: string[], adapter: OpenMausBotAdapter | undefined, cfg = config()) {
    let handled = 0;
    for (;;) {
      const [job] = await f.database.transaction(f.scope, (tx) => claimJobs(tx, { workerId: "b2-test", limit: 1, leaseMs: 30_000, kinds }));
      if (!job) return handled;
      await processJob(f.database, f.scope, job, f.pool, cfg, adapter);
      handled += 1;
    }
  }

  async function scenario(label: string, capabilityId = randomUUID()) {
    const collectorId = await f.database.transaction(f.scope, async (tx) => {
      await upsertCapability(tx, {
        id: capabilityId, name: "Local build results " + label, businessDomain: "local tests", objectType: "build",
        sourceType: "DATA_SOURCE", sourceRef: "fixture://" + label, scope: { project: "pa12" },
        freshnessSeconds: 86_400, status: "ACTIVE",
      });
      const collector = await createCollectorWithVersion(tx, {
        id: randomUUID(), name: "Build collector", sourceType: "DATA_SOURCE",
        content: { version: 1, cadenceSeconds: 300, definition: { capabilityId, objectType: "build", sampleEvents: [
          ...Array.from({ length: 5 }, (_, i) => ({ sourceEventId: `build-${i}`, objectType: "build", objectRef: `build-${i}`, passed: i % 2 === 0 })),
          // The one record the rule cannot decide: the field is missing.
          { sourceEventId: "build-missing", objectType: "build", objectRef: "build-missing", note: "runner lost" },
        ] } },
      });
      const id = String(collector.id);
      await reviewCollectorVersion(tx, { collectorId: id, version: 1, decision: "approve", comment: "pa12" });
      await setCollectorAction(tx, { collectorId: id, expectedCurrentVersion: 1, action: "activate" });
      const rule = await createRuleWithVersion(tx, {
        id: randomUUID(), name: "Build must pass", summary: "pa12",
        content: { version: 1, severity: "HIGH", definition: { capabilityId, objectType: "build", defaultOutcome: "UNKNOWN", checks: [
          { id: "failed", field: "passed", operator: "equals", value: false, outcome: "RISK", reason: "构建失败" },
          { id: "ok", field: "passed", operator: "equals", value: true, outcome: "PASS", reason: "构建通过" },
        ] } },
      });
      await reviewRuleVersion(tx, { ruleId: String(rule.id), version: 1, decision: "approve", comment: label });
      await setRuleAction(tx, { ruleId: String(rule.id), expectedCurrentVersion: 1, action: "activate" });
      return id;
    });
    return { collectorId, capabilityId };
  }

  beforeAll(async () => {
    f = await openB2Fixture("pa12");
    ({ collectorId } = await scenario("pa12", capabilityId));
  });
  afterAll(async () => { await f?.close(); });

  it("verify: 100 unchanged polls add no source event, no evaluation job and no model call", async () => {
    const job = { id: randomUUID(), payload: { collectorId } } as unknown as StoredJob;
    const first = await pollCollector(f.database, f.scope, job);
    expect(first, JSON.stringify(first)).toMatchObject({ status: "DONE", emitted: 6 });
    const before = await counts();
    const bot = fakeBot();
    for (let i = 0; i < 100; i += 1) {
      expect(await pollCollector(f.database, f.scope, job)).toMatchObject({ status: "DONE", emitted: 0 });
    }
    // Replays never reach the evaluation queue, so the configured Bot cannot be called.
    expect(await counts()).toEqual(before);
    expect(before).toMatchObject({ sources: 6, evaluateJobs: 6 });
    expect(bot.calls).toHaveLength(0);
  });

  it("fixed: rules decide what they can; only the undecidable record reaches the model", async () => {
    const bot = fakeBot();
    // The monitoring loop decides five records and moves one to the model loop without calling it.
    expect(await drain(["source.event.evaluate"], bot.adapter)).toBe(6);
    expect(bot.calls).toHaveLength(0);
    const moved = (await f.database.transaction(f.scope, (tx) => tx.query<{ kind: string; reasons: string[] }>(
      `SELECT kind, payload->'modelReasons' AS reasons FROM jobs WHERE kind=$1`, [SOURCE_EVENT_MODEL]))).rows;
    expect(moved).toEqual([{ kind: SOURCE_EVENT_MODEL, reasons: [expect.stringContaining("无法判定")] }]);
    expect(await drain([...MODEL_JOB_KINDS], bot.adapter)).toBeGreaterThanOrEqual(1);
    expect(bot.calls).toHaveLength(1);
    const outcomes = (await f.database.transaction(f.scope, (tx) => tx.query<{ outcome: string; model: string; n: number }>(
      `SELECT v.outcome, v.model_id AS model, count(*)::int AS n FROM verdicts v JOIN monitor_events e ON e.id=v.event_id
         JOIN source_events s ON s.id=e.source_event_id WHERE s.source_id=$1 GROUP BY 1,2 ORDER BY 1,2`, [capabilityId]))).rows;
    expect(outcomes).toEqual([
      { outcome: "PASS", model: "deterministic-rule-evaluator", n: 3 },
      { outcome: "RISK", model: "deterministic-rule-evaluator", n: 2 },
      { outcome: "UNKNOWN", model: "openmausbot:fake-bot", n: 1 },
    ]);
  });

  it("fixed: each model call is recorded with its reason, size and limit", async () => {
    const rows = (await f.database.transaction(f.scope, (tx) => tx.query<Record<string, unknown>>(
      `SELECT purpose, reason, prompt_chars AS "promptChars", reply_chars AS "replyChars", outcome, limits
         FROM monitor_model_calls`))).rows;
    expect(rows).toEqual([{
      purpose: "source.event.judgment", reason: expect.stringContaining("无法判定"), promptChars: expect.any(Number),
      replyChars: 2, outcome: "COMPLETED", limits: expect.objectContaining({ rateLimit: 1_000, rateWindowMs: 60_000, maxMessageChars: 20_000 }),
    }]);
    expect(Number(rows[0]!.promptChars)).toBeGreaterThan(0);
  });

  it("fixed: without a Bot, a production worker still runs deterministic rules", async () => {
    const second = await scenario("pa12-nobot");
    const job = { id: randomUUID(), payload: { collectorId: second.collectorId } } as unknown as StoredJob;
    await pollCollector(f.database, f.scope, job);
    await drain([...MONITOR_JOB_KINDS], undefined);
    const rows = (await f.database.transaction(f.scope, (tx) => tx.query<{ outcome: string; n: number }>(
      `SELECT v.outcome, count(*)::int AS n FROM verdicts v JOIN monitor_events e ON e.id=v.event_id
         JOIN source_events s ON s.id=e.source_event_id WHERE s.source_id=$1 GROUP BY 1 ORDER BY 1`, [second.capabilityId]))).rows;
    // The undecidable record stays UNKNOWN instead of waiting for a Bot that is not there.
    expect(rows).toEqual([{ outcome: "PASS", n: 3 }, { outcome: "RISK", n: 2 }, { outcome: "UNKNOWN", n: 1 }]);
  });

  it("fixed: a slow model no longer holds up due notifications", async () => {
    expect(MONITOR_JOB_KINDS.filter((kind) => (MODEL_JOB_KINDS as readonly string[]).includes(kind))).toEqual([]);
    let stopping = false;
    let notifiedAt = 0;
    let modelStarted = 0;
    const started = Date.now();
    await f.database.transaction(f.scope, async (tx) => {
      await tx.query("UPDATE jobs SET status='DONE' WHERE status IN ('QUEUED','RUNNING')");
      await enqueueJob(tx, { id: randomUUID(), kind: "source.event.bot_submit", aggregateType: "test", dedupeKey: "slow-model:" + started, priority: 10 });
      await enqueueJob(tx, { id: randomUUID(), kind: "notification.deliver", aggregateType: "test", dedupeKey: "due-notice:" + started, priority: 2 });
    });
    const handle = async (scope: typeof f.scope, job: StoredJob) => {
      if (job.kind === "notification.deliver") notifiedAt = Date.now();
      else { modelStarted ||= Date.now(); await sleep(3_000); }
      await f.database.transaction(scope, (tx) => completeJob(tx, { jobId: job.id, leaseToken: job.lease_token! }));
    };
    // The same two loops run() starts for monitoring and for the model.
    const loops = [MONITOR_JOB_KINDS, MODEL_JOB_KINDS].map((kinds, i) => runJobLoop({
      database: f.database, scopes: [f.scope], schedulerKey: `pa12-${i}-${started}`, kinds, handle,
      idleMs: 20, leaseMs: 10_000, stopped: () => stopping,
    }));
    while ((!notifiedAt || !modelStarted) && Date.now() - started < 5_000) await sleep(20);
    stopping = true;
    await Promise.all(loops);
    expect(modelStarted).toBeGreaterThan(0);
    expect(notifiedAt - started).toBeLessThan(1_500);
  }, 15_000);
});
