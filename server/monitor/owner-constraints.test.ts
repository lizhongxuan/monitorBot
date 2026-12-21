// OPT-01, OPT-02, OPT-04: Owner constraints, scoped grant bounds, channel receipt inspection,
// and unified pending decisions for local cases.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import {
  clearConstraintStorageUnverified,
  consumeOnceException,
  grantOnceException,
  isBlockedByConstraint,
  isConstraintStorageUnverified,
  listActiveConstraints,
  memberConstraintKey,
  recordConstraint,
  revokeConstraint,
} from "./owner-constraints.ts";
import {
  answerTaskConfirmation,
  authorizationContext,
  consumeGrantUse,
  evaluate,
  requestGrant,
  revokeGrantAndCancelQueued,
} from "./authorization.ts";
import { ensureMainSession } from "./tasks.ts";
import { callTool, issueTaskKey, issueToken, type GatewayEnv } from "./tools/gateway.ts";
import { inspectChannelSendReceipt, queueChannelSend } from "./channels.ts";
import { pendingDecisions, pendingItems } from "./notice-reminders.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const userA = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const userB = { organizationId: ORG, projectId: PROJECT, userId: "fixture-viewer" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("OPT-01 / OPT-02 / OPT-04: owner constraints, grants, receipts, pending (local database)", () => {
  const schema = "opt_p0_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const txA = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(userA, work);
  const txB = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(userB, work);
  let chatA = "";

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chatA = await txA(ensureMainSession);
  }, 30_000);

  afterAll(async () => {
    clearConstraintStorageUnverified(memberConstraintKey(userA));
    clearConstraintStorageUnverified(memberConstraintKey(userB));
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("records constraints with read-back verification, enforces RLS isolation, and supports revocation", async () => {
    const saved = await txA(tx => recordConstraint(tx, userA, {
      kind: "no_remind",
      scopeType: "topic",
      scopeRef: "weekly-report",
      subject: "周报催办",
      quote: "以后不要提醒我周报了",
      chatId: chatA,
    }));
    expect(saved.saved).toBe(true);
    if (!saved.saved) return;
    expect(saved.constraint.version).toBe(1);
    expect(saved.constraint.status).toBe("active");

    // Active for userA on matching topic
    const blockedA = await txA(tx => isBlockedByConstraint(tx, userA, { kind: "no_remind", topic: "weekly-report" }));
    expect(blockedA.blocked).toBe(true);
    expect(blockedA.constraint?.id).toBe(saved.constraint.id);

    // Other topic unaffected
    const otherTopic = await txA(tx => isBlockedByConstraint(tx, userA, { kind: "no_remind", topic: "monthly-report" }));
    expect(otherTopic.blocked).toBe(false);

    // RLS: userB cannot see or be blocked by userA's constraint
    const listB = await txB(tx => listActiveConstraints(tx, userB));
    expect(listB).toEqual([]);
    const blockedB = await txB(tx => isBlockedByConstraint(tx, userB, { kind: "no_remind", topic: "weekly-report" }));
    expect(blockedB.blocked).toBe(false);

    // Revoke bumps version and stops blocking
    const revoked = await txA(tx => revokeConstraint(tx, userA, saved.constraint.id));
    expect(revoked?.status).toBe("revoked");
    expect(revoked?.version).toBe(2);
    expect(revoked?.revokedAt).not.toBeNull();
    const afterRevoke = await txA(tx => isBlockedByConstraint(tx, userA, { kind: "no_remind", topic: "weekly-report" }));
    expect(afterRevoke.blocked).toBe(false);
  });

  it("supports one-time exception ('今天只这一次可以') without revoking the long-term constraint", async () => {
    const saved = await txA(tx => recordConstraint(tx, userA, {
      kind: "no_suggest",
      scopeType: "project",
      scopeRef: "proj-alpha",
      subject: "不给 proj-alpha 提建议",
    }));
    expect(saved.saved).toBe(true);
    if (!saved.saved) return;

    // Grant one-time exception
    const withEx = await txA(tx => grantOnceException(tx, userA, saved.constraint.id, "once-2026-12-21"));
    expect(withEx?.exceptionOnceRef).toBe("once-2026-12-21");
    expect(withEx?.exceptionOnceUsedAt).toBeNull();

    // First use with matching exceptionRef passes and consumes the exception
    const first = await txA(tx => isBlockedByConstraint(tx, userA, {
      kind: "no_suggest",
      project: "proj-alpha",
      exceptionRef: "once-2026-12-21",
    }));
    expect(first.blocked).toBe(false);
    expect(first.exemptedByConstraintIds).toContain(saved.constraint.id);

    // Consuming again directly returns false
    const secondConsume = await txA(tx => consumeOnceException(tx, userA, saved.constraint.id, "once-2026-12-21"));
    expect(secondConsume.consumed).toBe(false);

    // Long-term constraint stays active and blocks the next attempt
    const second = await txA(tx => isBlockedByConstraint(tx, userA, {
      kind: "no_suggest",
      project: "proj-alpha",
      exceptionRef: "once-2026-12-21",
    }));
    expect(second.blocked).toBe(true);

    // Cleanup
    await txA(tx => revokeConstraint(tx, userA, saved.constraint.id));
  });

  it("fails closed on storage failure and pauses optional no_suggest/no_remind until verified", async () => {
    const key = memberConstraintKey(userB);
    clearConstraintStorageUnverified(key);

    const brokenTx = {
      scope: userB,
      query: async () => { throw new Error("simulated db write error"); },
    } as unknown as StoreTransaction;

    const res = await recordConstraint(brokenTx, userB, {
      kind: "no_suggest",
      scopeType: "global",
      subject: "不要再提建议",
    });
    expect(res.saved).toBe(false);
    expect(isConstraintStorageUnverified(key)).toBe(true);

    // Optional no_suggest and no_remind fail closed even with no DB rows
    const suggestCheck = await txB(tx => isBlockedByConstraint(tx, userB, { kind: "no_suggest" }));
    expect(suggestCheck.blocked).toBe(true);
    expect(suggestCheck.storageUnverified).toBe(true);
    const remindCheck = await txB(tx => isBlockedByConstraint(tx, userB, { kind: "no_remind" }));
    expect(remindCheck.blocked).toBe(true);
    expect(remindCheck.storageUnverified).toBe(true);

    // Once verified via a successful write (or clear), fail-closed guard clears
    clearConstraintStorageUnverified(key);
    expect(isConstraintStorageUnverified(key)).toBe(false);
    const afterClear = await txB(tx => isBlockedByConstraint(tx, userB, { kind: "no_suggest" }));
    expect(afterClear.blocked).toBe(false);
  });

  it("enforces once/max_uses grant bounds, consumeGrantUse, revokeGrantAndCancelQueued, and no_execute blocks", async () => {
    const taskId = randomUUID();
    const botId = "sub-bot-" + randomUUID().slice(0, 8);
    await txA(async tx => {
      await tx.query(
        `INSERT INTO monitor_work_goals (organization_id,project_id,user_id,id,chat_id,request_id,title)
         VALUES ($1,$2,$3,$4,$5,$6,'测试授权任务')`,
        [ORG, PROJECT, userA.userId, taskId, chatA, "req:" + taskId],
      );
      await tx.query(
        `INSERT INTO monitor_tasks (organization_id,project_id,user_id,id,request_id,request_digest,title,status,bot_id,parent_chat_id,goal_id)
         VALUES ($1,$2,$3,$4,$5,'digest','测试授权任务','RUNNING',$6,$7,$4)`,
        [ORG, PROJECT, userA.userId, taskId, "req:" + taskId, botId, chatA],
      );
      await tx.query(
        `INSERT INTO monitor_task_revisions (organization_id,project_id,user_id,task_id,revision,spec,request_id)
         VALUES ($1,$2,$3,$4,1,'spec',$5)`,
        [ORG, PROJECT, userA.userId, taskId, "req:" + taskId],
      );
    });

    // Request and approve a 'once' grant with metadata
    const card = await txA(tx => requestGrant(tx, {
      taskId,
      kind: "action",
      scope: { action: "query" },
      mode: "once",
      cadenceSeconds: 300,
      accountRef: "acct-1",
      resourceRef: "res-orders",
      purpose: "一次性核对订单",
    }));
    const approved = await txA(tx => answerTaskConfirmation(tx, taskId, card.id, { behavior: "allow" }));
    expect(approved.grantId).toBeTruthy();
    const grantId = approved.grantId!;

    // First consumeGrantUse succeeds; second fails because mode='once'
    const firstUse = await txA(tx => consumeGrantUse(tx, grantId));
    expect(firstUse).toMatchObject({ consumed: true, mode: "once", usedCount: 1, version: 2 });
    const secondUse = await txA(tx => consumeGrantUse(tx, grantId));
    expect(secondUse).toEqual({ consumed: false });

    // Create a second continuous grant, issue a task key, and queue a job
    const card2 = await txA(tx => requestGrant(tx, {
      taskId,
      kind: "action",
      scope: { action: "inspect" },
      mode: "continuous",
      maxUses: 5,
    }));
    const approved2 = await txA(tx => answerTaskConfirmation(tx, taskId, card2.id, { behavior: "allow" }));
    const grantId2 = approved2.grantId!;

    const jobId = randomUUID();
    await txA(async tx => {
      await issueTaskKey(tx, "test-secret", { origin: "http://127.0.0.1:1", botId, server: "s1", taskId, revision: 1, attempt: 1 });
      await tx.query(
        `INSERT INTO jobs (id,organization_id,project_id,kind,aggregate_type,aggregate_id,payload,status)
         VALUES ($1,$2,$3,'task.dispatch','task',$4,$5::jsonb,'QUEUED')`,
        [jobId, ORG, PROJECT, taskId, JSON.stringify({ taskId, grantId: grantId2, userId: userA.userId })],
      );
    });

    // revokeGrantAndCancelQueued revokes grant, revokes task keys, and cancels queued jobs
    const revoked = await txA(tx => revokeGrantAndCancelQueued(tx, userA, grantId2, "用户主动撤销"));
    expect(revoked.grant.state).toBe("revoked");
    expect(revoked.grant.version).toBeGreaterThanOrEqual(2);
    expect(revoked.revokedKeys).toBeGreaterThanOrEqual(1);
    expect(revoked.cancelledJobs).toBe(1);

    const jobRow = await txA(async tx => (await tx.query<{ status: string; last_error: { code?: string } }>(
      `SELECT status, last_error FROM jobs WHERE id=$1`, [jobId],
    )).rows[0]!);
    expect(jobRow.status).toBe("FAILED");
    expect(jobRow.last_error?.code).toBe("GRANT_REVOKED");

    // no_execute constraint blocks evaluate() and gateway callTool()
    const noExec = await txA(tx => recordConstraint(tx, userA, {
      kind: "no_execute",
      scopeType: "task",
      scopeRef: taskId,
      subject: "停止执行该任务",
    }));
    expect(noExec.saved).toBe(true);
    const loaded = await txA(tx => authorizationContext(tx, null, taskId));
    expect(loaded).toBeTruthy();
    const evalRes = evaluate({ kind: "inspect" }, loaded!.task, loaded!.ctx);
    expect(evalRes.decision).toBe("ask");
    expect(evalRes.reason).toContain("主人已明确禁止此操作");

    // callTool with a main bot token blocked by topic no_execute constraint
    const topicNoExec = await txA(tx => recordConstraint(tx, userA, {
      kind: "no_execute",
      scopeType: "topic",
      scopeRef: "demo_write",
      subject: "禁止调用 demo_write",
    }));
    expect(topicNoExec.saved).toBe(true);
    const { token } = await txA(tx => issueToken(tx, { origin: "http://127.0.0.1:1", botId: "main-bot", server: "s1", role: "main" }));
    const env: GatewayEnv = {
      secret: "test-secret",
      learning: false,
      registry: [{
        no: 99, stage: 1, kind: "tool", name: "demo_write", group: "manage", roles: ["main"], risk: "write", effect: "db",
        description: "demo write tool", keywords: ["demo"], inputSchema: { type: "object", properties: {} },
      }],
      handlers: { demo_write: async () => ({ text: "ok" }) },
    };
    const outcome = await callTool(database, env, token, "demo_write", {});
    expect(outcome?.outcome).toBe("DENIED");
    expect(outcome?.code).toBe("OWNER_CONSTRAINT_BLOCKED");

    // Cleanup constraints
    if (noExec.saved) await txA(tx => revokeConstraint(tx, userA, noExec.constraint.id));
    if (topicNoExec.saved) await txA(tx => revokeConstraint(tx, userA, topicNoExec.constraint.id));
  });

  it("X2: inspectChannelSendReceipt checks UNKNOWN receipts without auto-resending, and no_remind never suppresses alerts/decisions", async () => {
    const pluginId = "feishu-test-" + randomUUID().slice(0, 8);
    await txA(tx => tx.query(
      `INSERT INTO monitor_plugins (organization_id,project_id,user_id,id,kind,name,version,status,manifest,manifest_hash,installed_by,active_since)
       VALUES ($1,$2,$3,$4,'channel','飞书测试',1,'ACTIVE','{}'::jsonb,$5,'owner',clock_timestamp()-interval '1 hour')`,
      [ORG, PROJECT, userA.userId, pluginId, "a".repeat(64)],
    ));

    // Insert an UNKNOWN channel send
    const sendId = randomUUID();
    await txA(tx => tx.query(
      `INSERT INTO monitor_channel_sends
         (organization_id,project_id,user_id,id,plugin_id,ref,tier,title,body,outcome,uncertain,provider_ref)
       VALUES ($1,$2,$3,$4,$5,'ref:unknown-1','notice','测试回执','','UNKNOWN',true,'msg-ext-1')`,
      [ORG, PROJECT, userA.userId, sendId, pluginId],
    ));

    // Lookup unavailable -> stays UNKNOWN, receipt_checked_at updated, never re-queued
    const unavailable = await inspectChannelSendReceipt(database, userA, sendId, async () => null);
    expect(unavailable.inspected).toBe(true);
    expect(unavailable.outcome).toBe("UNKNOWN");
    expect(unavailable.checkedAt).toBeTruthy();

    // Lookup confirms delivered -> CAS transitions UNKNOWN -> SENT
    const confirmed = await inspectChannelSendReceipt(database, userA, sendId, async () => ({
      status: "delivered",
      providerRef: "msg-ext-1",
    }));
    expect(confirmed.inspected).toBe(true);
    expect(confirmed.outcome).toBe("SENT");

    // Record global no_remind constraint
    const noRemind = await txA(tx => recordConstraint(tx, userA, {
      kind: "no_remind",
      scopeType: "global",
      subject: "不要再发非告警提醒",
    }));
    expect(noRemind.saved).toBe(true);

    // Non-alert notice is skipped; alert and decision are NEVER suppressed
    await txA(async tx => {
      await queueChannelSend(tx, { ref: "ref:notice-blocked", tier: "notice", title: "普通通知" });
      await queueChannelSend(tx, { ref: "ref:alert-allowed", tier: "alert", title: "真实告警" });
      await queueChannelSend(tx, { ref: "ref:decision-allowed", tier: "decision", title: "等你决定" });
    });
    const sends = await txA(async tx => (await tx.query<{ ref: string; outcome: string }>(
      `SELECT ref, outcome FROM monitor_channel_sends WHERE ref IN ('ref:notice-blocked','ref:alert-allowed','ref:decision-allowed')`,
    )).rows);
    const byRef = Object.fromEntries(sends.map(s => [s.ref, s.outcome]));
    expect(byRef["ref:notice-blocked"]).toBe("SKIPPED_STALE");
    expect(byRef["ref:alert-allowed"]).toBe("PENDING");
    expect(byRef["ref:decision-allowed"]).toBe("PENDING");

    if (noRemind.saved) await txA(tx => revokeConstraint(tx, userA, noRemind.constraint.id));
  });

  it("OPT-04: pendingItems and pendingDecisions include pending monitor_local_cases", async () => {
    const turnId = randomUUID();
    const f1 = randomUUID();
    const f2 = randomUUID();
    await txA(async tx => {
      await tx.query(
        `INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status)
         VALUES ($1,$2,$3,$4,$5,$6,'d','合并两张表','READY')`,
        [ORG, PROJECT, userA.userId, turnId, chatA, randomUUID()],
      );
      await tx.query(
        `INSERT INTO monitor_local_cases (organization_id,project_id,user_id,chat_id,id,inputs,headers,state,problem)
         VALUES ($1,$2,$3,$4,$5,$6::uuid[],'{}'::jsonb,'pending','本地表头变化需要确认')`,
        [ORG, PROJECT, userA.userId, chatA, turnId, [f1, f2]],
      );
    });

    const items = await txA(pendingItems);
    const localItem = items.find(i => i.id === turnId);
    expect(localItem).toBeTruthy();
    expect(localItem?.part).toBe("main");
    expect(localItem?.title).toContain("本地表头变化需要确认");
    expect(localItem?.decisionKeys).toEqual([`local_case:${turnId}`]);

    const split = await txA(pendingDecisions);
    expect(split.main).toBeGreaterThanOrEqual(1);
    expect(split.total).toBe(split.main + split.tasks + split.anomalies + split.monitors);
  });
});
