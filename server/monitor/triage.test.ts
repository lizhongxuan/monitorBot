// D2 规则先判，例外再派子 Bot (roles plan): rules decide first; only a rule's UNKNOWN goes to a 细查 sub-Bot, at most
// MONITOR_TRIAGE_PER_RULE_DAY per rule per day, a correlated event once; RISK alerts, PASS is only recorded, UNKNOWN
// goes to the owner (要你看) and the owner's answer is written as the event's verdict.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { pollCollector, processJob } from "../worker.ts";
import type { AppConfig } from "../config.ts";
import { hasB2Database, openB2Fixture, type B2Fixture } from "./b2-test-fixture.ts";
import { decideTriage, listTriage, openInvestigation, readVerdict, sweepInvestigations, triageBrief, triagePerRuleDay, VERDICT_FILE } from "./investigations.ts";
import { SOURCE_EVENT_MODEL } from "./model-budget.ts";
import { listReminders } from "./local-reminders.ts";
import { pendingDecisions } from "./notice-reminders.ts";
import {
  claimJobs, createCollectorWithVersion, createRuleWithVersion, enqueueJob, reviewCollectorVersion, reviewRuleVersion,
  setCollectorAction, setRuleAction, upsertCapability, type StoredJob,
} from "./store/index.ts";

describe("D2 limits and verdict files", () => {
  it("MONITOR_TRIAGE_PER_RULE_DAY defaults to 5 and only takes 0-20", () => {
    expect(triagePerRuleDay({})).toBe(5);
    expect(triagePerRuleDay({ MONITOR_TRIAGE_PER_RULE_DAY: "0" })).toBe(0);
    expect(triagePerRuleDay({ MONITOR_TRIAGE_PER_RULE_DAY: "20" })).toBe(20);
    for (const bad of ["21", "-1", "2.5", "x"]) expect(() => triagePerRuleDay({ MONITOR_TRIAGE_PER_RULE_DAY: bad })).toThrow(/0 to 20/);
  });
  it("the brief asks for RISK / PASS / UNKNOWN with evidence from a 细查 sub-Bot, and never leaves the alert to moni", () => {
    const b = triageBrief({ objectRef: "build-9", objectType: "build", reasons: ["字段 passed 缺失"], payload: { note: "x" } });
    expect(b).toContain("capability: triage");
    expect(b).toContain('"verdict":"RISK"、"PASS" 或 "UNKNOWN"');
    expect(b).toContain("主人会马上收到提醒");
    expect(b).not.toMatch(/由 moni 决定/);
  });
  it("reads RISK, PASS, UNKNOWN and the old FALSE_ALARM; anything else is no verdict", async () => {
    const ws = await mkdtemp(join(tmpdir(), "triage-verdict-"));
    try {
      const put = (v: unknown) => writeFile(join(ws, VERDICT_FILE), JSON.stringify(v));
      await put({ verdict: "UNKNOWN", reason: "报告停在 09:10", evidence: ["找了测试目录", "", 3, "构建记录里没有新报告"] });
      expect(await readVerdict(ws)).toEqual({ verdict: "UNKNOWN", reason: "报告停在 09:10", evidence: ["找了测试目录", "构建记录里没有新报告"] });
      await put({ verdict: "FALSE_ALARM", reason: "测试数据" });
      expect(await readVerdict(ws)).toMatchObject({ verdict: "UNKNOWN",evidence:[] });
      await put({ verdict: "RISK", reason: "怀疑缺陷", evidence: [] });
      expect(await readVerdict(ws)).toMatchObject({ verdict: "UNKNOWN",evidence:[] });
      await put({ verdict: "FALSE_ALARM", reason: "测试数据",evidence:["当前构建报告"] });
      expect(await readVerdict(ws)).toMatchObject({ verdict: "PASS" });
      await put({ verdict: "MAYBE", reason: "?" });
      expect(await readVerdict(ws)).toBeUndefined();
      await put({ verdict: "RISK", reason: " " });
      expect(await readVerdict(ws)).toBeUndefined();
    } finally { await rm(ws, { recursive: true, force: true }); }
  });
});

(hasB2Database ? describe : describe.skip)("D2 on the local database", () => {
  let f: B2Fixture;
  let collectorId: string;
  let ruleId: string;
  let ruleVersionId: string;
  const capabilityId = randomUUID();
  const origin = "http://127.0.0.1:9";
  const config = { nodeEnv: "production", localFixtureAuth: false, botApiRateLimit: 1_000, botApiRateWindowMs: 60_000,
    managedRoot: "/tmp/d2-managed-not-used", localTaskOrigin: origin } as unknown as AppConfig;
  const q = async <T extends object>(sql: string, args: unknown[] = []) => (await f.database.transaction(f.scope, tx => tx.query<T>(sql, args))).rows;
  async function drain(kinds: string[]) {
    for (;;) {
      const [job] = await f.database.transaction(f.scope, (tx) => claimJobs(tx, { workerId: "d2-test", limit: 1, leaseMs: 30_000, kinds }));
      if (!job) return;
      await processJob(f.database, f.scope, job, f.pool, config, undefined);
    }
  }
  /** A new record like `fromRef`'s, about `newRef`, with its deferred model job (as the worker queues it). */
  async function copyRecord(fromRef: string, newRef: string) {
    const [first] = await q<{ id: string }>("SELECT id FROM source_events WHERE source_id=$1 AND source_event_id=$2", [capabilityId, fromRef]);
    const sourceEventId = randomUUID();
    await f.adminPool.query(`INSERT INTO source_events SELECT (jsonb_populate_record(NULL::source_events, to_jsonb(s) || jsonb_build_object('id', $2::uuid,
        'source_event_id', $3::text, 'payload', s.payload || jsonb_build_object('sourceEventId', $3::text, 'objectRef', $4::text)))).* FROM source_events s WHERE s.id=$1`,
      [first!.id, sourceEventId, newRef + "-src", newRef]);
    const [earlier] = await q<{ payload: Record<string, unknown> }>(`SELECT payload FROM jobs WHERE kind=$1 AND payload->>'sourceEventId'=$2
      ORDER BY created_at LIMIT 1`, [SOURCE_EVENT_MODEL, first!.id]);
    const { investigated: _none, ...payload } = earlier!.payload;
    const job = randomUUID();
    await f.database.transaction(f.scope, tx => enqueueJob(tx, { id: job, kind: SOURCE_EVENT_MODEL, aggregateType: "source_event", aggregateId: sourceEventId,
      payload: { ...payload, sourceEventId, objectRef: newRef } }));
    return { sourceEventId, job };
  }
  const verdictOf = (ref: string) => q<{ outcome: string; reason: string; model: string }>(`SELECT v.outcome, v.reason, v.model_id AS model FROM verdicts v
    JOIN monitor_events e ON e.id=v.event_id WHERE e.object_ref=$1 ORDER BY v.created_at DESC LIMIT 1`, [ref]);

  beforeAll(async () => {
    vi.stubEnv("MONITOR_TRIAGE_PER_RULE_DAY", "2");
    f = await openB2Fixture("d2triage");
    // The owner's main Bot plans the triage tasks (investigations.ts picks the member that has one).
    const bot = "main-" + randomUUID().slice(0, 8);
    await q(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile) VALUES ($1,$2,$3,$4,$5,$6)`,
      [f.scope.organizationId, f.scope.projectId, f.scope.userId, origin, bot, JSON.stringify({ id: bot, name: "moni", instanceId: "local", model: "demo", intensity: "" })]);
    await f.database.transaction(f.scope, async (tx) => {
      await upsertCapability(tx, { id: capabilityId, name: "Local builds d2", businessDomain: "local tests", objectType: "build",
        sourceType: "DATA_SOURCE", sourceRef: "fixture://d2", scope: { project: "d2" }, freshnessSeconds: 86_400, status: "ACTIVE" });
      const collector = await createCollectorWithVersion(tx, { id: randomUUID(), name: "Build collector d2", sourceType: "DATA_SOURCE",
        content: { version: 1, cadenceSeconds: 300, definition: { capabilityId, objectType: "build", sampleEvents: [
          { sourceEventId: "build-risk", objectType: "build", objectRef: "build-risk", passed: false },
          { sourceEventId: "build-ok", objectType: "build", objectRef: "build-ok", passed: true },
          // Three records the rule cannot decide (the field is missing).
          ...["build-x1", "build-x2", "build-x3"].map((ref) => ({ sourceEventId: ref, objectType: "build", objectRef: ref, note: "runner lost" })),
        ] } } });
      collectorId = String(collector.id);
      await reviewCollectorVersion(tx, { collectorId, version: 1, decision: "approve", comment: "d2" });
      await setCollectorAction(tx, { collectorId, expectedCurrentVersion: 1, action: "activate" });
      const rule = await createRuleWithVersion(tx, { id: randomUUID(), name: "构建必须通过", summary: "d2",
        content: { version: 1, severity: "HIGH", definition: { capabilityId, objectType: "build", defaultOutcome: "UNKNOWN", checks: [
          { id: "failed", field: "passed", operator: "equals", value: false, outcome: "RISK", reason: "构建失败" },
          { id: "ok", field: "passed", operator: "equals", value: true, outcome: "PASS", reason: "构建通过" },
        ] } } });
      ruleId = String(rule.id);
      await reviewRuleVersion(tx, { ruleId, version: 1, decision: "approve", comment: "d2" });
      await setRuleAction(tx, { ruleId, expectedCurrentVersion: 1, action: "activate" });
    });
    ruleVersionId = (await q<{ id: string }>("SELECT id FROM rule_versions WHERE rule_id=$1 AND version=1", [ruleId]))[0]!.id;
  }, 60_000);
  afterAll(async () => { vi.unstubAllEnvs(); await f?.close(); });

  it("RISK alerts by rule with no triage; UNKNOWN opens a triage task; past the day's limit the owner is told once and the rest go to 异常", async () => {
    await pollCollector(f.database, f.scope, { id: randomUUID(), payload: { collectorId } } as unknown as StoredJob);
    await drain(["source.event.evaluate", SOURCE_EVENT_MODEL]);
    // The rule's own RISK never waits for (or goes to) a triage.
    expect(await verdictOf("build-risk")).toEqual([expect.objectContaining({ outcome: "RISK", model: "deterministic-rule-evaluator" })]);
    const triages = await q<{ object_ref: string; title: string; spec: string; events: number }>(`SELECT i.object_ref, t.title, r.spec,
        cardinality(i.source_event_ids) AS events FROM monitor_event_investigations i
      JOIN monitor_tasks t ON t.id=i.task_id JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=1 WHERE i.rule_id=$1 ORDER BY i.object_ref`, [ruleId]);
    // Retest P2-V2 (release): the rule's three undecidable records fold into one triage (one task judges the pattern).
    // Simultaneously queued samples can be claimed in any order. The first one names the shared investigation.
    expect(triages).toHaveLength(1);
    expect(triages[0]!.object_ref).toMatch(/^build-x[123]$/);
    expect(triages[0]).toMatchObject({title: "细查：" + triages[0]!.object_ref, events: 3});
    expect(triages[0]!.spec).toContain("规则为什么判不了");
    expect(triages[0]!.spec).toContain("同一批的其他对象、上一次的数值都不能代替当前证据");
    // Limit 2 a day: after the window, a second triage opens; a third is past the limit, told once, and goes to 异常.
    const held = async () => { const id = randomUUID(); await f.database.transaction(f.scope, tx => enqueueJob(tx, { id, kind: "d2.test.held", aggregateType: "source_event", aggregateId: id, payload: {} })); return id; };
    const closeWindows = () => q("UPDATE monitor_event_investigations SET window_until=clock_timestamp() WHERE rule_id=$1", [ruleId]);
    const open = async (ref: string) => openInvestigation(f.database, f.scope, { origin, job: { id: await held() }, sourceEventId: randomUUID(), objectRef: ref,
      objectType: "build", ruleVersionIds: [ruleVersionId], reasons: ["passed 缺失"] });
    await closeWindows();
    expect(await open("build-x9")).toEqual(expect.any(String));
    await closeWindows();
    expect(await open("build-x10")).toBeUndefined();
    const limited = await q<{ title: string; body: string }>(`SELECT title, body FROM monitor_reminders WHERE kind='NOTICE' AND notice_event='TRIAGE_LIMIT'`);
    expect(limited).toEqual([{ title: "规则「构建必须通过」今天细查次数用完了，要你看", body: expect.stringContaining("今天细查了 2 次，每条规则每天最多 2 次") }]);
    const reminders = await f.database.transaction(f.scope, tx => listReminders(tx));
    expect(reminders.items.find(item => item.title === limited[0]!.title)?.reviewRequired).toBe(true);
    // Told once a day: another limited triage adds no second line.
    expect(await open("build-x11")).toBeUndefined();
    expect(await q(`SELECT 1 FROM monitor_reminders WHERE notice_event='TRIAGE_LIMIT'`)).toHaveLength(1);
    // The tasks are triage tasks: the sub-session list shows them as one 细查记录.
    const listed = await q<{ triage: boolean }>(`SELECT EXISTS (SELECT 1 FROM monitor_event_investigations i WHERE i.task_id=t.id) AS triage
      FROM monitor_tasks t WHERE t.title LIKE '细查：%'`);
    expect(listed.every(r => r.triage)).toBe(true);
  }, 60_000);

  it("a sub-Bot's RISK alerts, its UNKNOWN goes to the owner (要你看); the owner's 算正常 takes it out of 等你决定", async () => {
    // The folded triage (build-x1..x3) and a new record of another object (build-x5), triaged on its own.
    const five = await copyRecord("build-x2", "build-x5");
    const fiveId = await openInvestigation(f.database, f.scope, { origin, job: { id: five.job }, sourceEventId: five.sourceEventId, objectRef: "build-x5",
      objectType: "build", ruleVersionIds: [ruleVersionId], reasons: ["passed 缺失"], limit: 10 });
    const folded = (await q<{ id: string; object_ref: string; task_id: string }>(`SELECT id, object_ref, task_id FROM monitor_event_investigations
      WHERE rule_id=$1 AND cardinality(source_event_ids)=3`, [ruleId]))[0]!;
    const fiveRow = (await q<{ id: string; object_ref: string; task_id: string }>("SELECT id, object_ref, task_id FROM monitor_event_investigations WHERE id=$1", [fiveId]))[0]!;
    const rows = [folded, fiveRow];
    const ws: string[] = [];
    try {
      for (const [r, v] of [[rows[0]!, { verdict: "RISK", reason: "同一台没登记的设备 10 分钟内认证失败 6 次", evidence: ["登录日志 10:15–10:35"] }],
        [rows[1]!, { verdict: "UNKNOWN", reason: "最新测试报告停在 09:10，找不到新的" }]] as const) {
        const dir = await mkdtemp(join(tmpdir(), "d2-ws-"));
        ws.push(dir);
        await writeFile(join(dir, VERDICT_FILE), JSON.stringify(v));
        await q("UPDATE monitor_tasks SET status='DONE', workspace_path=$2 WHERE id=$1", [r.task_id, dir]);
      }
      expect(await f.database.transaction(f.scope, tx => sweepInvestigations(tx))).toEqual({ decided: 2, fellBack: 0 });
      await drain([SOURCE_EVENT_MODEL]);
      // A coalesced task has seen one record, so it may only decide that record.
      for (const ref of ["build-x1", "build-x2", "build-x3"])
        expect((await verdictOf(ref))[0], ref).toMatchObject(ref===folded.object_ref
          ? {outcome:"RISK",reason:expect.stringMatching(/^细查子 Bot：确认异常。同一台没登记的设备.*证据：登录日志/)}
          : {outcome:"UNKNOWN"});
      expect((await verdictOf("build-x5"))[0]).toMatchObject({ outcome: "UNKNOWN", reason: expect.stringMatching(/^细查子 Bot：还是判不了。/) });
      // RISK: the rule's alert (a notification to the owner); UNKNOWN: one line at once and the 要你看 card.
      expect(await q(`SELECT 1 FROM notifications n JOIN tickets t ON t.id=n.ticket_id JOIN monitor_events e ON e.id=t.event_id WHERE e.object_ref='build-x1'`))
        .not.toHaveLength(0);
      expect(await q<{ title: string }>(`SELECT title FROM monitor_reminders WHERE notice_event='TRIAGE_UNKNOWN'`))
        .toEqual([]);
      expect(await q("SELECT 1 FROM notifications n JOIN tickets t ON t.id=n.ticket_id JOIN monitor_events e ON e.id=t.event_id WHERE e.object_ref='build-x5'")).toHaveLength(1);
      // The conclusion is the sub-Bot's report (data, not the task's verdict).
      expect(await q<{ summary: string }>("SELECT summary FROM monitor_task_reports WHERE task_id=$1", [rows[0]!.task_id]))
        .toEqual([{ summary: expect.stringContaining("细查结论：RISK") }]);
      const record = await f.database.transaction(f.scope, tx => listTriage(tx));
      expect(record.title).toBe("核查助手 · 细查记录");
      const unknown = record.items.find(i => i.objectRef === "build-x5")!;
      expect(unknown).toMatchObject({ verdict: "UNKNOWN", ownerChoice: null, eventIds: [expect.any(String)] });
      const before = await f.database.transaction(f.scope, tx => pendingDecisions(tx));
      await f.database.transaction(f.scope, tx => decideTriage(tx, unknown.id, "pass"));
      expect((await verdictOf("build-x5"))[0]).toMatchObject({ outcome: "PASS", model: "owner" });
      expect((await f.database.transaction(f.scope, tx => pendingDecisions(tx))).anomalies).toBe(before.anomalies - 1);
      // Answered once; a decided triage (RISK) is not the owner's to answer.
      await expect(f.database.transaction(f.scope, tx => decideTriage(tx, unknown.id, "risk"))).rejects.toMatchObject({ statusCode: 409 });
      await expect(f.database.transaction(f.scope, tx => decideTriage(tx, rows[0]!.id, "pass"))).rejects.toMatchObject({ statusCode: 409 });
    } finally { for (const d of ws) await rm(d, { recursive: true, force: true }); }
  }, 60_000);

  it("D1 不报: a sub-Bot's PASS is only recorded (no line, no sound, no channel), and no owner decision is created", async () => {
    // A channel is on, so anything told would be queued for it.
    await q(`INSERT INTO monitor_plugins (organization_id,project_id,user_id,id,kind,name,version,manifest,manifest_hash,status,installed_by)
      VALUES ($1,$2,$3,'d2ch','channel','测试渠道',1,'{}'::jsonb,repeat('a',64),'ACTIVE','owner')`, [f.scope.organizationId, f.scope.projectId, f.scope.userId]);
    // build-x3 went past the day's limit and sits in 异常. A new record of the same object comes in and is
    // triaged (the earlier one never was): its deferred model job is held for the triage, as the worker does.
    const [first] = await q<{ id: string }>("SELECT id FROM source_events WHERE source_id=$1 AND source_event_id='build-x3'", [capabilityId]);
    const again = randomUUID();
    await f.adminPool.query(`INSERT INTO source_events SELECT (jsonb_populate_record(NULL::source_events, to_jsonb(s) || jsonb_build_object('id', $2::uuid,
        'source_event_id', 'build-x3-again', 'payload', s.payload || '{"sourceEventId":"build-x3-again"}'::jsonb))).* FROM source_events s WHERE s.id=$1`, [first!.id, again]);
    const source = { id: again };
    const [earlier] = await q<{ payload: Record<string, unknown> }>(`SELECT payload FROM jobs WHERE kind=$1 AND payload->>'sourceEventId'=$2
      ORDER BY created_at LIMIT 1`, [SOURCE_EVENT_MODEL, first!.id]);
    const { investigated: _none, ...payload } = earlier!.payload;
    const job = randomUUID();
    await f.database.transaction(f.scope, tx => enqueueJob(tx, { id: job, kind: SOURCE_EVENT_MODEL, aggregateType: "source_event", aggregateId: again,
      payload: { ...payload, sourceEventId: again } }));
    const id = await openInvestigation(f.database, f.scope, { origin, job: { id: job }, sourceEventId: source!.id, objectRef: "build-x3", objectType: "build",
      ruleVersionIds: [ruleVersionId], reasons: ["passed 缺失"], limit: 10 });
    expect(id).toEqual(expect.any(String));
    const [row] = await q<{ task_id: string }>("SELECT task_id FROM monitor_event_investigations WHERE id=$1", [id]);
    const dir = await mkdtemp(join(tmpdir(), "d2-pass-"));
    try {
      await writeFile(join(dir, VERDICT_FILE), JSON.stringify({ verdict: "PASS", reason: "runner lost 是演练数据，构建其实通过了",evidence:["build-x3-again 对应构建日志"] }));
      await q("UPDATE monitor_tasks SET status='DONE', workspace_path=$2 WHERE id=$1", [row!.task_id, dir]);
      const before = await f.database.transaction(f.scope, tx => pendingDecisions(tx));
      const lines = (await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_reminders"))[0]!.n;
      expect(await f.database.transaction(f.scope, tx => sweepInvestigations(tx))).toEqual({ decided: 1, fellBack: 0 });
      await drain([SOURCE_EVENT_MODEL]);
      expect((await verdictOf("build-x3"))[0]).toMatchObject({ outcome: "PASS", reason: expect.stringMatching(/^细查子 Bot：本次未见异常。/) });
      // Only recorded: no reminder of any kind, nothing for the channel, one audit row and its section in 细查记录.
      expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_reminders"))[0]!.n).toBe(lines);
      expect(await q("SELECT 1 FROM monitor_channel_sends WHERE plugin_id='d2ch'")).toEqual([]);
      expect(await q("SELECT 1 FROM audit_log WHERE action='event.investigation.pass' AND details->>'investigation'=$1", [id])).toHaveLength(1);
      expect(await q("SELECT 1 FROM audit_log WHERE action='notice.silent' AND details->>'event'='TRIAGE_PASS' AND details->>'version'=$1", [id])).toHaveLength(1);
      expect((await f.database.transaction(f.scope, tx => listTriage(tx))).items.find(i => i.id === id)).toMatchObject({ verdict: "PASS" });
      // The fallback notification alone never asked the owner to decide.
      const after = await f.database.transaction(f.scope, tx => pendingDecisions(tx));
      expect(after.anomalies).toBe(before.anomalies);
      expect(after.total).toBe(before.total);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 60_000);

  it("硬规则: a sub-Bot's PASS never turns the rule's RISK into PASS", async () => {
    const [source] = await q<{ id: string }>("SELECT id FROM source_events WHERE source_id=$1 AND source_event_id='build-risk'", [capabilityId]);
    const job = randomUUID();
    await f.database.transaction(f.scope, tx => enqueueJob(tx, { id: job, kind: SOURCE_EVENT_MODEL, aggregateType: "source_event", aggregateId: source!.id,
      payload: { sourceEventId: source!.id, sourceId: capabilityId, objectType: "build", objectRef: "build-risk",
        investigated: { outcome: "PASS", ruleVersionId, reason: "细查子 Bot：本次未见异常。" } } }));
    await drain([SOURCE_EVENT_MODEL]);
    expect((await verdictOf("build-risk"))[0]).toMatchObject({ outcome: "RISK", reason: "构建失败" });
  });

  it("a later record of the same object cannot reuse an earlier RISK without independent evidence", async () => {
    const job = randomUUID();
    await f.database.transaction(f.scope, tx => enqueueJob(tx, { id: job, kind: "d2.test.held", aggregateType: "source_event", aggregateId: job, payload: {} }));
    const before = (await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_event_investigations WHERE rule_id=$1", [ruleId]))[0]!.n;
    expect(await openInvestigation(f.database, f.scope, { origin, job: { id: job }, sourceEventId: randomUUID(), objectRef: "build-x1", objectType: "build",
      ruleVersionIds: [ruleVersionId], reasons: ["passed 缺失"] })).toBeUndefined();
    expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_event_investigations WHERE rule_id=$1", [ruleId]))[0]!.n).toBe(before);
    expect((await q<{ payload: { investigated?: { outcome: string; reason: string } } }>("SELECT payload FROM jobs WHERE id=$1", [job]))[0]!.payload.investigated)
      .toBeUndefined();
  });

  it("roles review P2-3: two objects of one rule at once open one triage past the limit's last slot; the day is this computer's own", async () => {
    const held = async () => { const id = randomUUID(); await f.database.transaction(f.scope, tx => enqueueJob(tx, { id, kind: "d2.test.held", aggregateType: "source_event", aggregateId: id, payload: {} })); return id; };
    await q("UPDATE monitor_event_investigations SET window_until=clock_timestamp() WHERE rule_id=$1", [ruleId]);
    const used = (await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_event_investigations WHERE rule_id=$1", [ruleId]))[0]!.n;
    const [j1, j2] = [await held(), await held()];
    // One slot left, two objects at once: the count and the open are taken under the rule's lock, so one triage opens
    // and the other joins it (never two triages, never past the limit).
    const both = await Promise.all([j1, j2].map((id, i) => openInvestigation(f.database, f.scope, { origin, job: { id }, sourceEventId: randomUUID(),
      objectRef: "build-race-" + i, objectType: "build", ruleVersionIds: [ruleVersionId], reasons: ["passed 缺失"], limit: used + 1 })));
    expect(both[0]).toEqual(expect.any(String));
    expect(both[1]).toBe(both[0]);
    expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_event_investigations WHERE rule_id=$1", [ruleId]))[0]!.n).toBe(used + 1);
    // An injected time tomorrow (this computer's calendar) starts a new count.
    await q("UPDATE monitor_event_investigations SET window_until=clock_timestamp() WHERE rule_id=$1", [ruleId]);
    expect(await openInvestigation(f.database, f.scope, { origin, job: { id: await held() }, sourceEventId: randomUUID(), objectRef: "build-next-day",
      objectType: "build", ruleVersionIds: [ruleVersionId], reasons: ["passed 缺失"], limit: 1, now: new Date(Date.now() + 86_400_000) })).toBeTruthy();
  });
});
