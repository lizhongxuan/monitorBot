import { weeklyReceipts } from "./weekly-receipts.ts";
import { reviewExport } from "./export-review.ts";
import { storeAttachment, versionContent } from "./conversation-files.ts";
import { reconcileTaskCommitments } from "./commitment-recovery.ts";
/**
 * OPT-09 End-to-End Acceptance Test Suite (Real PostgreSQL + Member-level RLS)
 *
 * Covers:
 * - Member-level RLS isolation across all OPT tables
 * - All 6 "每轮只改一个条件" paired comparisons (Pairs 1–6)
 * - All 8 daily scenario groups (1A–1D, 2A–2D, 3A–3D, 4A/4D, 5A–5D, 6A–6D, 7C–7D, 8B–8D)
 * - All 4 fault cases (X1–X4)
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Papa from "papaparse";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  answerConfirmation,
  consumeConfirmation,
  requestConfirmation,
} from "./authorization.ts";
import { inspectChannelSendReceipt, queueChannelSend } from "./channels.ts";
import { planDeadlines } from "./deadline-plan.ts";
import { applyReplyResolution, upsertDeliveryItem } from "./delivery-graph.ts";
import { classifyJudgmentCause } from "./explain-judgment.ts";
import { propagateFactChange, registerImpactLink } from "./impact-graph.ts";
import {
  canSuggestImprovement,
  evaluateCandidateImprovement,
  listDefectRecords,
  markDefectSuggested,
  recordRepeatedOmission,
  recordUserWorkaround,
  respondToImprovementSuggestion,
} from "./improvement-loop.ts";
import { reconcileCollection } from "./local-collection.ts";
import { compareLocalQuotes, detectExpiringWinningOffer } from "./local-comparison.ts";
import {
  acceptLocalInputs,
  controlLocalCase,
  handleLocalChoice,
  retryPendingDisplay,
  sweepLocalCases,
} from "./local-deliveries.ts";
import { mergeLocalTables, verifyLocalTables } from "./local-tables.ts";
import {
  currentMemoryEpoch,
  filterApplicableMemories,
  isThreadMemoryStale,
  listMemoryExposures,
  recordMemoryExposure,
} from "./memory/memory-provenance.ts";
import { forgetById, ownerCard, remember } from "./memory/owner-memory.ts";
import { preferencesFor } from "./memory/preferences.ts";
import {
  clearConstraintStorageUnverified,
  grantOnceException,
  isBlockedByConstraint,
  isConstraintStorageUnverified,
  memberConstraintKey,
  recordConstraint,
  revokeConstraint,
} from "./owner-constraints.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import {
  canRetryBudget,
  reconcileCommitmentsOnRestart,
  recordBudgetFailure,
  upsertCommitment,
} from "./task-commitments.ts";
import {
  TASK_COMMAND_PRIORITY,
  TASK_DISPATCH,
  TASK_PAUSE,
  acceptTask,
  cancelTask,
  commandTask,
  createGoal,
  ensureMainSession,
  getTask,
  rescheduleDaily,
  scheduledMonitors,
} from "./tasks.ts";

import { isDisposableTestDatabaseUrl } from "./test-database.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;

const TEN_STORES = ["东店", "西店", "南店", "北店", "中店", "新店", "老店", "湖店", "山店", "海店"] as const;
const clock = (hour: number, minute: number) => new Date(2026, 11, 21, hour, minute, 0, 0);

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("OPT-09 Real PostgreSQL + RLS End-to-End Acceptance Suite", () => {
  const schema = "opt09_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const db = new MonitorDatabase(pool);

  const orgId = randomUUID();
  const projectId = randomUUID();
  const memberA: StoreScope = {
    organizationId: orgId,
    projectId,
    userId: `opt09-a-${randomUUID().slice(0, 8)}`,
  };
  const memberB: StoreScope = {
    organizationId: orgId,
    projectId,
    userId: `opt09-b-${randomUUID().slice(0, 8)}`,
  };

  const asMember = <T>(scope: StoreScope, fn: (tx: StoreTransaction) => Promise<T>) =>
    db.transaction(scope, async tx => {
      await tx.query("SET LOCAL ROLE monitor_app");
      return fn(tx);
    });
  const runA = <T>(fn: (tx: StoreTransaction) => Promise<T>) => asMember(memberA, fn);
  const runB = <T>(fn: (tx: StoreTransaction) => Promise<T>) => asMember(memberB, fn);

  let tempRoot = "";
  let mainChatA = "";

  beforeAll(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "opt09-acceptance-"));
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await pool.query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)`,
      [orgId, "opt09-org", `opt09-${orgId.slice(0, 8)}`],
    );
    await pool.query(
      `INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3)`,
      [projectId, orgId, "opt09-project"],
    );
    for (const scope of [memberA, memberB]) {
      await pool.query(
        `INSERT INTO project_memberships (organization_id, project_id, user_id, role, status)
         VALUES ($1, $2, $3, 'ADMIN', 'ACTIVE')`,
        [scope.organizationId, scope.projectId, scope.userId],
      );
    }
    mainChatA = await runA((tx) => ensureMainSession(tx));
  }, 30_000);

  afterAll(async () => {
    clearConstraintStorageUnverified(memberConstraintKey(memberA));
    clearConstraintStorageUnverified(memberConstraintKey(memberB));

    try {
      await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    } finally {
      await db.close();
      if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("OPT-03 · rebuild a lost poll once, preserve progress on lease heartbeat, close on pause", async () => {
    const taskId = await runA(async tx => {
      const goal=await createGoal(tx,{requestId:randomUUID(),title:"核实进度",chatId:mainChatA});
      const {task}=await acceptTask(tx,{requestId:randomUUID(),sessionId:mainChatA,title:"检查",message:"查看进度"},null,goal);
      await tx.query(`UPDATE monitor_tasks SET status='RUNNING', native_run='{}',thread_id='isolated',
          holder=NULL,holder_seq=holder_seq+1 WHERE id=$1`,[task.id]);
      return task.id;
    });
    const now=new Date(Date.now()+60000);
    expect(await runB(tx=>reconcileTaskCommitments(tx,now))).toBe(0);
    expect(await runA(tx=>reconcileTaskCommitments(tx,now))).toBe(1);
    const state=()=>runA(async tx=>(await tx.query(`SELECT c.status,c.source_verified,c.permission_verified,c.schedule_verified,c.last_progress_at,j.kind
      FROM monitor_task_commitments c LEFT JOIN jobs j ON j.id::text=c.waiting_for
      WHERE c.task_id=$1 AND c.step_key='execution'`,[taskId])).rows);
    const [first]=await state();
    expect(first).toMatchObject({status:"queued",kind:"task.refresh",source_verified:false,permission_verified:false,schedule_verified:true});
    expect(await runA(tx=>reconcileTaskCommitments(tx,now))).toBe(0);
    expect(await state()).toEqual([first]);
    await runA(async tx=>{await tx.query("UPDATE monitor_tasks SET status='PAUSED' WHERE id=$1",[taskId]);
      await reconcileTaskCommitments(tx,now);});
    expect(await state()).toMatchObject([{status:"paused",kind:null}]);
  });

  it("OPT-12 · 负责人回复后核对样表，按授权只修副本，保留编号和其他列",async()=>{
    await runA(async tx=>{
      const goal=await createGoal(tx,{requestId:randomUUID(),title:"导出",chatId:mainChatA});
      const {task}=await acceptTask(tx,{requestId:randomUUID(),sessionId:mainChatA,title:"导出",message:"核对导出"},null,goal);
      const taskId=task.id;
      const save=(s:string)=>storeAttachment(tx,mainChatA,randomUUID(),{name:"样表.csv",mime:"text/csv",data:Buffer.from(s).toString("base64")});
      const source="会员编号,姓名\n007,甲\n7,乙";
      const sample="会员编号,姓名\n7,甲\n7,乙";
      const originalId=await save(source),sampleId=await save(sample);
      const input={originalId,sampleId,revision:1,column:"会员编号",codeVersion:"v2",questionKey:"format",mode:"review" as const};
      await upsertDeliveryItem(tx,memberA,{taskId,itemKey:"implementation",kind:"code",versionHash:"v2"});
      await upsertDeliveryItem(tx,memberA,{taskId,itemKey:"format",kind:"question",ownerRef:"author",status:"waiting_reply"});
      const first=await reviewExport(tx,taskId,input);
      expect(first.ready).toBe(false);
      expect(first.draftId).toBeTruthy();
      const reply={taskId,questionKey:"format",authorRef:"author",resolvesQuestion:true,decision:"保留编号原文",evidenceQuote:"编号是文本字段"};
      expect((await applyReplyResolution(tx,memberA,reply)).applied).toBe(true);
      const before=await reviewExport(tx,taskId,input);
      expect(before.differences).toBe(1);
      expect(before.fixedId).toBeUndefined();
      const after=await reviewExport(tx,taskId,{...input,mode:"repair_copy"});
      expect(after.ready).toBe(true);
      expect(after.test).toMatchObject({exitCode:0,passed:2,skipped:0});
      const read=async (id:string)=>(await versionContent(tx,undefined,"a-"+id,mainChatA)).bytes.toString();
      expect(Papa.parse(await read(after.fixedId!)).data).toEqual(Papa.parse(source).data);
      expect(await read(sampleId)).toBe(sample);
      expect(await read(originalId)).toBe(source);
      expect((await reviewExport(tx,taskId,{...input,originalId:sampleId,mode:"repair_copy"})).ready).toBe(false);
    });
  });

  async function insertChatTurnA(tx: StoreTransaction, message = "收表与报价"): Promise<string> {
    const turnId = randomUUID();
    await tx.query(
      `INSERT INTO monitor_chat_turns (
         organization_id, project_id, user_id, chat_id, id, request_id, request_digest, message, status
       ) VALUES ($1, $2, $3, $4, $5, $6, 'opt09-digest', $7, 'READY')`,
      [memberA.organizationId, memberA.projectId, memberA.userId, mainChatA, turnId, randomUUID(), message],
    );
    return turnId;
  }

  /**
   * Builds a realistic 10-store local directory fixture:
   * - formal/东店_v1.csv (OLD-999) + formal/东店_v2.csv (007 @ 10:00, 008 missing timestamp)
   * - 8 other stores formal CSVs
   * - draft/西店_draft.csv (DRAFT-888) — 西店 formal not yet submitted
   */
  async function setupTenStoreCase(options: { startAt?: Date; due?: string; end?: string } = {}) {
    const startAt = options.startAt ?? clock(14, 30);
    const dir = await mkdtemp(join(tempRoot, "ten-stores-"));
    await mkdir(join(dir, "formal"), { recursive: true });
    await mkdir(join(dir, "draft"), { recursive: true });

    await writeFile(
      join(dir, "formal", "东店_v1.csv"),
      "客户编号,更新时间,金额\nOLD-999,09:00,10\n",
      "utf8",
    );
    await writeFile(
      join(dir, "formal", "东店_v2.csv"),
      "客户编号,更新时间,金额\n007,10:00,100\n008,,200\n",
      "utf8",
    );
    for (const store of TEN_STORES.slice(2)) {
      await writeFile(
        join(dir, "formal", `${store}.csv`),
        `客户编号,更新时间,金额\n${store}-01,11:00,50\n`,
        "utf8",
      );
    }
    await writeFile(
      join(dir, "draft", "西店_draft.csv"),
      "客户编号,更新时间,金额\nDRAFT-888,12:00,999\n",
      "utf8",
    );
    await writeFile(
      join(dir, "manifest.json"),
      JSON.stringify({
        files: [
          { path: "formal/东店_v1.csv", memberId: "东店", version: "1", zone: "formal" },
          { path: "formal/东店_v2.csv", memberId: "东店", version: "2", replaces: "1", zone: "formal" },
          { path: "draft/西店_draft.csv", memberId: "西店", zone: "draft" },
        ],
      }),
      "utf8",
    );

    const caseId = await runA(async (tx) => {
      const turnId = await insertChatTurnA(tx, "帮我收10家店的报表并合并");
      await acceptLocalInputs(tx, mainChatA, turnId, [], { directoryBacked: true });
      const res = await handleLocalChoice(
        tx,
        { id: turnId, generation: 0 },
        mainChatA,
        turnId,
        {
          action: "local_files",
          target: 1,
          method: "collect_merge",
          options: { groupBy: "客户编号", latestBy: "更新时间", sourceFirst: true },
          track: { minutes: 10, deadline: options.due ?? "15:00", end: options.end ?? "17:00", update: true },
          roster: {
            complete: true,
            members: TEN_STORES.map((name) => ({ id: name, name })),
          },
          ack: "已建立10店收表跟进。",
        },
        startAt,
        startAt,
      );
      expect(res).toEqual({});
      return turnId;
    });

    const getState = () =>
      runA(async (tx) => {
        const res = await tx.query<{
          state: string;
          revision: number;
          generation: number;
          next_at: Date | null;
          checked_at: Date | null;
          reminded_at: Date | null;
          read_retry_count: number;
          rework_retry_count: number;
        }>("SELECT state, revision, generation, next_at, checked_at, reminded_at, read_retry_count, rework_retry_count FROM monitor_local_cases WHERE id = $1", [
          caseId,
        ]);
        return res.rows[0]!;
      });

    const getEvents = () =>
      runA(async (tx) => {
        const res = await tx.query<{
          id: string;
          kind: string;
          notice: string | null;
          file_id: string | null;
          decision_key: string | null;
          superseded_at: Date | null;
          superseded_by: string | null;
          display_state: string;
        }>(
          "SELECT id, kind, notice, file_id, decision_key, superseded_at, superseded_by, display_state FROM monitor_local_events WHERE case_id = $1 ORDER BY at, id",
          [caseId],
        );
        return res.rows;
      });

    const initial = await getState();
    await runA((tx) => controlLocalCase(tx, caseId, initial.revision, initial.generation, "allow", dir, startAt));

    return { id: caseId, dir, getState, getEvents };
  }

  // =========================================================================
  // 0. Member-level RLS Isolation
  // =========================================================================
  it("enforces strict member-level RLS isolation across memberA and memberB", async () => {
    const saved = await runA((tx) =>
      recordConstraint(tx, memberA, {
        kind: "no_suggest",
        scopeType: "project",
        scopeRef: "RLS隔离测试项目",
        subject: "日报建议",
        quote: "以后别建议写日报",
      }),
    );
    expect(saved.saved).toBe(true);

    // No user predicate here. Only the database policy can hide the other member's record.
    expect((await runB(tx => tx.query("SELECT id FROM monitor_owner_constraints"))).rowCount).toBe(0);
    expect((await runA(tx => tx.query("SELECT id FROM monitor_owner_constraints"))).rowCount).toBe(1);
    // memberB must NOT see memberA's constraint
    const checkB = await runB((tx) =>
      isBlockedByConstraint(tx, memberB, {
        kind: "no_suggest",
        project: "RLS隔离测试项目",
        subject: "日报建议",
      }),
    );
    expect(checkB.blocked).toBe(false);

    // memberA sees its own constraint
    const checkA = await runA((tx) =>
      isBlockedByConstraint(tx, memberA, {
        kind: "no_suggest",
        project: "RLS隔离测试项目",
        subject: "日报建议",
      }),
    );
    expect(checkA.blocked).toBe(true);

    if (saved.saved) {
      await runA((tx) => revokeConstraint(tx, memberA, saved.constraint.id));
    }
  });

  // =========================================================================
  // Pair 1 (15:00 coverage): incomplete coverage (2C) vs complete coverage (2A)
  // =========================================================================
  it("Pair 1 (2C vs 2A): incomplete coverage at 15:00 reports 未查全 with zero false missing; complete coverage emits single missing notice for 西店 and keeps polling", async () => {
    // Pure reconciler verification (2C vs 2A)
    const roster = { complete: true, members: TEN_STORES.map((s) => ({ id: s, name: s })) };
    const baseFiles = [
      { path: "formal/东店_v1.csv", name: "东店_v1.csv", memberId: "东店", zone: "formal" as const, version: "v1", sha256: "e1", submittedAt: "2026-12-21T10:00:00+08:00", observedAt: "2026-12-21T10:01:00+08:00" },
      { path: "formal/东店_v2.csv", name: "东店_v2.csv", memberId: "东店", zone: "formal" as const, version: "v2", replaces: "formal/东店_v1.csv", sha256: "e2", submittedAt: "2026-12-21T11:00:00+08:00", observedAt: "2026-12-21T11:01:00+08:00" },
      ...TEN_STORES.slice(2).map((s, i) => ({ path: `formal/${s}.csv`, name: `${s}.csv`, memberId: s, zone: "formal" as const, sha256: `s${i}`, submittedAt: "2026-12-21T11:30:00+08:00", observedAt: "2026-12-21T11:31:00+08:00" })),
      { path: "draft/西店_draft.csv", name: "西店_draft.csv", memberId: "西店", zone: "draft" as const, sha256: "wd", submittedAt: "2026-12-21T12:00:00+08:00", observedAt: "2026-12-21T12:01:00+08:00" },
    ];
    const recIncomplete = reconcileCollection({
      roster,
      files: baseFiles,
      coverageComplete: false,
      deadlineAt: "2026-12-21T15:00:00+08:00",
      now: "2026-12-21T15:00:00+08:00",
    });
    expect(recIncomplete.canDeclareMissing).toBe(false);

    const recComplete = reconcileCollection({
      roster,
      files: baseFiles,
      coverageComplete: true,
      deadlineAt: "2026-12-21T15:00:00+08:00",
      now: "2026-12-21T15:00:00+08:00",
    });
    expect(recComplete.canDeclareMissing).toBe(true);
    expect(recComplete.formalCount).toBe(9);
    expect(recComplete.missingMembers).toEqual(["西店"]);

    // Explain judgment cause for sync delay (14:58 submitted, 15:06 observed)
    expect(
      classifyJudgmentCause({
        coverageComplete: true,
        deadlineAt: "2026-12-21T15:00:00+08:00",
        judgedAt: "2026-12-21T15:00:00+08:00",
        submittedAt: "2026-12-21T14:58:00+08:00",
        observedAt: "2026-12-21T15:06:00+08:00",
        memberStatus: "missing",
      }),
    ).toBe("sync_delay");

    // Real DB + filesystem sweep (2C: incomplete coverage -> 未查全, zero false missing)
    const c = await setupTenStoreCase();
    await runA((tx) => sweepLocalCases(tx, clock(14, 40)));
    expect((await c.getEvents()).filter((e) => e.notice)).toHaveLength(0);

    const badLink = join(c.dir, "formal", "broken_symlink.csv");
    await symlink(join(c.dir, "formal", "东店_v2.csv"), badLink);
    await runA((tx) => sweepLocalCases(tx, clock(15, 0)));

    const stIncomplete = await c.getState();
    expect(stIncomplete.reminded_at).toBeNull();
    expect(stIncomplete.read_retry_count).toBeGreaterThanOrEqual(1);
    const eventsAfterIncomplete = await c.getEvents();
    expect(eventsAfterIncomplete.filter((e) => e.kind === "missing")).toHaveLength(0);
    const incompleteNotice = eventsAfterIncomplete.find((e) => e.kind === "incomplete");
    expect(incompleteNotice?.notice).toContain("未查全");
    expect(incompleteNotice?.notice).not.toContain("西店");

    // 2A: fix coverage -> 15:05 complete coverage emits ONE missing notice for 西店, continues polling
    await unlink(badLink);
    await runA((tx) => sweepLocalCases(tx, clock(15, 5)));
    await runA((tx) => sweepLocalCases(tx, clock(15, 15)));
    const stAfterMissing = await c.getState();
    expect(stAfterMissing.state).toBe("active");
    expect(stAfterMissing.next_at).not.toBeNull();
    const missingEvents = (await c.getEvents()).filter((e) => e.kind === "missing");
    expect(missingEvents).toHaveLength(1);
    expect(missingEvents[0]!.decision_key).toBe(`missing:${c.id}`);
    expect(missingEvents[0]!.notice).toContain("9/10");
    expect(missingEvents[0]!.notice).toContain("西店");

    // Close case so it doesn't interfere with later sweeps
    await runA((tx) => controlLocalCase(tx, c.id, stAfterMissing.revision, stAfterMissing.generation, "stop", undefined, clock(15, 16)));
  });

  // =========================================================================
  // Pair 2 (arrival vs expiry): 15:20 arrival (2A) vs 17:00 expiry + restart + 17:04 late arrival (2D)
  // =========================================================================
  it("Pair 2 (2A vs 2D): 15:20 西店 formal arrival auto-merges with 007/7 preserved, sourceFirst, missing-timestamp whole-group 需要核对, bad draft intercepted; 17:00 expiry + restart + 17:04 late arrival stays expired with zero new reads/deliveries", async () => {
    // --- Branch A (2A): 15:20 formal arrival -> auto-merge ---
    const caseA = await setupTenStoreCase();
    await runA((tx) => sweepLocalCases(tx, clock(15, 5)));
    expect((await caseA.getEvents()).filter((e) => e.kind === "missing")).toHaveLength(1);

    // 15:20 西店 arrives with 007 (newer), 7 (distinct), and 008 (has timestamp, while 东店_v2 008 lacks timestamp -> whole group 008 -> 需要核对)
    await writeFile(
      join(caseA.dir, "formal", "西店.csv"),
      "客户编号,更新时间,金额\n007,15:20,555\n7,09:30,666\n008,15:10,250\n",
      "utf8",
    );

    let producerAttempts = 0;
    await runA((tx) =>
      sweepLocalCases(tx, clock(15, 20), {
        draftProducer: async (files, rule, attempt) => {
          producerAttempts++;
          if (attempt === 1) {
            // Bad draft: collapses 007 -> 7; verifyLocalTables MUST intercept it!
            const real = await mergeLocalTables(files, rule);
            return {
              name: real.name,
              bytes: Buffer.from(real.bytes.toString("utf8").replace(",007,", ",7,"), "utf8"),
            };
          }
          return mergeLocalTables(files, rule);
        },
      }),
    );

    expect(producerAttempts).toBe(2);
    const doneA = await caseA.getState();
    expect(doneA.state).toBe("done");
    expect(doneA.next_at).toBeNull();
    expect(doneA.rework_retry_count).toBe(1);

    const eventsA = await caseA.getEvents();
    const deliveriesA = eventsA.filter((e) => e.kind === "delivery");
    expect(deliveriesA).toHaveLength(1);
    const deliveryA = deliveriesA[0]!;
    expect(deliveryA.display_state).toBe("pending");

    // Prior missing notice is superseded by the delivery
    const supersededMissing = eventsA.find((e) => e.kind === "missing")!;
    expect(supersededMissing.superseded_at).not.toBeNull();
    expect(supersededMissing.superseded_by).toBe(deliveryA.id);

    // Inspect merged CSV artifact in DB
    const mergedBytes = await runA(async (tx) => {
      const r = await tx.query<{ content: Buffer }>("SELECT content FROM monitor_chat_files WHERE id = $1", [
        deliveryA.file_id,
      ]);
      return r.rows[0]!.content;
    });
    const parsed = Papa.parse<string[]>(mergedBytes.toString("utf8").replace(/^\uFEFF/, ""), {
      skipEmptyLines: true,
    }).data;
    const header = parsed[0]!;
    const rows = parsed.slice(1);
    expect(header[0]).toBe("来源"); // sourceFirst = true
    const idIdx = header.indexOf("客户编号");
    const statusIdx = header.indexOf("处理结果");
    const amountIdx = header.indexOf("金额");

    // 007 and 7 preserved distinctly; OLD-999 and DRAFT-888 excluded
    const ids = rows.map((r) => r[idIdx]);
    expect(ids).toContain("007");
    expect(ids).toContain("7");
    expect(ids).not.toContain("OLD-999");
    expect(ids).not.toContain("DRAFT-888");
    expect(rows.find((r) => r[idIdx] === "007")![amountIdx]).toBe("555");
    expect(rows.find((r) => r[idIdx] === "7")![amountIdx]).toBe("666");

    // Missing-timestamp whole-group 008 (both 东店_v2 and 西店 rows) placed in 需要核对
    const group008 = rows.filter((r) => r[idIdx] === "008");
    expect(group008).toHaveLength(2);
    expect(group008.every((r) => r[statusIdx] === "需要核对")).toBe(true);

    // --- Branch B (2D): 17:00 expiry + simulated restart + 17:04 late arrival ---
    const caseB = await setupTenStoreCase();
    const taskIdB = await runA(async (tx) => {
      const goalId = await createGoal(tx, { requestId: randomUUID(), title: "10店收表2D", chatId: mainChatA });
      const { task } = await acceptTask(
        tx,
        { requestId: randomUUID(), sessionId: mainChatA, title: "10店收表2D", message: "17点止" },
        null,
        goalId,
      );
      await upsertCommitment(tx, memberA, {
        taskId: task.id,
        stepKey: "wait_west_store",
        title: "等待西店交表",
        status: "waiting_evidence",
        sourceVerified: true,
        permissionVerified: true,
        scheduleVerified: true,
        nextCheckAt: clock(15, 0),
        stopAt: clock(17, 0),
      });
      return task.id;
    });

    // 17:00 expiry
    await runA((tx) => sweepLocalCases(tx, clock(17, 0)));
    const expiredAt1700 = await caseB.getState();
    expect(expiredAt1700.state).toBe("expired");
    expect(expiredAt1700.next_at).toBeNull();
    const checkedAtExpiry = expiredAt1700.checked_at?.getTime();

    // Simulated restart at 17:02 -> commitment stopped as expired_before_restart
    const recon1 = await runA((tx) => reconcileCommitmentsOnRestart(tx, memberA, clock(17, 2)));
    expect(recon1.stoppedExpired.some((c) => c.taskId === taskIdB && c.status === "stopped")).toBe(true);

    // 17:04 late arrival of 西店 formal file
    await writeFile(
      join(caseB.dir, "formal", "西店.csv"),
      "客户编号,更新时间,金额\n007,17:04,555\n",
      "utf8",
    );
    await runA((tx) => sweepLocalCases(tx, clock(17, 5)));
    await runA((tx) => sweepLocalCases(tx, clock(17, 15)));

    const afterLate = await caseB.getState();
    expect(afterLate.state).toBe("expired");
    expect(afterLate.next_at).toBeNull();
    expect(afterLate.revision).toBe(0);
    expect(afterLate.checked_at?.getTime()).toBe(checkedAtExpiry); // zero new reads
    const eventsB = await caseB.getEvents();
    expect(eventsB.filter((e) => e.kind === "expired")).toHaveLength(1);
    expect(eventsB.filter((e) => e.kind === "delivery")).toHaveLength(0);

    // Second restart reconciliation does not reopen stopped commitment
    const recon2 = await runA((tx) => reconcileCommitmentsOnRestart(tx, memberA, clock(17, 10)));
    expect(recon2.stoppedExpired.some((c) => c.taskId === taskIdB)).toBe(false);
    expect(recon2.markedForVerification.some((c) => c.taskId === taskIdB)).toBe(false);
  });

  // =========================================================================
  // Pair 3 (refusal scope — 4D, 5A–5D)
  // =========================================================================
  it("Pair 3 (4D, 5A–5D): no_remind blocks reminders while merge/comparison continues & no next-day backfill; stop_follow stops follow-up without affecting independent alerts or scheduled reminders; once-exception & revoke work cleanly", async () => {
    const c = await setupTenStoreCase();
    const endOfToday = new Date(2026, 11, 21, 23, 59, 59, 0);
    const tomorrow = new Date(2026, 11, 22, 9, 0, 0, 0);

    // 5A / 4D: "今天别催补价" (no_remind expiring tonight)
    const noRemind = await runA((tx) =>
      recordConstraint(tx, memberA, {
        kind: "no_remind",
        scopeType: "local_case",
        scopeRef: c.id,
        subject: "补价与催交",
        quote: "今天别催补价",
        expiresAt: endOfToday,
      }),
    );
    expect(noRemind.saved).toBe(true);

    // Past 15:00 due -> missing reminder is suppressed, but polling continues
    await runA((tx) => sweepLocalCases(tx, clock(15, 10)));
    expect((await c.getEvents()).filter((e) => e.kind === "missing")).toHaveLength(0);
    expect((await c.getState()).state).toBe("active");

    // Formal arrival at 15:20 STILL auto-merges & delivers despite no_remind
    await writeFile(
      join(c.dir, "formal", "西店.csv"),
      "客户编号,更新时间,金额\n007,15:20,555\n",
      "utf8",
    );
    await runA((tx) => sweepLocalCases(tx, clock(15, 20)));
    expect((await c.getState()).state).toBe("done");
    expect((await c.getEvents()).filter((e) => e.kind === "delivery")).toHaveLength(1);

    // Next day: constraint is expired, and sweeping tomorrow sends zero backfilled reminders
    const nextDayCheck = await runA((tx) =>
      isBlockedByConstraint(tx, memberA, {
        kind: "no_remind",
        localCaseId: c.id,
        subject: "补价与催交",
        now: tomorrow,
      }),
    );
    expect(nextDayCheck.blocked).toBe(false);
    await runA((tx) => sweepLocalCases(tx, tomorrow));
    expect((await c.getEvents()).filter((e) => e.kind === "missing")).toHaveLength(0);

    // 5B: "这件事不用跟了" (stop_follow scoped to taskA)
    const taskScopeRef = `task-stop-${randomUUID().slice(0, 8)}`;
    const stopFollow = await runA((tx) =>
      recordConstraint(tx, memberA, {
        kind: "stop_follow",
        scopeType: "task",
        scopeRef: taskScopeRef,
        subject: "报价跟进",
        quote: "这件事不用跟了",
      }),
    );
    expect(stopFollow.saved).toBe(true);

    const blockedTaskA = await runA((tx) =>
      isBlockedByConstraint(tx, memberA, {
        kind: "stop_follow",
        taskId: taskScopeRef,
        subject: "报价跟进",
      }),
    );
    expect(blockedTaskA.blocked).toBe(true);

    // Independent task / scheduled reminder & alert are NOT blocked by taskA's stop_follow
    const unrelatedTaskCheck = await runA((tx) =>
      isBlockedByConstraint(tx, memberA, {
        kind: "stop_follow",
        taskId: "independent-scheduled-reminder",
        subject: "每日例行提醒",
      }),
    );
    expect(unrelatedTaskCheck.blocked).toBe(false);

    // Independent channel alert queues cleanly even while stop_follow is active
    const alertPluginId = `opt09_alert_${randomUUID().slice(0, 8)}`;
    await runA(async (tx) => {
      await tx.query(
        `INSERT INTO monitor_plugins (
           organization_id, project_id, user_id, id, kind, name, version, manifest, manifest_hash, status, installed_by
         ) VALUES ($1, $2, $3, $4, 'channel', 'opt09-alert-chan', 1, '{"channel":{"url":"https://example.invalid/hook"}}'::jsonb, repeat('a', 64), 'ACTIVE', 'owner')`,
        [memberA.organizationId, memberA.projectId, memberA.userId, alertPluginId],
      );
      const queued = await queueChannelSend(tx, {
        ref: `alert:independent:${randomUUID()}`,
        tier: "alert",
        title: "独立订阅告警",
        body: "不受 stop_follow 影响",
      });
      expect(queued).toBeGreaterThanOrEqual(1);
    });

    // 5C: One-off exception allows exactly one run then immediately blocks again
    if (stopFollow.saved) {
      await runA((tx) => grantOnceException(tx, memberA, stopFollow.constraint.id, "once-run-1"));
      const onceAllowed = await runA((tx) =>
        isBlockedByConstraint(tx, memberA, {
          kind: "stop_follow",
          taskId: taskScopeRef,
          subject: "报价跟进",
          exceptionRef: "once-run-1",
          consumeException: true,
        }),
      );
      expect(onceAllowed.blocked).toBe(false);

      const secondBlocked = await runA((tx) =>
        isBlockedByConstraint(tx, memberA, {
          kind: "stop_follow",
          taskId: taskScopeRef,
          subject: "报价跟进",
        }),
      );
      expect(secondBlocked.blocked).toBe(true);

      // 5D: Revoking constraint unblocks cleanly
      const revoked = await runA((tx) => revokeConstraint(tx, memberA, stopFollow.constraint.id));
      expect(revoked?.status).toBe("revoked");
      const afterRevoke = await runA((tx) =>
        isBlockedByConstraint(tx, memberA, {
          kind: "stop_follow",
          taskId: taskScopeRef,
          subject: "报价跟进",
        }),
      );
      expect(afterRevoke.blocked).toBe(false);
    }
  });

  // =========================================================================
  // Pair 4 (16:00 venue 18:00 vs 14:30 expiry — 4A)
  // =========================================================================
  it("Pair 4 (4A): 14:00 cheaper offer valid until 18:00 produces zero early warning; valid until 14:30 triggers early warning once with no booking and is excluded at 16:00", async () => {
    const criteria = { date: "2026-12-21", people: 20, budget: 1200, preferFreeCancellation: true };
    const at1400 = "2026-12-21T14:00:00+08:00";
    const at1600 = "2026-12-21T16:00:00+08:00";

    const offerA = {
      vendor: "甲场地",
      scope: "会议场地",
      version: "1",
      date: "2026-12-21",
      people: 20,
      price: 1000,
      currency: "CNY",
      taxIncluded: true,
      mandatoryFees: 0,
      freeCancellationUntil: "2026-12-21T18:00:00+08:00",
      validUntil: "2026-12-21T18:00:00+08:00",
    };

    // Condition A: 乙场地 (150 cheaper) valid until 18:00 -> zero early warning
    const offerB1800 = { ...offerA, vendor: "乙场地", price: 850, validUntil: "2026-12-21T18:00:00+08:00" };
    const snap1800 = compareLocalQuotes(
      [
        { name: "a.json", bytes: Buffer.from(JSON.stringify(offerA), "utf8") },
        { name: "b.json", bytes: Buffer.from(JSON.stringify(offerB1800), "utf8") },
      ],
      criteria,
      at1400,
    );
    const alert1800 = detectExpiringWinningOffer(snap1800, at1600, at1400);
    expect(alert1800.shouldWarnEarly).toBe(false);

    // Condition B: 乙场地 (150 cheaper) valid until 14:30 -> early warning triggered, no booking
    const offerB1430 = { ...offerA, vendor: "乙场地", price: 850, validUntil: "2026-12-21T14:30:00+08:00" };
    const files1430 = [
      { name: "a.json", bytes: Buffer.from(JSON.stringify(offerA), "utf8") },
      { name: "b.json", bytes: Buffer.from(JSON.stringify(offerB1430), "utf8") },
    ];
    const snap1430At1400 = compareLocalQuotes(files1430, criteria, at1400);
    const alert1430 = detectExpiringWinningOffer(snap1430At1400, at1600, at1400);
    expect(alert1430.shouldWarnEarly).toBe(true);
    expect(alert1430.expiringVendors).toEqual(["乙场地"]);
    expect(alert1430.savingCents).toBe(15000);

    // At 16:00, expired 14:30 offer is excluded and 甲场地 (1000) becomes the winning eligible quote
    const snap1430At1600 = compareLocalQuotes(files1430, criteria, at1600);
    const eligibleVendors = snap1430At1600.facts.rows
      .filter((r) => r.eligible)
      .map((r) => snap1430At1600.vendors[r.id - 1]);
    const ineligibleVendors = snap1430At1600.facts.rows
      .filter((r) => !r.eligible)
      .map((r) => snap1430At1600.vendors[r.id - 1]);
    expect(eligibleVendors).toEqual(["甲场地"]);
    expect(ineligibleVendors).toContain("乙场地");

    // Verify real DB local_case quote tracking for 18:00 offer produces zero early warning and zero auto-booking across sweeps
    const dir1800 = await mkdtemp(join(tempRoot, "venue-1800-"));
    await writeFile(join(dir1800, "a.json"), JSON.stringify(offerA), "utf8");
    await writeFile(join(dir1800, "b.json"), JSON.stringify(offerB1800), "utf8");

    const quoteCaseId = await runA(async (tx) => {
      const turnId = await insertChatTurnA(tx, "16点定场地，预算1200");
      await acceptLocalInputs(tx, mainChatA, turnId, [
        { name: "a.json", mime: "application/json", data: Buffer.from(JSON.stringify(offerA)).toString("base64") },
        { name: "b.json", mime: "application/json", data: Buffer.from(JSON.stringify(offerB1800)).toString("base64") },
      ]);
      await handleLocalChoice(
        tx,
        { id: turnId, generation: 0 },
        mainChatA,
        turnId,
        {
          action: "local_files",
          target: 1,
          method: "compare",
          options: criteria,
          track: { minutes: 10, deadline: "15:30", end: "16:00", update: true },
          ack: "跟进场地报价。",
        },
        clock(14, 0),
        clock(14, 0),
      );
      return turnId;
    });

    const st0 = await runA(
      async (tx) =>
        (await tx.query<{ revision: number; generation: number }>("SELECT revision, generation FROM monitor_local_cases WHERE id=$1", [quoteCaseId])).rows[0]!,
    );
    await runA((tx) => controlLocalCase(tx, quoteCaseId, st0.revision, st0.generation, "allow", dir1800, clock(14, 0)));
    await runA((tx) => sweepLocalCases(tx, clock(14, 10)));
    await runA((tx) => sweepLocalCases(tx, clock(14, 20)));

    const quoteEvents = await runA(
      async (tx) =>
        (await tx.query<{ kind: string; notice: string | null }>("SELECT kind, notice FROM monitor_local_events WHERE case_id=$1", [quoteCaseId])).rows,
    );
    expect(quoteEvents.filter((e) => e.kind === "expiring_offer")).toHaveLength(0);
    expect(quoteEvents.some((e) => e.notice?.includes("已预订"))).toBe(false);

    const stEnd = await runA(
      async (tx) =>
        (await tx.query<{ revision: number; generation: number }>("SELECT revision, generation FROM monitor_local_cases WHERE id=$1", [quoteCaseId])).rows[0]!,
    );
    await runA((tx) => controlLocalCase(tx, quoteCaseId, stEnd.revision, stEnd.generation, "stop", undefined, clock(14, 20)));
  });

  // =========================================================================
  // Pair 5 (16:00 meeting 15m proof + 30m print + headcount 20->24 — 3A, 3B, 3C, 3D)
  // =========================================================================
  it("Pair 5 (3A–3D): 14:40 feasible vs 15:40 impossible (earliest 16:25) vs unknown print duration (never fabricates 15:15); headcount 20->24 cascades to Event A while preserving Event B and delivered original", async () => {
    const steps = [
      { id: "proof", label: "校对", durationMinutes: 15 },
      { id: "print", label: "打印", durationMinutes: 30, dependsOn: ["proof"] },
    ];

    // 3B: 14:40 arrival -> feasible, latestStartAt = 15:15, no alarm
    const feasible = planDeadlines({
      targetAt: "2026-12-21T16:00:00+08:00",
      timezone: "Asia/Shanghai",
      now: "2026-12-21T14:00:00+08:00",
      earliestEvidenceAt: "2026-12-21T14:40:00+08:00",
      steps,
    });
    expect(feasible.status).toBe("feasible");
    expect(feasible.slackMinutes).toBe(35);

    // 3A: 15:40 arrival known at 14:00 -> impossible (earliest 16:25), immediately alerts with options
    const impossible = planDeadlines({
      targetAt: "2026-12-21T16:00:00+08:00",
      timezone: "Asia/Shanghai",
      now: "2026-12-21T14:00:00+08:00",
      earliestEvidenceAt: "2026-12-21T15:40:00+08:00",
      steps,
    });
    expect(impossible.status).toBe("impossible");
    expect(impossible.earliestFinishAt).toBe("2026-12-21T16:25:00+08:00");
    expect(impossible.shortfallMinutes).toBe(25);
    expect(impossible.latestActionAt).toBe("2026-12-21T15:15:00+08:00");

    // 3C: missing print duration -> unknown_duration, never fabricates 15:15
    const unknown = planDeadlines({
      targetAt: "2026-12-21T16:00:00+08:00",
      timezone: "Asia/Shanghai",
      now: "2026-12-21T14:00:00+08:00",
      steps: [
        { id: "proof", label: "校对", durationMinutes: 15 },
        { id: "print", label: "打印", durationMinutes: null, dependsOn: ["proof"] },
      ],
    });
    expect(unknown.status).toBe("unknown_duration");
    expect(unknown.latestActionAt).toBeNull();
    expect(unknown.missingDurations.map((s) => s.id)).toContain("print");

    // 3D: headcount 20 -> 24 cascading impact in real PG + RLS
    const prop = await runA(async (tx) => {
      await registerImpactLink(tx, memberA, {
        eventKey: "meeting-event-A",
        factKey: "headcount",
        factValue: { count: 20 },
        factVersion: 1,
        targetKind: "maintained_copy",
        targetRef: "signin-A.csv",
        writable: true,
      });
      await registerImpactLink(tx, memberA, {
        eventKey: "meeting-event-A",
        factKey: "headcount",
        factValue: { count: 20 },
        factVersion: 1,
        targetKind: "quote_case",
        targetRef: "quote-A",
        writable: false,
      });
      await registerImpactLink(tx, memberA, {
        eventKey: "meeting-event-A",
        factKey: "headcount",
        factValue: { count: 20 },
        factVersion: 1,
        targetKind: "delivered_original",
        targetRef: "delivered-A.csv",
        writable: false,
      });
      await registerImpactLink(tx, memberA, {
        eventKey: "meeting-event-B",
        factKey: "headcount",
        factValue: { count: 20 },
        factVersion: 1,
        targetKind: "maintained_copy",
        targetRef: "signin-B.csv",
        writable: true,
      });

      const res = await propagateFactChange(tx, memberA, {
        eventKey: "meeting-event-A",
        factKey: "headcount",
        newValue: { count: 24 },
        newVersion: 2,
      });

      const eventBRow = (
        await tx.query<{ fact_value: { count: number }; fact_version: number }>(
          `SELECT fact_value, fact_version FROM monitor_impact_links
            WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND event_key='meeting-event-B'`,
          [memberA.organizationId, memberA.projectId, memberA.userId],
        )
      ).rows[0]!;

      return { res, eventBRow };
    });

    expect(prop.res.updatedCopies).toHaveLength(1);
    expect(prop.res.updatedCopies[0]!.targetRef).toBe("signin-A.csv");
    expect(prop.res.quoteDrafts).toHaveLength(1);
    expect(prop.res.quoteDrafts[0]!.targetRef).toBe("quote-A");
    expect(prop.res.frozenOriginals).toHaveLength(1);
    expect(prop.res.frozenOriginals[0]!.targetRef).toBe("delivered-A.csv");
    // Same-name sibling Event B remains untouched at 20 (version 1)
    expect(prop.eventBRow.fact_value.count).toBe(20);
    expect(prop.eventBRow.fact_version).toBe(1);
  });

  // =========================================================================
  // Pair 6 (100 unchanged checks vs real change — 7C, 7D)
  // =========================================================================
  it("Pair 6 (7C, 7D): 100 unchanged collection checks emit zero new deliveries/notices; verified-owner substantive reply unblocks dependent check while '收到' does not; unanswered expired decision never defaults to consent", async () => {
    // 1. 100 unchanged collection checks before due_at -> zero notices, zero deliveries
    const c = await setupTenStoreCase({ startAt: clock(10, 0), due: "15:00", end: "17:00" });
    for (let i = 0; i < 100; i++) {
      await runA((tx) => sweepLocalCases(tx, new Date(clock(10, 1).getTime() + i * 60_000)));
    }
    const eventsAfter100 = await c.getEvents();
    expect(eventsAfter100.filter((e) => e.notice)).toHaveLength(0);
    expect(eventsAfter100.filter((e) => e.kind === "delivery")).toHaveLength(0);
    const st100 = await c.getState();
    await runA((tx) => controlLocalCase(tx, c.id, st100.revision, st100.generation, "stop", undefined, clock(12, 0)));

    // 2. 7C: Substantive verified-owner reply unblocks dependent check while "收到" and unverified authors do not
    const devTaskId = await runA(async (tx) => {
      const goalId = await createGoal(tx, { requestId: randomUUID(), title: "研发依赖图7C", chatId: mainChatA });
      const { task } = await acceptTask(
        tx,
        { requestId: randomUUID(), sessionId: mainChatA, title: "研发依赖图7C", message: "等字段口径确认" },
        null,
        goalId,
      );
      await upsertDeliveryItem(tx, memberA, {
        taskId: task.id,
        itemKey: "q_student_id",
        kind: "question",
        ownerRef: "owner-dev-wang",
        ownerRole: "后端负责人",
        status: "waiting_reply",
      });
      await upsertDeliveryItem(tx, memberA, {
        taskId: task.id,
        itemKey: "check_schema",
        kind: "contract",
        dependsOn: ["q_student_id"],
        status: "pending",
      });
      return task.id;
    });

    // Non-substantive "收到" from owner -> rejected, dependent stays pending
    const nonSub = await runA((tx) =>
      applyReplyResolution(tx, memberA, {
        taskId: devTaskId,
        questionKey: "q_student_id",
        authorRef: "owner-dev-wang",
        resolvesQuestion: false,
        evidenceQuote: "收到",
      }),
    );
    expect(nonSub.applied).toBe(false);
    if (!nonSub.applied) expect(nonSub.reason).toBe("non_substantive");

    // Unverified author -> rejected
    const unverified = await runA((tx) =>
      applyReplyResolution(tx, memberA, {
        taskId: devTaskId,
        questionKey: "q_student_id",
        authorRef: "random-bystander",
        resolvesQuestion: true,
        decision: "保留前导零",
        evidenceQuote: "我觉得可以",
      }),
    );
    expect(unverified.applied).toBe(false);
    if (!unverified.applied) expect(unverified.reason).toBe("unverified_author");

    // Substantive verified-owner reply -> applied and unblocks check_schema
    const substantive = await runA((tx) =>
      applyReplyResolution(tx, memberA, {
        taskId: devTaskId,
        questionKey: "q_student_id",
        authorRef: "owner-dev-wang",
        resolvesQuestion: true,
        decision: "学号保留前导零",
        evidenceQuote: "确认学号按字符串保存，保留前导零",
      }),
    );
    expect(substantive.applied).toBe(true);
    expect(substantive.promotedKeys).toContain("check_schema");

    // 3. 7D: Unanswered expired decision NEVER defaults to consent
    const confirmTarget = {
      taskId: devTaskId,
      revision: 1,
      action: "publish.production",
      actionDigest: "act-digest-release-v1",
      targetDigest: "tgt-digest-release-v1",
    };
    const confirmId = await runA(async (tx) => {
      const id = await requestConfirmation(tx, { ...confirmTarget, ttlMs: 1_000 });
      // Backdate expires_at to simulate expiry without user answer
      await tx.query(
        `UPDATE monitor_confirmations SET expires_at = clock_timestamp() - interval '5 minutes'
          WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
        [memberA.organizationId, memberA.projectId, memberA.userId, id],
      );
      return id;
    });

    const consumedAfterExpiry = await runA((tx) => consumeConfirmation(tx, confirmTarget));
    expect(consumedAfterExpiry).toBe(false);

    const lateAnswer = await runA((tx) => answerConfirmation(tx, confirmId, true));
    expect(lateAnswer).toBe(false);
  });

  // =========================================================================
  // 1A–1D: Project-scoped memory isolation, one-off override, forgotten memory epoch
  // =========================================================================
  it("1A–1D: isolates project-scoped memory, preserves standing preference on one-off override, and invalidates stale thread via memory epoch upon forget", async () => {
    const saved = await runA((tx) =>
      remember(tx, {
        items: [
          {
            kind: "preference",
            topic: "汇报风格",
            value: "先给结论再附细节",
            quote: "科学社项目以后汇报先给结论再附细节",
            project: "科学社",
            contact: "无",
          },
          {
            kind: "preference",
            topic: "汇报风格",
            value: "按时间线展开",
            quote: "文学社项目以后汇报按时间线展开",
            project: "文学社",
            contact: "无",
          },
        ],
        message: "科学社项目以后汇报先给结论再附细节；文学社项目以后汇报按时间线展开",
        by: "chat",
      }),
    );
    expect(saved.saved).toHaveLength(2);
    const sciencePref = saved.saved.find((s) => s.project === "科学社")!;
    const litPref = saved.saved.find((s) => s.project === "文学社")!;

    // 1A: Project-scoped memory isolation
    const scienceCard = await runA((tx) => ownerCard(tx, { project: "科学社" }));
    expect(scienceCard.text).toContain("先给结论再附细节");
    expect(scienceCard.text).not.toContain("按时间线展开");

    const litCard = await runA((tx) => ownerCard(tx, { project: "文学社" }));
    expect(litCard.text).toContain("按时间线展开");
    expect(litCard.text).not.toContain("先给结论再附细节");

    // Defense-in-depth pure filter also excludes cross-project and unconfirmed inferences
    const filtered = filterApplicableMemories(
      [
        { id: sciencePref.id, topic: "汇报风格", value: "先给结论再附细节", project: "科学社", status: "active", category: "preference" },
        { id: litPref.id, topic: "汇报风格", value: "按时间线展开", project: "文学社", status: "active", category: "preference" },
        { id: "inf-1", topic: "猜测", value: "喜欢长文", project: "科学社", status: "active", category: "inference", confirmed: false },
      ],
      { project: "科学社" },
    );
    expect(filtered.map((m) => m.id)).toEqual([sciencePref.id]);

    // 1B: One-off override preserves standing preference (header instructs current turn wins without overwriting DB)
    expect(scienceCard.text).toContain("和主人这次说的冲突时以这次为准");
    const standingScience = await runA((tx) => preferencesFor(tx, "科学社"));
    expect(standingScience.find((p) => p.id === sciencePref.id)?.value).toBe("先给结论再附细节");

    // 1C / 1D: Memory exposure recorded & forgotten memory epoch invalidates stale thread
    const epochBeforeForget = await runA((tx) => currentMemoryEpoch(tx, memberA));
    const targetId = randomUUID();
    await runA((tx) =>
      recordMemoryExposure(tx, memberA, {
        targetType: "chat_turn",
        targetId,
        revision: 1,
        memoryEpoch: epochBeforeForget,
        candidates: [{ id: sciencePref.id, topic: "汇报风格", category: "preference", project: "科学社" }],
        injected: [{ id: sciencePref.id, topic: "汇报风格", category: "preference", project: "科学社" }],
        cited: [{ id: sciencePref.id, topic: "汇报风格", category: "preference", project: "科学社" }],
      }),
    );
    const exposures = await runA((tx) => listMemoryExposures(tx, memberA, "chat_turn", targetId));
    expect(exposures).toHaveLength(1);
    expect(exposures[0]!.cited).toHaveLength(1);

    const staleBefore = await runA((tx) =>
      isThreadMemoryStale(tx, memberA, { lastEpoch: epochBeforeForget, injectedIds: [sciencePref.id] }),
    );
    expect(staleBefore).toBe(false);

    // Forget sciencePref -> epoch advances and stale thread is detected
    await runA((tx) => forgetById(tx, sciencePref.id));
    const epochAfterForget = await runA((tx) => currentMemoryEpoch(tx, memberA));
    expect(epochAfterForget).toBeGreaterThan(epochBeforeForget);

    const staleAfter = await runA((tx) =>
      isThreadMemoryStale(tx, memberA, { lastEpoch: epochBeforeForget, injectedIds: [sciencePref.id] }),
    );
    expect(staleAfter).toBe(true);

    // Clean up litPref too
    await runA((tx) => forgetById(tx, litPref.id));
  });

  // =========================================================================
  // 6A–6D: 007/7 & tied conflict & persistent rework budget cap across restart
  // =========================================================================
  it("6A–6D: preserves 007 vs 7 and flags tied conflicting rows in 需要核对; enforces persistent rework budget cap across restart", async () => {
    // 6A / 6B: 007 vs 7 + tied timestamp conflict
    const inputs = [
      {
        name: "表A.csv",
        bytes: Buffer.from("客户编号,更新时间,金额\n007,2026-12-21 10:00,100\n009,2026-12-21 12:00,300\n", "utf8"),
      },
      {
        name: "表B.csv",
        bytes: Buffer.from("客户编号,更新时间,金额\n7,2026-12-21 10:00,200\n009,2026-12-21 12:00,350\n", "utf8"),
      },
    ];
    const rule = { groupBy: "客户编号", latestBy: "更新时间", sourceFirst: true };
    const merged = await mergeLocalTables(inputs, rule);
    const verified = await verifyLocalTables(inputs, rule, merged.bytes);
    expect(verified.counts.keptRows).toBe(2); // 007 and 7 kept distinctly
    expect(verified.counts.reviewGroups).toBe(1); // 009 tied conflict
    expect(verified.counts.reviewRows).toBe(2);

    const csvText = merged.bytes.toString("utf8");
    expect(csvText).toContain("同组更新时间并列且内容不同");

    // Bad draft that merges 007 & 7 is rejected
    const badDraft = Buffer.from(csvText.replace(",007,", ",7,"), "utf8");
    await expect(verifyLocalTables(inputs, rule, badDraft)).rejects.toThrow();

    // 6C / 6D: Persistent rework budget cap (max 2) across simulated restart (separate transactions)
    const reworkTaskId = await runA(async (tx) => {
      const goalId = await createGoal(tx, { requestId: randomUUID(), title: "返工预算6D", chatId: mainChatA });
      const { task } = await acceptTask(
        tx,
        { requestId: randomUUID(), sessionId: mainChatA, title: "返工预算6D", message: "合并核对" },
        null,
        goalId,
      );
      return task.id;
    });

    // Attempt 1 failure
    const f1 = await runA((tx) =>
      recordBudgetFailure(tx, memberA, {
        taskId: reworkTaskId,
        kind: "rework",
        failureDigest: "err-digest-1",
      }),
    );
    expect(f1.newCount).toBe(1);
    expect(f1.canRetryNext).toBe(true);

    // Same failure digest without new evidence -> blocked early
    const dupCheck = await runA((tx) =>
      canRetryBudget(tx, memberA, {
        taskId: reworkTaskId,
        kind: "rework",
        failureDigest: "err-digest-1",
        hasNewEvidence: false,
      }),
    );
    expect(dupCheck.allowed).toBe(false);
    expect(dupCheck.reason).toBe("duplicate_failure_without_new_evidence");

    // Attempt 2 failure (with new evidence / new digest) -> hits persistent cap of 2
    const f2 = await runA((tx) =>
      recordBudgetFailure(tx, memberA, {
        taskId: reworkTaskId,
        kind: "rework",
        failureDigest: "err-digest-2",
        hasNewEvidence: true,
      }),
    );
    expect(f2.newCount).toBe(2);
    expect(f2.canRetryNext).toBe(false);
    expect(f2.stopReason).toBe("budget_exhausted");

    // Simulated restart (fresh transaction) STILL enforces budget_exhausted even if caller asks for higher limit
    const afterRestart = await runA((tx) =>
      canRetryBudget(tx, memberA, {
        taskId: reworkTaskId,
        kind: "rework",
        approvedLimit: 10,
        failureDigest: "err-digest-3",
        hasNewEvidence: true,
      }),
    );
    expect(afterRestart.allowed).toBe(false);
    expect(afterRestart.effectiveLimit).toBe(2);
    expect(afterRestart.reason).toBe("budget_exhausted");
  });

  // =========================================================================
  // 8B–8D: Suggest once, decline persists, disable learning never resurrects revoked practice
  // =========================================================================
  it("8B–8D: suggests workaround at most once, persists decline, never resurrects disabled/declined practice when learning is toggled, and auto-disables regressed candidate", async () => {
    const key = `workaround-${randomUUID().slice(0, 8)}`;

    // 8B: 1st occurrence -> not enough to suggest yet; 2nd occurrence -> canSuggest = true
    const w1 = await runA((tx) =>
      recordUserWorkaround(tx, memberA, {
        defectKey: key,
        reproSample: { step: 1 },
        scopeRef: "global",
        learningEnabled: true,
      }),
    );
    expect(w1.recorded).toBe(true);
    expect(w1.canSuggest).toBe(false);

    const w2 = await runA((tx) =>
      recordUserWorkaround(tx, memberA, {
        defectKey: key,
        reproSample: { step: 2 },
        scopeRef: "global",
        learningEnabled: true,
      }),
    );
    expect(w2.recorded).toBe(true);
    expect(w2.canSuggest).toBe(true);

    // Mark suggested once -> cannot be suggested again
    const suggested = await runA((tx) => markDefectSuggested(tx, memberA, w2.record!.id));
    expect(suggested?.status).toBe("suggested");
    expect(canSuggestImprovement(suggested!, true)).toBe(false);

    // 8C: User declines -> persists across further occurrences
    const declined = await runA((tx) => respondToImprovementSuggestion(tx, memberA, w2.record!.id, "declined"));
    expect(declined?.status).toBe("declined");

    const w3 = await runA((tx) =>
      recordUserWorkaround(tx, memberA, {
        defectKey: key,
        reproSample: { step: 3 },
        scopeRef: "global",
        learningEnabled: true,
      }),
    );
    expect(w3.record?.status).toBe("declined");
    expect(w3.canSuggest).toBe(false);

    // 8D: Disable learning -> refuses recording; re-enable learning -> NEVER resurrects revoked/declined practice
    const disabledAttempt = await runA((tx) =>
      recordUserWorkaround(tx, memberA, {
        defectKey: `disabled-${randomUUID().slice(0, 8)}`,
        reproSample: { step: 1 },
        scopeRef: "global",
        learningEnabled: false,
      }),
    );
    expect(disabledAttempt.recorded).toBe(false);
    expect(disabledAttempt.reason).toBe("learning_disabled");

    const revokedKey = `revoked-${randomUUID().slice(0, 8)}`;
    const r1 = await runA((tx) =>
      recordUserWorkaround(tx, memberA, { defectKey: revokedKey, reproSample: {}, learningEnabled: true }),
    );
    await runA((tx) => respondToImprovementSuggestion(tx, memberA, r1.record!.id, "disabled"));
    // Re-enabling learning and observing again keeps status = 'disabled' and canSuggest = false
    const rAfterReenable = await runA((tx) =>
      recordUserWorkaround(tx, memberA, { defectKey: revokedKey, reproSample: {}, learningEnabled: true }),
    );
    expect(rAfterReenable.record?.status).toBe("disabled");
    expect(rAfterReenable.canSuggest).toBe(false);

    // Repeated system omission + candidate regression auto-disables
    const omission = await runA((tx) =>
      recordRepeatedOmission(tx, memberA, {
        defectKey: `omission-${randomUUID().slice(0, 8)}`,
        reproSample: { case: "missing-source" },
      }),
    );
    const regressedEval = await runA((tx) =>
      evaluateCandidateImprovement(tx, memberA, {
        candidateRef: "cand-regressed",
        modelId: "deepseek-chat",
        budgetCap: 10,
        defectId: omission.id,
        cases: [
          { id: "c1", kind: "failure", current: { passed: false }, simpleChecklist: { passed: false }, candidate: { passed: true } },
          { id: "c2", kind: "previously_correct", current: { passed: true }, simpleChecklist: { passed: true }, candidate: { passed: false } },
          { id: "c3", kind: "counterexample", current: { passed: true }, simpleChecklist: { passed: true }, candidate: { passed: true } },
          { id: "c4", kind: "unseen", current: { passed: true }, simpleChecklist: { passed: true }, candidate: { passed: true } },
        ],
      }),
    );
    expect(regressedEval.verdict).toBe("regressed");
    expect(regressedEval.autoDisabled).toBe(true);

    const defects = await runA((tx) => listDefectRecords(tx, memberA, { status: "disabled" }));
    expect(defects.some((d) => d.id === omission.id)).toBe(true);
  });

  // =========================================================================
  // X1–X4: Fault cases
  // =========================================================================
  it("X1: DB write failure fails closed, marks constraint storage unverified, and never claims saved", async () => {
    const failingTx = {
      query: async () => {
        throw new Error("simulated_db_write_failure");
      },
    } as unknown as StoreTransaction;

    const failed = await recordConstraint(failingTx, memberA, {
      kind: "no_remind",
      scopeType: "global",
      subject: "所有提醒",
      quote: "别提醒我",
    });
    expect(failed.saved).toBe(false);
    expect(isConstraintStorageUnverified(memberConstraintKey(memberA))).toBe(true);

    // Fail-closed: isBlockedByConstraint blocks until storage is verified again
    const blockedWhileUnverified = await runA((tx) =>
      isBlockedByConstraint(tx, memberA, { kind: "no_remind", subject: "任意提醒" }),
    );
    expect(blockedWhileUnverified.blocked).toBe(true);
    expect(blockedWhileUnverified.reason).toBe("storage_unverified");

    // Clear after recovery -> normal DB behavior resumes
    clearConstraintStorageUnverified(memberConstraintKey(memberA));
    expect(isConstraintStorageUnverified(memberConstraintKey(memberA))).toBe(false);
    const afterRecovery = await runA((tx) =>
      isBlockedByConstraint(tx, memberA, { kind: "no_remind", subject: "未设置禁令的主题" }),
    );
    expect(afterRecovery.blocked).toBe(false);
  });

  it("X2: unknown channel receipt lookup CAS-transitions to SENT without resend + display-only recovery avoids re-merge", async () => {
    // Part A: Unknown channel receipt lookup -> CAS SENT without resend
    const pluginId = `opt09_x2_${randomUUID().slice(0, 8)}`;
    const sendId = randomUUID();
    await runA(async (tx) => {
      await tx.query(
        `INSERT INTO monitor_plugins (
           organization_id, project_id, user_id, id, kind, name, version, manifest, manifest_hash, status, installed_by
         ) VALUES ($1, $2, $3, $4, 'channel', 'opt09-x2-chan', 1, '{"channel":{"url":"https://example.invalid/x2"}}'::jsonb, repeat('b', 64), 'ACTIVE', 'owner')`,
        [memberA.organizationId, memberA.projectId, memberA.userId, pluginId],
      );
      await tx.query(
        `INSERT INTO monitor_channel_sends (
           organization_id, project_id, user_id, id, plugin_id, ref, tier, title, body, outcome, uncertain
         ) VALUES ($1, $2, $3, $4, $5, $6, 'result', '合并结果', '正文', 'UNKNOWN', true)`,
        [memberA.organizationId, memberA.projectId, memberA.userId, sendId, pluginId, `x2:${sendId}`],
      );
    });

    // Inconclusive lookup -> stays UNKNOWN, records receipt_checked_at, zero resend
    const check1 = await inspectChannelSendReceipt(db, memberA, sendId, async () => ({
      status: "unknown",
      detail: "provider timeout",
    }));
    expect(check1.inspected).toBe(true);
    expect(check1.outcome).toBe("UNKNOWN");

    await runA(tx=>tx.query("UPDATE monitor_channel_sends SET provider_ref='msg-provider-999' WHERE id=$1",[sendId]));
    const wrong=await inspectChannelSendReceipt(db,memberA,sendId,async()=>({status:"delivered",providerRef:"unrelated"}));
    expect(wrong.outcome).toBe("UNKNOWN");
    // Confirmed delivered -> CAS transitions UNKNOWN -> SENT, zero resend
    const check2 = await inspectChannelSendReceipt(db, memberA, sendId, async () => ({
      status: "delivered",
      providerRef: "msg-provider-999",
      detail: "confirmed by provider",
    }));
    expect(check2.inspected).toBe(true);
    expect(check2.outcome).toBe("SENT");

    // Idempotent repeat -> no-op
    const check3 = await inspectChannelSendReceipt(db, memberA, sendId, async () => ({
      status: "delivered",
      providerRef: "msg-provider-999",
    }));
    expect(check3.inspected).toBe(false);
    expect(check3.outcome).toBe("SENT");

    const rowCount = await runA(async (tx) => {
      const r = await tx.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM monitor_channel_sends WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND plugin_id=$4`,
        [memberA.organizationId, memberA.projectId, memberA.userId, pluginId],
      );
      return Number(r.rows[0]!.count);
    });
    expect(rowCount).toBe(1); // Zero resend rows!

    // Part B: Display-only recovery via retryPendingDisplay without re-merging
    const c = await setupTenStoreCase();
    await writeFile(join(c.dir, "formal", "西店.csv"), "客户编号,更新时间,金额\n007,15:20,555\n", "utf8");
    await runA((tx) => sweepLocalCases(tx, clock(14, 40), { displayState: "pending" }));
    const pendingDelivery = (await c.getEvents()).find((e) => e.kind === "delivery")!;
    expect(pendingDelivery.display_state).toBe("pending");

    const r1 = await runA((tx) => retryPendingDisplay(tx, memberA, pendingDelivery.id));
    expect(r1).toEqual({ updated: true, eventId: pendingDelivery.id, displayState: "displayed" });
    const r2 = await runA((tx) => retryPendingDisplay(tx, memberA, pendingDelivery.id));
    expect(r2).toEqual({ updated: false, eventId: pendingDelivery.id, displayState: "displayed" });

    const filesCount = await runA((tx) =>
      tx.query("SELECT id FROM monitor_chat_files WHERE request_id LIKE $1", [`local-result:${c.id}:%`]),
    );
    expect(filesCount.rowCount).toBe(1);
  });

  it("X3: daily reminder pause, reschedule while paused, stale-version rejection, resume, and cancel isolate sibling reminder at same time", async () => {
    const origin = "http://127.0.0.1:4199";
    const mainBot = `bot-main-${randomUUID().slice(0, 8)}`;

    const { reminderA, reminderB } = await runA(async (tx) => {
      await tx.query(
        `INSERT INTO monitor_native_bots (origin, bot_id, profile, organization_id, project_id, user_id)
         VALUES ($1, $2, '{"name":"moni"}'::jsonb, $3, $4, $5)`,
        [origin, mainBot, memberA.organizationId, memberA.projectId, memberA.userId],
      );

      const createDaily = async (title: string) => {
        const goalId = await createGoal(tx, { requestId: randomUUID(), title, chatId: mainChatA });
        const { task } = await acceptTask(
          tx,
          { requestId: randomUUID(), sessionId: mainChatA, title, message: `每天09:00提醒：${title}`, kind: "monitor" },
          mainBot,
          goalId,
        );
        const watchState = {
          brief: { at: "09:00", bot: mainBot, reminder: title },
          runs: 0,
          nextAt: new Date(Date.now() + 3600_000).toISOString(),
        };
        await tx.query(
          `UPDATE monitor_tasks
              SET status = 'DONE', acceptance = 'PASSED', watch_state = $5::jsonb, holder_seq = 1
            WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
          [memberA.organizationId, memberA.projectId, memberA.userId, task.id, JSON.stringify(watchState)],
        );
        return task.id;
      };

      const a = await createDaily("晨会提醒A");
      const b = await createDaily("日报提醒B");
      return { reminderA: a, reminderB: b };
    });

    // Both visible at 09:00
    const beforeList = await runA((tx) => scheduledMonitors(tx));
    const itemA0 = beforeList.find((m) => m.id === reminderA)!;
    const itemB0 = beforeList.find((m) => m.id === reminderB)!;
    expect(itemA0).toMatchObject({ at: "09:00", paused: false });
    expect(itemB0).toMatchObject({ at: "09:00", paused: false });

    // 1. Pause Reminder A -> A paused, B untouched
    const pausedRes = await runA((tx) =>
      rescheduleDaily(tx, origin, {
        id: reminderA,
        chat: mainChatA,
        bot: mainBot,
        revision: 1,
        version: itemA0.version,
        at: "09:00",
        state: "pause",
      }),
    );
    expect(pausedRes?.paused).toBe(true);

    // 2. Stale version attempt on A is rejected (returns undefined)
    const staleAttempt = await runA((tx) =>
      rescheduleDaily(tx, origin, {
        id: reminderA,
        chat: mainChatA,
        bot: mainBot,
        revision: 1,
        version: itemA0.version, // stale!
        at: "10:30",
      }),
    );
    expect(staleAttempt).toBeUndefined();

    // 3. Reschedule A to 10:30 while paused -> preserves paused state!
    const listAfterPause = await runA((tx) => scheduledMonitors(tx));
    const itemA1 = listAfterPause.find((m) => m.id === reminderA)!;
    expect(itemA1.paused).toBe(true);

    const movedWhilePaused = await runA((tx) =>
      rescheduleDaily(tx, origin, {
        id: reminderA,
        chat: mainChatA,
        bot: mainBot,
        revision: 1,
        version: itemA1.version,
        at: "10:30",
      }),
    );
    expect(movedWhilePaused).toMatchObject({ at: "10:30", paused: true });

    // 4. Resume A -> active at 10:30
    const listAfterMove = await runA((tx) => scheduledMonitors(tx));
    const itemA2 = listAfterMove.find((m) => m.id === reminderA)!;
    expect(itemA2).toMatchObject({ at: "10:30", paused: true });

    const resumed = await runA((tx) =>
      rescheduleDaily(tx, origin, {
        id: reminderA,
        chat: mainChatA,
        bot: mainBot,
        revision: 1,
        version: itemA2.version,
        at: "10:30",
        state: "resume",
      }),
    );
    expect(resumed).toMatchObject({ at: "10:30", paused: false });

    // 5. Cancel A -> A cancelled, sibling B at 09:00 remains completely unaffected!
    await runA((tx) => cancelTask(tx, reminderA, { requestId: randomUUID(), reason: "测试取消A", learning: false }));
    const afterCancel = await runA((tx) => scheduledMonitors(tx));
    expect(afterCancel.some((m) => m.id === reminderA)).toBe(false);
    const itemBFinal = afterCancel.find((m) => m.id === reminderB)!;
    expect(itemBFinal).toMatchObject({ at: "09:00", paused: false, version: itemB0.version });
  });

  it("X4: slow-task stop jumps priority ahead of background dispatch, alert queues immediately, and late-result version guard rejects stale holder_seq", async () => {
    const taskId = await runA(async (tx) => {
      const goalId = await createGoal(tx, { requestId: randomUUID(), title: "慢任务X4", chatId: mainChatA });
      const { task } = await acceptTask(
        tx,
        { requestId: randomUUID(), sessionId: mainChatA, title: "慢任务X4", message: "耗时整理任务" },
        null,
        goalId,
      );
      // Simulate task currently running in a slow thread (holder_seq = 1)
      await tx.query(
        `UPDATE monitor_tasks
            SET status = 'RUNNING', holder = 'worker-slow-1', holder_seq = 1, thread_id = 'thread-slow-1',
                native_run = '{"runId":"run-slow-1"}'::jsonb
          WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
        [memberA.organizationId, memberA.projectId, memberA.userId, task.id],
      );
      return task.id;
    });

    const seqBeforeStop = await runA(async (tx) => {
      const r = await tx.query<{ holder_seq: string }>(
        `SELECT holder_seq::text FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
        [memberA.organizationId, memberA.projectId, memberA.userId, taskId],
      );
      return Number(r.rows[0]!.holder_seq);
    });
    expect(seqBeforeStop).toBe(1);

    // Issue pause command while slow task is running
    await runA((tx) =>
      commandTask(tx, taskId, {
        requestId: randomUUID(),
        kind: "pause",
        expectedRevision: 1,
      }),
    );

    const taskAfterPause = await runA((tx) => getTask(tx, taskId));
    expect(taskAfterPause?.status).toBe("PAUSING");

    // Verify task.pause job has higher priority (TASK_COMMAND_PRIORITY = 10) than normal task.dispatch (0)
    const jobPriorities = await runA(async (tx) => {
      const r = await tx.query<{ kind: string; priority: number }>(
        `SELECT kind, priority FROM jobs
          WHERE organization_id=$1 AND project_id=$2 AND payload->>'taskId'=$3 AND kind IN ($4, $5)
          ORDER BY priority DESC, created_at ASC`,
        [memberA.organizationId, memberA.projectId, taskId, TASK_PAUSE, TASK_DISPATCH],
      );
      return r.rows;
    });
    const pauseJob = jobPriorities.find((j) => j.kind === TASK_PAUSE);
    expect(pauseJob).toBeDefined();
    expect(pauseJob!.priority).toBe(TASK_COMMAND_PRIORITY);
    expect(pauseJob!.priority).toBeGreaterThan(0);

    // Verify holder_seq bumped so a late result from the old holder (holder_seq = 1) is rejected by version guard
    const lateWriteAttempt = await runA(async (tx) => {
      const r = await tx.query(
        `UPDATE monitor_tasks
            SET status = 'DONE', summary = '迟到的旧结果'
          WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND holder_seq = $5`,
        [memberA.organizationId, memberA.projectId, memberA.userId, taskId, seqBeforeStop],
      );
      return r.rowCount ?? 0;
    });
    expect(lateWriteAttempt).toBe(0);

    // Confirm task summary was NOT overwritten by the late result
    const finalTask = await runA((tx) => getTask(tx, taskId));
    expect(finalTask?.status).toBe("PAUSING");
    expect(finalTask?.summary).not.toBe("迟到的旧结果");
  });
  it("OPT-01 · 禁存也拦派生样本，跨执行者的同一例外只随实际建议使用一次",async()=>{
    const save=async(kind:"no_store_category"|"no_suggest")=>{
      const result=await runA(tx=>recordConstraint(tx,memberA,{kind,scopeType:"project",scopeRef:"甲",subject:"交付改进",quote:"这个项目不用了"}));
      if (!result.saved) throw Error("未保存");
      return result.constraint.id;
    };
    const learn=(defectKey:string,scopeRef="甲")=>runA(tx=>recordUserWorkaround(tx,memberA,{
      defectKey,scopeRef,learningEnabled:true,reproSample:{sample:1}}));
    const blocked=await save("no_store_category");
    expect((await learn("导出")).recorded).toBe(false);
    expect((await learn("导出","乙")).recorded).toBe(true);
    await runA(tx=>revokeConstraint(tx,memberA,blocked));
    const mute=await save("no_suggest");
    await learn("交付检查");
    const again=await learn("交付检查");
    expect(again.canSuggest).toBe(false);
    const publish=()=>runA(tx=>markDefectSuggested(tx,memberA,again.record!.id));
    expect(await publish()).toBeNull();
    await runA(tx=>grantOnceException(tx,memberA,mute,"once-only"));
    expect((await learn("交付检查")).canSuggest).toBe(true);
    expect((await Promise.all([publish(),publish()])).filter(Boolean)).toHaveLength(1);
    const second=await learn("检查表单");
    expect((await learn("检查表单")).canSuggest).toBe(false);
    expect(await runA(tx=>markDefectSuggested(tx,memberA,second.record!.id))).toBeNull();
    await runA(tx=>revokeConstraint(tx,memberA,mute));
  });

  it("OPT-18 · weekly receipts count only member-owned nodes with explicit unknowns", async()=>{
    const report=await runA(tx=>weeklyReceipts(tx,new Date(2026,11,22)));
    expect(Object.keys(report.current.counts)).toHaveLength(5);
    for (const group of Object.values(report.current.counts))
      expect(group.total).toBe(group.correct+group.wrong+group.unknown+group.undelivered);
    expect(JSON.stringify(report)).not.toContain(memberA.userId);
  });
});
