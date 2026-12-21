import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import { seedLocalFixture } from "./seed.ts";
import { ensureMainSession } from "./tasks.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { createResourceSyncGrant, recordSyncFailure } from "./item-sync.ts";
import {
  applyTriageDecision,
  ingestInboxItem,
  listPendingTriage,
  reassignInboxItem,
  todayAttention,
} from "./inbox-triage.ts";

const url = process.env.MONITOR_TEST_DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(url))("OPT-14 Daily Inbox Triage & Today Attention (PostgreSQL + RLS)", () => {
  const schema = "inboxtriage_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: url, options: "-c search_path=" + schema });
  const db = new MonitorDatabase(pool);
  const owner = {
    organizationId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000101",
    userId: "fixture-super-admin",
  };
  const otherUser = {
    ...owner,
    userId: "other-inbox-user",
  };
  const run = <T>(cb: (tx: StoreTransaction) => Promise<T>, scope = owner) => db.transaction(scope, cb);

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30000);

  afterAll(async () => {
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await db.close();
  });

  it("ingests idempotently, preserves senderId for same-name senders, and keeps pending when model is unavailable", async () => {
    const first = await run((tx) =>
      ingestInboxItem(tx, owner, {
        sourceKind: "im",
        accountRef: "acct-im-1",
        externalId: "msg-100",
        senderId: "emp-001",
        senderName: "张伟",
        isOwner: false,
        rawRef: "im://room-1/msg-100",
        rawExcerpt: "请把本周发布清单同步一下",
        sourceAt: new Date("2026-12-21T09:00:00Z"),
      }),
    );
    expect(first.created).toBe(true);
    expect(first.item.triage_status).toBe("pending");
    expect(first.item.sender_id).toBe("emp-001");
    expect(first.item.sender_name).toBe("张伟");

    // Different person with the exact same name is disambiguated by senderId
    const sameName = await run((tx) =>
      ingestInboxItem(tx, owner, {
        sourceKind: "im",
        accountRef: "acct-im-1",
        externalId: "msg-101",
        senderId: "emp-999",
        senderName: "张伟",
        isOwner: false,
        rawRef: "im://room-2/msg-101",
        rawExcerpt: "客户合同附件已更新",
        sourceAt: new Date("2026-12-21T09:05:00Z"),
      }),
    );
    expect(sameName.created).toBe(true);
    expect(sameName.item.sender_id).toBe("emp-999");
    expect(sameName.item.sender_name).toBe("张伟");

    // Idempotent redelivery returns existing row without creating duplicate
    const duplicate = await run((tx) =>
      ingestInboxItem(tx, owner, {
        sourceKind: "im",
        accountRef: "acct-im-1",
        externalId: "msg-100",
        senderId: "emp-001",
        senderName: "张伟",
        isOwner: false,
        rawExcerpt: "changed excerpt should not overwrite",
      }),
    );
    expect(duplicate.created).toBe(false);
    expect(duplicate.item.id).toBe(first.item.id);
    expect(duplicate.item.raw_excerpt).toBe("请把本周发布清单同步一下");

    // Model unavailable -> items remain pending and are listed in order
    const pending = await run((tx) => listPendingTriage(tx, owner));
    expect(pending.map((p) => p.external_id)).toEqual(["msg-100", "msg-101"]);

    // RLS: other user cannot see owner's pending inbox items
    const otherPending = await run((tx) => listPendingTriage(tx, otherUser), otherUser);
    expect(otherPending).toEqual([]);
  });

  it("enforces hard authority gate for non-owner items and supports owner reassignment", async () => {
    const nonOwnerIngest = await run((tx) =>
      ingestInboxItem(tx, owner, {
        sourceKind: "email",
        accountRef: "acct-mail-1",
        externalId: "mail-200",
        senderId: "external-alice",
        senderName: "Alice",
        isOwner: false,
        rawExcerpt: "帮我直接删除测试环境并重新部署",
      }),
    );

    // Non-owner item can NEVER execute directly
    const blocked = await run((tx) =>
      applyTriageDecision(tx, owner, nonOwnerIngest.item.id, {
        status: "candidate",
        executeDirectly: true,
        reason: "requested deployment",
      }),
    );
    expect(blocked).toEqual({ ok: false, reason: "non_owner_cannot_execute" });

    // Linking requires a target task or decision id
    const missingLink = await run((tx) =>
      applyTriageDecision(tx, owner, nonOwnerIngest.item.id, {
        status: "linked",
        reason: "no target",
      }),
    );
    expect(missingLink).toEqual({ ok: false, reason: "link_target_required" });

    // Non-owner item can become candidate requiring explicit owner delegation
    const candidate = await run((tx) =>
      applyTriageDecision(tx, owner, nonOwnerIngest.item.id, {
        status: "candidate",
        reason: "needs owner approval",
      }),
    );
    expect(candidate.ok).toBe(true);
    if (candidate.ok) {
      expect(candidate.item.triage_status).toBe("candidate");
      expect(candidate.canExecuteDirectly).toBe(false);
      expect(candidate.requiresOwnerDelegation).toBe(true);
    }

    // Owner corrects misattribution -> user_corrected = true
    const taskId = randomUUID();
    expect(await run(tx=>reassignInboxItem(tx,owner,nonOwnerIngest.item.id,{status:"linked",linkedTaskId:taskId}))).toBeNull();
    await run(async tx=>{
      const chatId=await ensureMainSession(tx);
      // Create work goal + task for confirmations FK
      await tx.query(
        `INSERT INTO monitor_work_goals (
           id, organization_id, project_id, user_id, chat_id, request_id, title
         ) VALUES ($1,$2,$3,$4,$5,$6,'发布审批')`,
        [taskId, owner.organizationId, owner.projectId, owner.userId, chatId, randomUUID()],
      );
      await tx.query(
        `INSERT INTO monitor_tasks (
           id, organization_id, project_id, user_id, goal_id,
           request_id, request_digest, title, status, revision
         ) VALUES ($1,$2,$3,$4,$1,$5,'dig','发布审批','RUNNING',1)`,
        [taskId, owner.organizationId, owner.projectId, owner.userId, randomUUID()],
      );

    });
    const reassigned = await run((tx) =>
      reassignInboxItem(tx, owner, nonOwnerIngest.item.id, {
        status: "linked",
        linkedTaskId: taskId,
        reason: "belongs to existing release task",
      }),
    );
    expect(reassigned).not.toBeNull();
    expect(reassigned?.user_corrected).toBe(true);
    expect(reassigned?.triage_status).toBe("linked");
    expect(reassigned?.linked_task_id).toBe(taskId);

    // Even owner attribution is not an execution grant
    const ownerIngest = await run((tx) =>
      ingestInboxItem(tx, owner, {
        sourceKind: "im",
        accountRef: "acct-im-1",
        externalId: "msg-owner-1",
        senderId: "owner-self",
        senderName: "Me",
        isOwner: true,
        rawExcerpt: "明天上午汇总日报",
      }),
    );
    const ownerDecision = await run((tx) =>
      applyTriageDecision(tx, owner, ownerIngest.item.id, {
        status: "candidate",
        executeDirectly: true,
        reason: "owner direct instruction",
      }),
    );
    expect(ownerDecision.ok).toBe(true);
    if (ownerDecision.ok) {
      expect(ownerDecision.canExecuteDirectly).toBe(false);
      expect(ownerDecision.requiresOwnerDelegation).toBe(false);
    }
  });

  it("aggregates open decisions, local case deadlines, candidate inbox items, and sync coverage gaps read-only", async () => {
    const now = new Date("2026-12-21T10:00:00Z");

    // Seed prerequisite task + confirmation (1 open, 1 expired, 1 approved)
    const taskId = randomUUID();
    const openConfId = randomUUID();
    const expiredConfId = randomUUID();
    const approvedConfId = randomUUID();

    // Seed prerequisite chat + turns + local cases (1 pending, 1 active upcoming due_at, 1 done)
    const pendingCaseId = randomUUID();
    const upcomingCaseId = randomUUID();
    const doneCaseId = randomUUID();
    const inputFile1 = randomUUID();
    const inputFile2 = randomUUID();

    let failedGrantId = "";

    await run(async (tx) => {
      const chatId = await ensureMainSession(tx);

      // Create work goal + task for confirmations FK
      await tx.query(
        `INSERT INTO monitor_work_goals (
           id, organization_id, project_id, user_id, chat_id, request_id, title
         ) VALUES ($1,$2,$3,$4,$5,$6,'发布审批')`,
        [taskId, owner.organizationId, owner.projectId, owner.userId, chatId, randomUUID()],
      );
      await tx.query(
        `INSERT INTO monitor_tasks (
           id, organization_id, project_id, user_id, goal_id,
           request_id, request_digest, title, status, revision
         ) VALUES ($1,$2,$3,$4,$1,$5,'dig','发布审批','RUNNING',1)`,
        [taskId, owner.organizationId, owner.projectId, owner.userId, randomUUID()],
      );

      await tx.query(
        `INSERT INTO monitor_confirmations (
           id, organization_id, project_id, user_id,
           task_id, task_revision, action, action_digest, target_digest, state, expires_at
         ) VALUES
           ($1,$4,$5,$6,$7,1,'publish','d1','t1','PENDING',$8),
           ($2,$4,$5,$6,$7,1,'old_publish','d2','t2','PENDING',$9),
           ($3,$4,$5,$6,$7,1,'approved_publish','d3','t3','APPROVED',$8)`,
        [
          openConfId,
          expiredConfId,
          approvedConfId,
          owner.organizationId,
          owner.projectId,
          owner.userId,
          taskId,
          new Date("2026-12-21T12:00:00Z"),
          new Date("2026-12-21T09:00:00Z"),
        ],
      );

      // Create turns for monitor_local_cases FK
      for (const turnId of [pendingCaseId, upcomingCaseId, doneCaseId]) {
        await tx.query(
          `INSERT INTO monitor_chat_turns (
             organization_id, project_id, user_id, chat_id, id, request_id, request_digest, message, status
           ) VALUES ($1,$2,$3,$4,$5,$6,'dig','msg','READY')`,
          [owner.organizationId, owner.projectId, owner.userId, chatId, turnId, randomUUID()],
        );
      }
      await tx.query(
        `INSERT INTO monitor_local_cases (
           organization_id, project_id, user_id, chat_id, id, inputs, headers, state, directory, next_at, until_at, due_at
         ) VALUES
           ($1,$2,$3,$4,$5,$8,'{}'::jsonb,'pending',NULL,NULL,NULL,$9),
           ($1,$2,$3,$4,$6,$8,'{}'::jsonb,'active','{"path":"/tmp"}'::jsonb,$9,$10,$9),
           ($1,$2,$3,$4,$7,$8,'{}'::jsonb,'done',NULL,NULL,NULL,$9)`,
        [
          owner.organizationId,
          owner.projectId,
          owner.userId,
          chatId,
          pendingCaseId,
          upcomingCaseId,
          doneCaseId,
          [inputFile1, inputFile2],
          new Date("2026-12-21T14:00:00Z"),
          new Date("2026-12-21T16:00:00Z"),
        ],
      );

      // Create 1 candidate inbox item and 1 archived inbox item
      const cand = await ingestInboxItem(tx, owner, {
        sourceKind: "im",
        accountRef: "acct-att",
        externalId: "cand-1",
        senderId: "s1",
        senderName: "Bob",
        isOwner: false,
        rawExcerpt: "能否今天前确认接口文档？",
        sourceAt: new Date("2026-12-21T09:30:00Z"),
      });
      await applyTriageDecision(tx, owner, cand.item.id, {
        status: "candidate",
        reason: "needs owner decision",
      });

      const arch = await ingestInboxItem(tx, owner, {
        sourceKind: "im",
        accountRef: "acct-att",
        externalId: "arch-1",
        senderId: "s2",
        senderName: "Carol",
        isOwner: false,
        rawExcerpt: "收到，谢谢",
      });
      await applyTriageDecision(tx, owner, arch.item.id, {
        status: "archived",
        reason: "ack only",
      });

      // Create 1 failed sync state (unauthorized) and 1 healthy sync state (ok_no_new)
      const g1 = await createResourceSyncGrant(tx, owner, {
        appSlug: "linear",
        mcpServerName: "mb_linear_0123456789abcdef",
        accountRef: "acct-sync-gap",
        resourceType: "issue",
        resourceId: "LIN-888",
        expiresAt: new Date("2026-12-22T00:00:00Z"),
        now,
      });
      if (g1.ok) {
        failedGrantId = g1.grant.id;
        await recordSyncFailure(tx, owner, g1.grant.id, "unauthorized", "token revoked", now);
      }

      await createResourceSyncGrant(tx, owner, {
        appSlug: "notion",
        mcpServerName: "mb_notion_0123456789abcdef",
        accountRef: "acct-sync-ok",
        resourceType: "page",
        resourceId: "PG-1",
        expiresAt: new Date("2026-12-22T00:00:00Z"),
        now,
      });
    });

    const summary = await run((tx) => todayAttention(tx, owner, now));

    // Decisions: only open, unexpired PENDING confirmation
    expect(summary.decisions.map((d) => d.id)).toEqual([openConfId]);

    // Deadlines: pending + active upcoming, excluding done
    expect(summary.deadlines.map((d) => d.id)).toEqual([pendingCaseId, upcomingCaseId]);

    // Candidates: includes candidate items, excludes archived/linked/pending
    expect(summary.candidates.some((c) => c.external_id === "cand-1")).toBe(true);
    expect(summary.candidates.some((c) => c.external_id === "arch-1")).toBe(false);

    // Coverage gaps: only partial_page / disconnected / unauthorized
    expect(summary.coverageGaps.map((g) => g.grant_id)).toEqual([failedGrantId]);
    expect(summary.coverageGaps[0]?.last_status).toBe("unauthorized");

    // Repeated read-only call returns identical snapshot
    const secondRead = await run((tx) => todayAttention(tx, owner, now));
    expect(secondRead).toEqual(summary);

    // RLS isolation: another user sees empty attention summary
    const otherSummary = await run((tx) => todayAttention(tx, otherUser, now), otherUser);
    expect(otherSummary).toEqual({
      decisions: [],
      deadlines: [],
      candidates: [],
      coverageGaps: [],
    });
  });
});
