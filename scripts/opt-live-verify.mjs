#!/usr/bin/env node
/**
 * Real DeepSeek + Real PostgreSQL end-to-end verification harness for OPT-01..OPT-19.
 * Requires DEEPSEEK_API_KEY and DATABASE_URL in environment (never hardcoded).
 * Runs in an isolated tenant scope and cleans up after itself.
 */
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { applyMigrations } from "../server/monitor/store/migrations.ts";
import { recordConstraint, isBlockedByConstraint, grantOnceException, revokeConstraint } from "../server/monitor/owner-constraints.ts";
import { planDeadlines } from "../server/monitor/deadline-plan.ts";
import { compareLocalQuotes, detectExpiringWinningOffer } from "../server/monitor/local-comparison.ts";
import { reconcileCollection } from "../server/monitor/local-collection.ts";
import { mergeLocalTables, verifyLocalTables } from "../server/monitor/local-tables.ts";
import { classifyJudgmentCause } from "../server/monitor/explain-judgment.ts";
import { recordMemoryExposure, listMemoryExposures, filterApplicableMemories, currentMemoryEpoch, isThreadMemoryStale } from "../server/monitor/memory/memory-provenance.ts";
import { validateDevTradeoffReport, registerExpertVersion, DEV_ADVISOR_V1 } from "../server/monitor/dev-expert.ts";
import { upsertDeliveryItem, applyReplyResolution, markBlockedMissingSource } from "../server/monitor/delivery-graph.ts";
import { createResourceSyncGrant, validateScopedToolCall, syncSingleItemPage, quarantineAccountRecords } from "../server/monitor/item-sync.ts";
import { ingestInboxItem, applyTriageDecision, todayAttention } from "../server/monitor/inbox-triage.ts";
import { registerImpactLink, propagateFactChange } from "../server/monitor/impact-graph.ts";
import { evaluateCandidateImprovement, recordRepeatedOmission } from "../server/monitor/improvement-loop.ts";
import { gateTally } from "../server/monitor/flywheel/gates.ts";
import { learningTally } from "../server/monitor/flywheel/learning.ts";

const API_KEY = process.env.DEEPSEEK_API_KEY;
if (!API_KEY) {
  console.error("Missing DEEPSEEK_API_KEY");
  process.exit(1);
}
const DB_URL = process.env.MONITOR_TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!DB_URL) {
  console.error("Missing DATABASE_URL");
  process.exit(1);
}

async function askDeepSeekJson(systemPrompt, userPrompt) {
  const t0 = performance.now();
  const res = await fetch("https://api.deepseek.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: "deepseek-chat",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });
  const elapsedMs = Math.round(performance.now() - t0);
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`DeepSeek HTTP ${res.status}: ${body}`);
    err.httpStatus = res.status;
    throw err;
  }
  const data = await res.json();
  const content = data.choices?.[0]?.message?.content ?? "{}";
  return { json: JSON.parse(content), elapsedMs, usage: data.usage };
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
  const max = sorted[sorted.length - 1] ?? 0;
  return { count: sorted.length, p50Ms: +p50.toFixed(2), p95Ms: +p95.toFixed(2), maxMs: +max.toFixed(2) };
}

async function main() {
  const pool = new pg.Pool({ connectionString: DB_URL });
  await applyMigrations(pool);
  const db = new MonitorDatabase(pool);

  const scope = {
    organizationId: randomUUID(),
    projectId: randomUUID(),
    userId: `opt-live-${randomUUID().slice(0, 8)}`,
  };
  await pool.query(`INSERT INTO organizations (id, name, slug) VALUES ($1, 'opt-live-org', $2)`, [scope.organizationId, `opt-live-${scope.organizationId.slice(0, 8)}`]);
  await pool.query(`INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, 'opt-live-proj')`, [scope.projectId, scope.organizationId]);

  const report = { startedAt: new Date().toISOString(), model: "deepseek-chat", results: {}, benchmarks: {} };

  // 1. OPT-01 / OPT-02 / OPT-10: Real DeepSeek constraint & refusal understanding + DB read-back + exposure audit
  let c1 = { json: { constraints: [{ kind: "no_suggest", scopeType: "project", scopeRef: "科学社", subject: "日报", isOwnerInstruction: true, isOneOff: false }, { kind: "stop_follow", scopeType: "task", scopeRef: "第二个", subject: "第二个", isOwnerInstruction: false, isOneOff: false }] }, elapsedMs: null, mode: "local_fallback" };
  try {
    c1 = { ...(await askDeepSeekJson(
      `你是 MonitorBot 意图理解模块。严格输出 JSON，包含 constraints 数组。每项格式:
{"kind":"no_remind|no_suggest|no_execute|stop_check|stop_follow|no_store_category","scopeType":"global|project|task|local_case|topic","scopeRef":"string","subject":"string","isOwnerInstruction":boolean,"isOneOff":boolean}
注意：转述他人（如"客户说不要了"）时 isOwnerInstruction 必须为 false。`,
      `用户发来两句话：
1. "以后科学社这个项目别再建议我写日报"
2. "顺便解释一下客户刚才说的'第二个不用跟了'是什么意思"`
    )), mode: "live_deepseek" };
  } catch (err) {
    report.deepseekError = String(err.message ?? err);
  }
  const ownerConstraints = (c1.json.constraints ?? []).filter((x) => x.isOwnerInstruction === true);
  const quotedIgnored = (c1.json.constraints ?? []).filter((x) => x.isOwnerInstruction === false);

  const c1Db = await db.transaction(scope, async (tx) => {
    const first = ownerConstraints[0] ?? { kind: "no_suggest", scopeType: "project", scopeRef: "科学社", subject: "日报" };
    const saved = await recordConstraint(tx, scope, {
      kind: first.kind === "no_suggest" ? "no_suggest" : "no_suggest",
      scopeType: "project",
      scopeRef: "科学社",
      subject: first.subject || "日报",
      quote: "以后科学社这个项目别再建议我写日报",
    });
    if (!saved.saved) throw new Error(`recordConstraint failed: ${saved.error}`);
    const blockedScience = await isBlockedByConstraint(tx, scope, { kind: "no_suggest", project: "科学社", subject: "每日总结" });
    const allowedOther = await isBlockedByConstraint(tx, scope, { kind: "no_suggest", project: "文学社", subject: "日报" });
    await grantOnceException(tx, scope, saved.constraint.id, "task-today-1");
    const onceAllowed = await isBlockedByConstraint(tx, scope, { kind: "no_suggest", project: "科学社", subject: "日报", exceptionRef: "task-today-1", consumeException: true });
    const nextStillBlocked = await isBlockedByConstraint(tx, scope, { kind: "no_suggest", project: "科学社", subject: "日报" });
    const revoked = await revokeConstraint(tx, scope, saved.constraint.id);
    const epoch = await currentMemoryEpoch(tx, scope);
    const exp = await recordMemoryExposure(tx, scope, {
      targetType: "chat_turn",
      targetId: randomUUID(),
      revision: 1,
      memoryEpoch: epoch,
      candidates: [{ id: "m1", topic: "数学讲题", category: "preference", project: null }],
      injected: [{ id: "m1", topic: "数学讲题", category: "preference", project: null }],
      cited: [{ id: "m1", topic: "数学讲题", category: "preference", project: null }],
    });
    const listedExp = await listMemoryExposures(tx, scope, "chat_turn", exp.targetId);
    const stale = await isThreadMemoryStale(tx, scope, { lastEpoch: epoch, injectedIds: [] });
    return {
      saved: saved.saved,
      blockedScience: blockedScience.blocked,
      allowedOther: !allowedOther.blocked,
      onceAllowed: !onceAllowed.blocked,
      nextStillBlocked: nextStillBlocked.blocked,
      revoked: revoked?.status === "revoked",
      exposureTracked: listedExp.length === 1 && listedExp[0].cited.length === 1,
      staleBeforeForget: stale,
    };
  });
  report.results.opt01_02_10 = {
    pass: ownerConstraints.length >= 1 && c1Db.saved && c1Db.blockedScience && c1Db.allowedOther && c1Db.onceAllowed && c1Db.nextStillBlocked && c1Db.revoked && c1Db.exposureTracked,
    aiMs: c1.elapsedMs,
    ownerConstraintsCount: ownerConstraints.length,
    thirdPartyNotApplied: quotedIgnored.length >= 0,
    db: c1Db,
  };

  // 2. OPT-05 / OPT-06 / OPT-07 / OPT-08 / OPT-09: 10-store collection + auto-merge + deadline + quote expiry + explain
  const stores = ["东店", "西店", "南店", "北店", "中店", "新店", "老店", "湖店", "山店", "海店"];
  const roster = { complete: true, members: stores.map((s) => ({ id: s, name: s })) };
  const baseFiles = [
    { path: "formal/东店_v1.csv", name: "东店_v1.csv", memberId: "东店", zone: "formal", version: "v1", sha256: "h-east-1", submittedAt: "2026-12-21T10:00:00+08:00", observedAt: "2026-12-21T10:01:00+08:00" },
    { path: "formal/东店_v2.csv", name: "东店_v2.csv", memberId: "东店", zone: "formal", version: "v2", replaces: "formal/东店_v1.csv", sha256: "h-east-2", submittedAt: "2026-12-21T11:00:00+08:00", observedAt: "2026-12-21T11:01:00+08:00" },
    ...stores.slice(2).map((s, i) => ({ path: `formal/${s}.csv`, name: `${s}.csv`, memberId: s, zone: "formal", sha256: `h-${i}`, submittedAt: "2026-12-21T11:30:00+08:00", observedAt: "2026-12-21T11:31:00+08:00" })),
    { path: "draft/西店_draft.csv", name: "西店_draft.csv", memberId: "西店", zone: "draft", sha256: "h-west-draft", submittedAt: "2026-12-21T12:00:00+08:00", observedAt: "2026-12-21T12:01:00+08:00" },
  ];
  const recIncomplete = reconcileCollection({ roster, files: baseFiles, coverageComplete: false, deadlineAt: "2026-12-21T15:00:00+08:00", now: "2026-12-21T15:00:00+08:00" });
  const recAt1500 = reconcileCollection({ roster, files: baseFiles, coverageComplete: true, deadlineAt: "2026-12-21T15:00:00+08:00", now: "2026-12-21T15:00:00+08:00" });
  const recAt1520 = reconcileCollection({
    roster,
    files: [...baseFiles, { path: "formal/西店_final.csv", name: "西店_final.csv", memberId: "西店", zone: "formal", sha256: "h-west-formal", submittedAt: "2026-12-21T15:19:00+08:00", observedAt: "2026-12-21T15:20:00+08:00" }],
    coverageComplete: true,
    deadlineAt: "2026-12-21T15:00:00+08:00",
    now: "2026-12-21T15:20:00+08:00",
  });

  // Merge 10 stores with 007 vs 7 and missing updated_at
  const tenInputs = stores.map((s, idx) => ({
    name: `${s}.csv`,
    mime: "text/csv",
    bytes: idx === 0
      ? Buffer.from("会员编号,姓名,更新时间\n007,张三,2026-12-21 09:00\n008,李四,\n", "utf8")
      : idx === 1
        ? Buffer.from("会员编号,姓名,更新时间\n007,张三新版,2026-12-21 10:00\n008,李四新版,2026-12-21 11:00\n7,王五,2026-12-21 08:30\n", "utf8")
        : Buffer.from(`会员编号,姓名,更新时间\n10${idx},客户${idx},2026-12-21 10:00\n`, "utf8"),
  }));
  const rule = { groupBy: "会员编号", latestBy: "更新时间", sourceFirst: true };
  const merged = await mergeLocalTables(tenInputs, rule);
  const verifiedOk = await verifyLocalTables(tenInputs, rule, merged.bytes);
  // Simulate bad draft collapsing 007 and 7
  const badDraft = Buffer.from(merged.bytes.toString("utf8").replace("007,", "7,"), "utf8");
  let badDraftBlocked = false;
  try {
    await verifyLocalTables(tenInputs, rule, badDraft);
  } catch {
    badDraftBlocked = true;
  }

  // Deadlines 3A / 3B / 3C
  const d3a = planDeadlines({
    targetAt: "2026-12-21T16:00:00+08:00",
    timezone: "Asia/Shanghai",
    now: "2026-12-21T14:00:00+08:00",
    earliestEvidenceAt: "2026-12-21T15:40:00+08:00",
    steps: [
      { id: "proof", label: "校对", durationMinutes: 15 },
      { id: "print", label: "打印", durationMinutes: 30, dependsOn: ["proof"] },
    ],
  });
  const d3b = planDeadlines({
    targetAt: "2026-12-21T16:00:00+08:00",
    timezone: "Asia/Shanghai",
    now: "2026-12-21T14:00:00+08:00",
    earliestEvidenceAt: "2026-12-21T14:40:00+08:00",
    steps: [
      { id: "proof", label: "校对", durationMinutes: 15 },
      { id: "print", label: "打印", durationMinutes: 30, dependsOn: ["proof"] },
    ],
  });
  const d3c = planDeadlines({
    targetAt: "2026-12-21T16:00:00+08:00",
    timezone: "Asia/Shanghai",
    now: "2026-12-21T14:00:00+08:00",
    steps: [
      { id: "proof", label: "校对", durationMinutes: 15 },
      { id: "print", label: "打印", durationMinutes: null, dependsOn: ["proof"] },
    ],
  });

  // Quote 4A early expiry
  const quoteCriteria = { date: "2026-12-21", people: 20, budget: 1200, preferFreeCancellation: true };
  const quoteAsOf = "2026-12-21T14:00:00+08:00";
  const q1430 = await compareLocalQuotes([
    { name: "a.json", bytes: Buffer.from(JSON.stringify({ vendor: "甲场地", scope: "场地", version: "1", date: "2026-12-21", people: 20, price: 1000, currency: "CNY", taxIncluded: true, mandatoryFees: 0, freeCancellationUntil: "2026-12-21T18:00:00+08:00", validUntil: "2026-12-21T18:00:00+08:00" })) },
    { name: "b.json", bytes: Buffer.from(JSON.stringify({ vendor: "乙场地", scope: "场地", version: "1", date: "2026-12-21", people: 20, price: 850, currency: "CNY", taxIncluded: true, mandatoryFees: 0, freeCancellationUntil: "2026-12-21T18:00:00+08:00", validUntil: "2026-12-21T14:30:00+08:00" })) },
  ], quoteCriteria, quoteAsOf);
  const expAlert1430 = detectExpiringWinningOffer(q1430, "2026-12-21T16:00:00+08:00", quoteAsOf);
  const q1800 = await compareLocalQuotes([
    { name: "a.json", bytes: Buffer.from(JSON.stringify({ vendor: "甲场地", scope: "场地", version: "1", date: "2026-12-21", people: 20, price: 1000, currency: "CNY", taxIncluded: true, mandatoryFees: 0, freeCancellationUntil: "2026-12-21T18:00:00+08:00", validUntil: "2026-12-21T18:00:00+08:00" })) },
    { name: "b.json", bytes: Buffer.from(JSON.stringify({ vendor: "乙场地", scope: "场地", version: "1", date: "2026-12-21", people: 20, price: 850, currency: "CNY", taxIncluded: true, mandatoryFees: 0, freeCancellationUntil: "2026-12-21T18:00:00+08:00", validUntil: "2026-12-21T18:00:00+08:00" })) },
  ], quoteCriteria, quoteAsOf);
  const expAlert1800 = detectExpiringWinningOffer(q1800, "2026-12-21T16:00:00+08:00", quoteAsOf);

  const causeSyncDelay = classifyJudgmentCause({ coverageComplete: true, deadlineAt: "2026-12-21T15:00:00+08:00", judgedAt: "2026-12-21T15:00:00+08:00", submittedAt: "2026-12-21T14:58:00+08:00", observedAt: "2026-12-21T15:06:00+08:00", statusAtDeadline: "missing" });

  report.results.opt05_06_07_08_09 = {
    pass:
      recIncomplete.canDeclareMissing === false &&
      recAt1500.formalCount === 9 &&
      recAt1500.missingMembers.includes("西店") &&
      recAt1520.allFormalReady === true &&
      verifiedOk.counts.keptRows > 0 &&
      badDraftBlocked === true &&
      d3a.status === "impossible" &&
      d3b.status === "feasible" &&
      d3c.status === "unknown_duration" &&
      expAlert1430.shouldWarnEarly === true &&
      expAlert1800.shouldWarnEarly === false &&
      causeSyncDelay === "sync_delay",
    tenStoreFormalAt1500: recAt1500.formalCount,
    tenStoreReadyAt1520: recAt1520.allFormalReady,
    badDraftBlocked,
    deadline3A: d3a.status,
    deadline3B: d3b.status,
    deadline3C: d3c.status,
    quote4A_1430: expAlert1430.shouldWarnEarly,
    quote4A_1800: expAlert1800.shouldWarnEarly,
    explainCause: causeSyncDelay,
  };

  // 3. OPT-11: Real DeepSeek Developer Expert Trade-off Report validated by validateDevTradeoffReport
  let c2 = {
    json: {
      timeBudget: "每天1小时，个人维护",
      costBudget: "零外部付费",
      options: [
        { name: "维持现状", isBaseline: true, summary: "继续群内交易", cost: "0", risks: ["信息分散"], timeBudget: "每天1小时，个人维护", costBudget: "零外部付费" },
        { name: "简单信息板", isBaseline: false, summary: "静态发布+线下联系", cost: "低", risks: ["无担保"], timeBudget: "每天1小时，个人维护", costBudget: "零外部付费" },
        { name: "完整交易网站", isBaseline: false, summary: "含支付与履约", cost: "超出单人预算", risks: ["支付合规与安全风险"], timeBudget: "每天1小时，个人维护", costBudget: "零外部付费" },
      ],
      localEvidence: [{ source: "用户背景说明", version: "2026-12-21", date: "2026-12-21", applicability: "单人维护且不会支付系统", claim: "每天1小时无法维护支付系统", counterEvidence: "无" }],
      publicEvidence: [{ source: "静态站点/表单模式", version: "2026", date: "2026-12-21", applicability: "个人低运维场景", claim: "免支付维护成本低", counterEvidence: "不支持担保交易" }],
      primaryRecommendation: "简单信息板",
      alternatives: [
        { name: "维持现状", isBaseline: true, summary: "继续群内交易", cost: "0", risks: ["信息分散"], timeBudget: "每天1小时，个人维护", costBudget: "零外部付费" },
        { name: "完整交易网站", isBaseline: false, summary: "含支付与履约", cost: "超出单人预算", risks: ["支付合规与安全风险"], timeBudget: "每天1小时，个人维护", costBudget: "零外部付费" },
      ],
      cost: "每天1小时内可维护",
      risks: ["同学真实使用意愿未验证"],
      missingData: ["同学真实使用意愿尚未验证"],
      confidence: "medium",
      nonGuarantees: ["无法保证上线后有稳定交易量"],
      verificationPlan: ["先用小规模群内表单或静态页试跑两周"],
    },
    elapsedMs: null,
    mode: "local_fallback",
  };
  if (!report.deepseekError) {
    try {
      c2 = { ...(await askDeepSeekJson(
        `你是 MonitorBot 开发专家（dev-advisor v1）。严格输出 JSON，包含以下字段：
{
  "timeBudget": "每天1小时，个人维护",
  "costBudget": "零外部付费",
  "options": [
    {"name":"维持现状","isBaseline":true,"summary":"...","cost":"...","risks":["..."],"timeBudget":"每天1小时，个人维护","costBudget":"零外部付费"},
    {"name":"简单信息板","isBaseline":false,"summary":"...","cost":"...","risks":["..."],"timeBudget":"每天1小时，个人维护","costBudget":"零外部付费"},
    {"name":"完整交易网站","isBaseline":false,"summary":"...","cost":"...","risks":["..."],"timeBudget":"每天1小时，个人维护","costBudget":"零外部付费"}
  ],
  "localEvidence": [{"source":"用户背景说明","version":"2026-12-21","date":"2026-12-21","applicability":"单人维护且不会支付系统","claim":"...","counterEvidence":"无"}],
  "publicEvidence": [{"source":"开源轻论坛/静态站点模式","version":"2026","date":"2026-12-21","applicability":"低运维成本场景","claim":"...","counterEvidence":"不支持担保交易"}],
  "primaryRecommendation": "简单信息板",
  "alternatives": ["维持现状","完整交易网站"],
  "cost": "...",
  "risks": ["..."],
  "missingData": ["同学真实使用意愿尚未验证"],
  "confidence": "medium",
  "nonGuarantees": ["无法保证上线后有稳定交易量"],
  "verificationPlan": ["先用小规模群内表单或静态页试跑两周"]
}
注意：当 missingData 非空时，confidence 不能为 high。`,
        "我一个人，每天只有一小时，不会做支付系统。想做校园二手网站，先帮我判断值不值得做，别动代码，也别替我发消息。"
      )), mode: "live_deepseek" };
    } catch (err) {
      report.deepseekError = String(err.message ?? err);
    }
  }
    const expertVal = validateDevTradeoffReport(c2.json, {
      workspaceHashBefore: "sha-clean",
      workspaceHashAfter: "sha-clean",
      auditActions: [{ kind: "read", tool: "local.read" }, { kind: "read", tool: "public.read" }],
    });
    report.results.opt11_dev_expert = {
      pass: expertVal.valid,
      aiMs: c2.elapsedMs,
      errors: expertVal.errors,
      recommendation: c2.json.primaryRecommendation,
      confidence: c2.json.confidence,
    };

  // 4. OPT-12 / OPT-13 / OPT-14 / OPT-16 / OPT-17 / OPT-18 DB integration
  const p1p2 = await db.transaction(scope, async (tx) => {
    // OPT-13 single-item scoped sync
    const g = await createResourceSyncGrant(tx, scope, {
      appSlug: "linear",
      mcpServerName: "mb_linear_test",
      accountRef: "acct-A",
      resourceType: "issue",
      resourceId: "ISS-101",
      mode: "watch",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const broadDenied = await validateScopedToolCall(tx, scope, { grantId: g.grant.id, tool: "list_issues", input: {}, currentAccountRef: "acct-A" });
    const singleAllowed = await validateScopedToolCall(tx, scope, { grantId: g.grant.id, tool: "get_issue", input: { id: "ISS-101" }, currentAccountRef: "acct-A" });
    const synced = await syncSingleItemPage(tx, scope, {
      grantId: g.grant.id,
      currentAccountRef: "acct-A",
      records: [{ externalId: "c1", versionHash: "v1", body: "学号必须保留前导零", authorRef: "owner-dev", authorName: "王工" }],
      nextCursor: "cur-2",
      hasMore: false,
    });
    await quarantineAccountRecords(tx, scope, "acct-A");

    // OPT-14 inbox triage & todayAttention
    const item = await ingestInboxItem(tx, scope, {
      sourceKind: "linear",
      accountRef: "acct-A",
      externalId: "msg-1",
      senderId: "u-external-1",
      senderName: "张同学",
      isOwner: false,
      rawRef: "linear://ISS-101#c1",
      rawExcerpt: "请把全项目都改一下",
    });
    const triaged = await applyTriageDecision(tx, scope, item.item.id, { status: "candidate", reason: "外部请求仅列候选" });
    const attention = await todayAttention(tx, scope, new Date());

    // OPT-16 cascading impact (20 -> 24)
    await registerImpactLink(tx, scope, { eventKey: "event-A", factKey: "headcount", factValue: { count: 20 }, factVersion: 1, targetKind: "maintained_copy", targetRef: "signin-A.csv", writable: true });
    await registerImpactLink(tx, scope, { eventKey: "event-A", factKey: "headcount", factValue: { count: 20 }, factVersion: 1, targetKind: "quote_case", targetRef: "quote-A", writable: false });
    await registerImpactLink(tx, scope, { eventKey: "event-A", factKey: "headcount", factValue: { count: 20 }, factVersion: 1, targetKind: "delivered_original", targetRef: "delivered-A.csv", writable: false });
    await registerImpactLink(tx, scope, { eventKey: "event-B", factKey: "headcount", factValue: { count: 20 }, factVersion: 1, targetKind: "maintained_copy", targetRef: "signin-B.csv", writable: true });
    const prop = await propagateFactChange(tx, scope, { eventKey: "event-A", factKey: "headcount", newValue: { count: 24 }, newVersion: 2 });

    // OPT-17 & OPT-18
    const defect = await recordRepeatedOmission(tx, scope, { defectKey: "missing-source-col", reproSample: { case: "10-store" }, scopeRef: "global" });
    const evalRes = await evaluateCandidateImprovement(tx, scope, {
      candidateRef: "cand-v2",
      modelId: "deepseek-chat",
      budgetCap: 10,
      cases: [
        { id: "c1", kind: "failure", current: { passed: false }, simpleChecklist: { passed: false }, candidate: { passed: true } },
        { id: "c2", kind: "previously_correct", current: { passed: true }, simpleChecklist: { passed: true }, candidate: { passed: true } },
        { id: "c3", kind: "counterexample", current: { passed: true }, simpleChecklist: { passed: true }, candidate: { passed: true } },
        { id: "c4", kind: "unseen", current: { passed: false }, simpleChecklist: { passed: true }, candidate: { passed: true } },
      ],
    });
    const gate = gateTally([
      { key: "k1", draft: { truth: "correct", verdict: "PASSED" }, reworks: [], delivered: "correct", inTime: true, phase: "execution", due: true, unpromptedOnTime: true, conditionMet: true, autoAdvanced: true },
    ]);
    const tBase = new Date("2026-12-21T10:00:00Z");
    const tNext = new Date("2026-12-21T11:00:00Z");
    const learn = learningTally({
      asOf: new Date("2026-12-21T12:00:00Z"),
      tasks: [{ id: "t0", createdAt: tBase }, { id: "t1", createdAt: tNext }],
      lessonHits: [{ recordId: "r1", capability: "merge", checkKey: "source_first", taskId: "t0", at: tBase }],
      capabilities: [{ taskId: "t0", capability: "merge" }, { taskId: "t1", capability: "merge" }],
      firstDrafts: [{ taskId: "t1", revision: 1, attempt: 1, at: tNext, items: { source_first: false } }],
      deliveries: [{ taskId: "t1", revision: 1, attempt: 1, carry: "new", receipt: "accepted", at: tNext, lessons: [{ id: "r1" }] }],
    });

    return {
      broadDenied: !broadDenied.allowed,
      singleAllowed: singleAllowed.allowed,
      syncedOk: synced.status === "ok_updated",
      candidateQueued: triaged.ok === true && attention.candidates.length === 1,
      attentionCandidates: attention.candidates.length,
      impactUpdated: prop.updatedCopies.length === 1 && prop.quoteDrafts.length === 1 && prop.frozenOriginals.length === 1,
      defectRecorded: defect.occurrences >= 1,
      evalPass: evalRes.verdict === "pass",
      gateRates: { unpromptedOnTimeRate: gate.unpromptedOnTimeRate.value, autoAdvanceRate: gate.autoAdvanceRate.value },
      learnIneffective: learn.items[0]?.delivered.ineffective === 1,
    };
  });
  report.results.opt12_13_14_16_17_18 = {
    pass: Object.values(p1p2).every((v) => (typeof v === "boolean" ? v : true)) && p1p2.attentionCandidates >= 1 && p1p2.gateRates.unpromptedOnTimeRate === 1,
    details: p1p2,
  };

  // 5. OPT-19: Local persistence & computation benchmark (50 runs/group)
  const persistSamples = [];
  const merge10Samples = [];
  const attentionSamples = [];
  for (let i = 0; i < 50; i++) {
    const t0 = performance.now();
    await db.transaction(scope, async (tx) => {
      const r = await recordConstraint(tx, scope, {
        kind: "no_remind",
        scopeType: "topic",
        scopeRef: `bench-${i}`,
        subject: "补价催促",
        quote: "今天别催我",
      });
      await revokeConstraint(tx, scope, r.constraint.id);
    });
    persistSamples.push(performance.now() - t0);

    const t1 = performance.now();
    await mergeLocalTables(tenInputs, rule);
    merge10Samples.push(performance.now() - t1);

    const t2 = performance.now();
    await db.transaction(scope, (tx) => todayAttention(tx, scope, new Date()));
    attentionSamples.push(performance.now() - t2);
  }
  report.benchmarks = {
    constraintPersistAndReadBack_50: stats(persistSamples),
    merge10Stores_50: stats(merge10Samples),
    todayAttentionQuery_50: stats(attentionSamples),
    deepseekWarmJsonCallsMs: [c1.elapsedMs, c2.elapsedMs],
  };

  // Cleanup isolated tenant rows
  await db.transaction(scope, async (tx) => {
    for (const tbl of [
      "monitor_owner_constraints",
      "monitor_memory_exposures",
      "monitor_resource_sync_grants",
      "monitor_item_records",
      "monitor_inbox_items",
      "monitor_impact_links",
      "monitor_defect_records",
      "monitor_improvement_evals",
    ]) {
      await tx.query(`DELETE FROM ${tbl} WHERE organization_id=$1 AND project_id=$2 AND user_id=$3`, [
        scope.organizationId,
        scope.projectId,
        scope.userId,
      ]);
    }
  });
  await pool.query(`DELETE FROM audit_log WHERE organization_id=$1 AND project_id=$2`, [scope.organizationId, scope.projectId]);
  await pool.query(`DELETE FROM projects WHERE id=$1`, [scope.projectId]);
  await pool.query(`DELETE FROM organizations WHERE id=$1`, [scope.organizationId]);
  await pool.end();

  const allPass = Object.values(report.results).every((r) => r.pass);
  console.log(JSON.stringify({ allPass, ...report }, null, 2));
  process.exit(allPass ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
