import { randomUUID } from "node:crypto";
import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";
import type { StoreScope } from "./store/types.ts";
import {
  CommitmentNotReadyError,
  canRetryBudget,
  findStalledCommitments,
  reconcileCommitmentsOnRestart,
  recordBudgetFailure,
  upsertCommitment,
  verifyHandoffReady,
  wakeDependentSteps,
  type CommitmentStatus,
  type Queryable,
} from "./task-commitments.ts";

interface MockCommitmentRecord {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  task_id: string;
  task_revision: number;
  step_key: string;
  title: string;
  status: CommitmentStatus;
  executor: string | null;
  depends_on: string[];
  waiting_for: string | null;
  source_verified: boolean;
  permission_verified: boolean;
  schedule_verified: boolean;
  last_progress_at: Date | null;
  next_check_at: Date | null;
  latest_action_at: Date | null;
  stop_at: Date | null;
  budget_left: number;
  stop_reason: string | null;
  deadline_plan: unknown;
  created_at: Date;
  updated_at: Date;
}

interface MockTaskRecord {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  read_retry_count: number;
  rework_retry_count: number;
  format_retry_count: number;
  review_veto_count: number;
  last_failure_digest: string | null;
  total_deadline_at: Date | null;
}

function toRow(r: MockCommitmentRecord) {
  return {
    id: r.id,
    taskId: r.task_id,
    taskRevision: r.task_revision,
    stepKey: r.step_key,
    title: r.title,
    status: r.status,
    executor: r.executor,
    dependsOn: [...r.depends_on],
    waitingFor: r.waiting_for,
    sourceVerified: r.source_verified,
    permissionVerified: r.permission_verified,
    scheduleVerified: r.schedule_verified,
    lastProgressAt: r.last_progress_at,
    nextCheckAt: r.next_check_at,
    latestActionAt: r.latest_action_at,
    stopAt: r.stop_at,
    budgetLeft: r.budget_left,
    stopReason: r.stop_reason,
    deadlinePlan: r.deadline_plan,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function createMockDb() {
  const commitments: MockCommitmentRecord[] = [];
  const tasks: MockTaskRecord[] = [];

  const inScope = (r: { organization_id: string; project_id: string; user_id: string }, vals: readonly unknown[]) =>
    r.organization_id === vals[0] && r.project_id === vals[1] && r.user_id === vals[2];

  const tx: Queryable = {
    async query<Row extends QueryResultRow = QueryResultRow>(
      text: string,
      values: readonly unknown[] = [],
    ): Promise<QueryResult<Row>> {
      const sql = text.replace(/\s+/g, " ").trim();
      const wrap = (rows: unknown[]): QueryResult<Row> =>
        ({ rows: rows as Row[], rowCount: rows.length, command: "", oid: 0, fields: [] });

      // 1. Upsert monitor_task_commitments
      if (sql.startsWith("INSERT INTO monitor_task_commitments")) {
        const existing = commitments.find(
          (c) =>
            inScope(c, values) &&
            c.task_id === values[3] &&
            c.task_revision === values[4] &&
            c.step_key === values[5],
        );
        const now = new Date();
        const deps = JSON.parse(String(values[9])) as string[];
        const plan = values[20] == null ? null : JSON.parse(String(values[20]));
        if (existing) {
          existing.title = String(values[6]);
          existing.status = values[7] as CommitmentStatus;
          existing.executor = (values[8] as string | null) ?? null;
          existing.depends_on = deps;
          existing.waiting_for = (values[10] as string | null) ?? null;
          existing.source_verified = Boolean(values[11]);
          existing.permission_verified = Boolean(values[12]);
          existing.schedule_verified = Boolean(values[13]);
          existing.last_progress_at = (values[14] as Date | null) ?? null;
          existing.next_check_at = (values[15] as Date | null) ?? null;
          existing.latest_action_at = (values[16] as Date | null) ?? null;
          existing.stop_at = (values[17] as Date | null) ?? null;
          existing.budget_left = Number(values[18]);
          existing.stop_reason = (values[19] as string | null) ?? null;
          existing.deadline_plan = plan;
          existing.updated_at = now;
          return wrap([toRow(existing)]);
        }
        const rec: MockCommitmentRecord = {
          organization_id: String(values[0]),
          project_id: String(values[1]),
          user_id: String(values[2]),
          id: randomUUID(),
          task_id: String(values[3]),
          task_revision: Number(values[4]),
          step_key: String(values[5]),
          title: String(values[6]),
          status: values[7] as CommitmentStatus,
          executor: (values[8] as string | null) ?? null,
          depends_on: deps,
          waiting_for: (values[10] as string | null) ?? null,
          source_verified: Boolean(values[11]),
          permission_verified: Boolean(values[12]),
          schedule_verified: Boolean(values[13]),
          last_progress_at: (values[14] as Date | null) ?? null,
          next_check_at: (values[15] as Date | null) ?? null,
          latest_action_at: (values[16] as Date | null) ?? null,
          stop_at: (values[17] as Date | null) ?? null,
          budget_left: Number(values[18]),
          stop_reason: (values[19] as string | null) ?? null,
          deadline_plan: plan,
          created_at: now,
          updated_at: now,
        };
        commitments.push(rec);
        return wrap([toRow(rec)]);
      }

      // 2. verifyHandoffReady select
      if (sql.includes("FROM monitor_task_commitments") && sql.includes("task_id = $4 AND task_revision = $5") && !sql.includes("step_key = ANY")) {
        const rows = commitments
          .filter((c) => inScope(c, values) && c.task_id === values[3] && c.task_revision === values[4])
          .map(toRow);
        return wrap(rows);
      }

      // 3. wakeDependentSteps candidate select
      if (sql.includes("FROM monitor_task_commitments") && sql.includes("status = 'waiting_evidence'")) {
        const key = String(values[3]);
        const rows = commitments
          .filter(
            (c) =>
              inScope(c, values) &&
              c.status === "waiting_evidence" &&
              (c.waiting_for === key || c.depends_on.includes(key)),
          )
          .map(toRow);
        return wrap(rows);
      }

      // 4. wakeDependentSteps done check
      if (sql.includes('SELECT step_key AS "stepKey" FROM monitor_task_commitments')) {
        const keys = values[5] as string[];
        const rows = commitments
          .filter(
            (c) =>
              inScope(c, values) &&
              c.task_id === values[3] &&
              c.task_revision === values[4] &&
              c.status === "done" &&
              keys.includes(c.step_key),
          )
          .map((c) => ({ stepKey: c.step_key }));
        return wrap(rows);
      }

      // 5. wakeDependentSteps update
      if (sql.startsWith("UPDATE monitor_task_commitments SET status = 'queued', waiting_for = CASE")) {
        const key = String(values[3]);
        const nowDate = values[4] as Date;
        const ids = values[5] as string[];
        const updated: ReturnType<typeof toRow>[] = [];
        for (const c of commitments) {
          if (inScope(c, values) && ids.includes(c.id) && c.status === "waiting_evidence") {
            c.status = "queued";
            if (c.waiting_for === key) c.waiting_for = null;
            c.last_progress_at = nowDate;
            c.updated_at = new Date();
            updated.push(toRow(c));
          }
        }
        return wrap(updated);
      }

      // 6. findStalledCommitments select
      if (sql.includes("FROM monitor_task_commitments") && sql.includes("status IN ('queued', 'running', 'waiting_evidence', 'waiting_owner')")) {
        const nowDate = values[3] as Date;
        const staleCutoff = values[4] as Date;
        const rows = commitments
          .filter((c) => {
            if (!inScope(c, values)) return false;
            if (!["queued", "running", "waiting_evidence", "waiting_owner"].includes(c.status)) return false;
            const unclaimed =
              c.status === "queued" &&
              (!c.executor || c.executor === "") &&
              (c.next_check_at === null || c.next_check_at.getTime() <= nowDate.getTime());
            const missingNext =
              ["queued", "running", "waiting_evidence"].includes(c.status) && c.next_check_at === null;
            const stale =
              ["running", "waiting_evidence"].includes(c.status) &&
              (c.last_progress_at === null || c.last_progress_at.getTime() <= staleCutoff.getTime());
            const pastDue = c.stop_at !== null && c.stop_at.getTime() <= nowDate.getTime();
            return unclaimed || missingNext || stale || pastDue;
          })
          .map(toRow);
        return wrap(rows);
      }

      // 7. reconcileCommitmentsOnRestart: stop expired
      if (sql.startsWith("UPDATE monitor_task_commitments SET status = 'stopped'")) {
        const nowDate = values[3] as Date;
        const stopped: ReturnType<typeof toRow>[] = [];
        for (const c of commitments) {
          if (
            inScope(c, values) &&
            ["queued", "running", "waiting_evidence", "waiting_owner"].includes(c.status) &&
            c.stop_at !== null &&
            c.stop_at.getTime() <= nowDate.getTime()
          ) {
            c.status = "stopped";
            c.stop_reason = c.stop_reason ?? "expired_before_restart";
            c.updated_at = new Date();
            stopped.push(toRow(c));
          }
        }
        return wrap(stopped);
      }

      // 8. reconcileCommitmentsOnRestart: mark running for verification
      if (sql.startsWith("UPDATE monitor_task_commitments SET status = 'queued', executor = NULL")) {
        const nowDate = values[3] as Date;
        const marked: ReturnType<typeof toRow>[] = [];
        for (const c of commitments) {
          if (
            inScope(c, values) &&
            c.status === "running" &&
            (c.stop_at === null || c.stop_at.getTime() > nowDate.getTime())
          ) {
            c.status = "queued";
            c.executor = null;
            c.stop_reason = "needs_restart_verification";
            c.next_check_at =
              c.next_check_at && c.next_check_at.getTime() < nowDate.getTime() ? c.next_check_at : nowDate;
            c.updated_at = new Date();
            marked.push(toRow(c));
          }
        }
        return wrap(marked);
      }

      // 9. fetchTaskBudget
      if (sql.includes("FROM monitor_tasks")) {
        const found = tasks.find((t) => inScope(t, values) && t.id === values[3]);
        if (!found) return wrap([]);
        return wrap([
          {
            readRetryCount: found.read_retry_count,
            reworkRetryCount: found.rework_retry_count,
            formatRetryCount: found.format_retry_count,
            reviewVetoCount: found.review_veto_count,
            lastFailureDigest: found.last_failure_digest,
            totalDeadlineAt: found.total_deadline_at,
          },
        ]);
      }

      // 10. recordBudgetFailure update
      if (sql.startsWith("UPDATE monitor_tasks SET")) {
        const found = tasks.find((t) => inScope(t, values) && t.id === values[3]);
        if (!found) return wrap([]);
        if (sql.includes("read_retry_count = read_retry_count + 1")) found.read_retry_count += 1;
        else if (sql.includes("rework_retry_count = rework_retry_count + 1")) found.rework_retry_count += 1;
        else if (sql.includes("format_retry_count = format_retry_count + 1")) found.format_retry_count += 1;
        else if (sql.includes("review_veto_count = review_veto_count + 1")) found.review_veto_count += 1;
        found.last_failure_digest = String(values[4]);
        return wrap([
          {
            readRetryCount: found.read_retry_count,
            reworkRetryCount: found.rework_retry_count,
            formatRetryCount: found.format_retry_count,
            reviewVetoCount: found.review_veto_count,
            lastFailureDigest: found.last_failure_digest,
            totalDeadlineAt: found.total_deadline_at,
          },
        ]);
      }

      throw new Error(`Unhandled SQL in mock: ${sql}`);
    },
  };

  return { tx, commitments, tasks };
}

const scopeA: StoreScope = {
  organizationId: "00000000-0000-0000-0000-000000000001",
  projectId: "00000000-0000-0000-0000-000000000002",
  userId: "user-a",
};
const scopeB: StoreScope = {
  organizationId: "00000000-0000-0000-0000-000000000001",
  projectId: "00000000-0000-0000-0000-000000000002",
  userId: "user-b",
};

describe("OPT-03 & OPT-08 可核验跟进承诺与持久化预算 (task-commitments)", () => {
  it("未满足 source/permission/schedule/next_check_at 时拒绝标记为 active/promised，并阻止 handoff", async () => {
    const { tx } = createMockDb();
    const taskId = randomUUID();

    await expect(
      upsertCommitment(tx, scopeA, {
        taskId,
        taskRevision: 1,
        stepKey: "collect",
        title: "持续盯表",
        status: "waiting_evidence",
        sourceVerified: true,
        permissionVerified: false,
        scheduleVerified: true,
        nextCheckAt: null,
      }),
    ).rejects.toThrow(CommitmentNotReadyError);

    // Queued draft is allowed, but verifyHandoffReady reports missing checks
    await upsertCommitment(tx, scopeA, {
      taskId,
      taskRevision: 1,
      stepKey: "collect",
      title: "持续盯表",
      status: "queued",
      sourceVerified: true,
      permissionVerified: false,
      scheduleVerified: false,
      nextCheckAt: null,
    });

    const notReady = await verifyHandoffReady(tx, scopeA, taskId, 1);
    expect(notReady.ready).toBe(false);
    expect(notReady.missing).toEqual([
      { stepKey: "collect", reasons: ["permission_verified", "schedule_verified", "next_check_at"] },
    ]);

    // Complete all verifications -> active/promised succeeds and handoff is ready
    await upsertCommitment(tx, scopeA, {
      taskId,
      taskRevision: 1,
      stepKey: "collect",
      title: "持续盯表",
      status: "waiting_evidence",
      waitingFor: "store-west-csv",
      sourceVerified: true,
      permissionVerified: true,
      scheduleVerified: true,
      nextCheckAt: "2026-12-21T14:30:00+08:00",
    });

    const ready = await verifyHandoffReady(tx, scopeA, taskId, 1);
    expect(ready.ready).toBe(true);
    expect(ready.missing).toEqual([]);

    // Member-level RLS isolation: scopeB sees nothing
    const otherUser = await verifyHandoffReady(tx, scopeB, taskId, 1);
    expect(otherUser.ready).toBe(false);
    expect(otherUser.commitments).toEqual([]);
  });

  it("wakeDependentSteps 只唤醒匹配 waiting_for 或所有依赖已满足的步骤，绝不扫描无关任务", async () => {
    const { tx } = createMockDb();
    const task1 = randomUUID();
    const task2 = randomUUID();
    const readyMeta = {
      sourceVerified: true,
      permissionVerified: true,
      scheduleVerified: true,
      nextCheckAt: "2026-12-21T14:30:00+08:00",
    };

    // Step waiting directly on waiting_for === "west-submitted"
    await upsertCommitment(tx, scopeA, {
      taskId: task1,
      stepKey: "merge",
      title: "汇总西店数据",
      status: "waiting_evidence",
      waitingFor: "west-submitted",
      ...readyMeta,
    });

    // Step depending on ["east-done", "west-submitted"], where east-done is already done
    await upsertCommitment(tx, scopeA, {
      taskId: task1,
      stepKey: "east-done",
      title: "东店已收齐",
      status: "done",
      ...readyMeta,
    });
    await upsertCommitment(tx, scopeA, {
      taskId: task1,
      stepKey: "publish",
      title: "发布汇总",
      status: "waiting_evidence",
      dependsOn: ["east-done", "west-submitted"],
      ...readyMeta,
    });

    // Step depending on ["north-pending", "west-submitted"], where north-pending is NOT done
    await upsertCommitment(tx, scopeA, {
      taskId: task1,
      stepKey: "north-pending",
      title: "等北店",
      status: "waiting_evidence",
      waitingFor: "north-submitted",
      ...readyMeta,
    });
    await upsertCommitment(tx, scopeA, {
      taskId: task1,
      stepKey: "final-all", waitingFor: "west-submitted",
      title: "全区汇总",
      status: "waiting_evidence",
      dependsOn: ["north-pending", "west-submitted"],
      ...readyMeta,
    });

    // Unrelated task & paused task
    await upsertCommitment(tx, scopeA, {
      taskId: task2,
      stepKey: "other",
      title: "无关任务",
      status: "waiting_evidence",
      waitingFor: "west-submitted",
      ...readyMeta,
    });
    await upsertCommitment(tx, scopeA, {
      taskId: task2,
      stepKey: "paused-step",
      title: "已暂停任务",
      status: "paused",
      waitingFor: "west-submitted",
      ...readyMeta,
    });

    const woken = await wakeDependentSteps(tx, scopeA, "west-submitted", task1, "2026-12-21T14:20:00+08:00");
    expect(woken.map((w) => w.stepKey).sort()).toEqual(["merge", "publish"]);
    expect(woken.every((w) => w.status === "queued")).toBe(true);
  });

  it("findStalledCommitments 准确识别未认领、缺下次检查、心跳假活、超期未闭环四类卡死", async () => {
    const { tx } = createMockDb();
    const taskId = randomUUID();
    const now = "2026-12-21T15:00:00+08:00";

    // 1. unclaimed
    await upsertCommitment(tx, scopeA, {
      taskId,
      stepKey: "s-unclaimed",
      title: "未认领",
      status: "queued",
      executor: null,
      nextCheckAt: "2026-12-21T14:55:00+08:00",
    });

    // 2. missing_next_check
    await upsertCommitment(tx, scopeA, {
      taskId,
      stepKey: "s-no-next",
      title: "无下次检查",
      status: "queued",
      executor: "worker-1",
      nextCheckAt: null,
    });

    // 3. heartbeat_stale (lastProgressAt 20m ago > 10m staleMs)
    await upsertCommitment(tx, scopeA, {
      taskId,
      stepKey: "s-stale",
      title: "假活",
      status: "running",
      executor: "worker-1",
      sourceVerified: true,
      permissionVerified: true,
      scheduleVerified: true,
      nextCheckAt: "2026-12-21T15:10:00+08:00",
      lastProgressAt: "2026-12-21T14:40:00+08:00",
    });

    // 4. past_due_unclosed
    await upsertCommitment(tx, scopeA, {
      taskId,
      stepKey: "s-past-due",
      title: "超期未闭环",
      status: "waiting_owner",
      stopAt: "2026-12-21T14:50:00+08:00",
    });

    // 5. Healthy running step (should NOT be flagged)
    await upsertCommitment(tx, scopeA, {
      taskId,
      stepKey: "s-healthy",
      title: "正常推进",
      status: "running",
      executor: "worker-2",
      sourceVerified: true,
      permissionVerified: true,
      scheduleVerified: true,
      nextCheckAt: "2026-12-21T15:05:00+08:00",
      lastProgressAt: "2026-12-21T14:58:00+08:00",
      stopAt: "2026-12-21T16:00:00+08:00",
    });

    const stalled = await findStalledCommitments(tx, scopeA, now, 10 * 60_000);
    const byKey = Object.fromEntries(stalled.map((s) => [s.commitment.stepKey, s.reasons]));

    expect(byKey["s-unclaimed"]).toEqual(["unclaimed"]);
    expect(byKey["s-no-next"]).toEqual(["missing_next_check"]);
    expect(byKey["s-stale"]).toEqual(["heartbeat_stale"]);
    expect(byKey["s-past-due"]).toEqual(["past_due_unclosed"]);
    expect(byKey["s-healthy"]).toBeUndefined();
  });

  it("reconcileCommitmentsOnRestart 重启时停止已过期承诺、标记进行中步骤待核实，绝不重启已暂停/已停止任务", async () => {
    const { tx, commitments } = createMockDb();
    const taskId = randomUUID();
    const readyMeta = {
      sourceVerified: true,
      permissionVerified: true,
      scheduleVerified: true,
      nextCheckAt: "2026-12-21T15:30:00+08:00",
    };

    await upsertCommitment(tx, scopeA, {
      taskId,
      stepKey: "expired-waiting",
      title: "已过截止点",
      status: "waiting_evidence",
      stopAt: "2026-12-21T14:00:00+08:00",
      ...readyMeta,
    });
    await upsertCommitment(tx, scopeA, {
      taskId,
      stepKey: "in-flight",
      title: "重启时运行中",
      status: "running",
      executor: "worker-old",
      stopAt: "2026-12-21T17:00:00+08:00",
      ...readyMeta,
    });
    await upsertCommitment(tx, scopeA, {
      taskId,
      stepKey: "user-paused",
      title: "用户暂停",
      status: "paused",
      ...readyMeta,
    });
    await upsertCommitment(tx, scopeA, {
      taskId,
      stepKey: "user-stopped",
      title: "用户取消",
      status: "stopped",
      stopReason: "cancelled_by_user",
      ...readyMeta,
    });

    const res = await reconcileCommitmentsOnRestart(tx, scopeA, "2026-12-21T15:00:00+08:00");
    expect(res.stoppedExpired.map((c) => c.stepKey)).toEqual(["expired-waiting"]);
    expect(res.markedForVerification.map((c) => c.stepKey)).toEqual(["in-flight"]);
    expect(res.markedForVerification[0]?.status).toBe("queued");
    expect(res.markedForVerification[0]?.executor).toBeNull();
    expect(res.markedForVerification[0]?.stopReason).toBe("needs_restart_verification");

    // Paused & stopped remain untouched
    expect(commitments.find((c) => c.step_key === "user-paused")?.status).toBe("paused");
    expect(commitments.find((c) => c.step_key === "user-stopped")?.status).toBe("stopped");
  });

  it("持久化分项预算：read/rework 受 min(2, approvedLimit) 限制，同类无新证据早停，受总截止时间约束，重启换执行者不归零", async () => {
    const { tx, tasks } = createMockDb();
    const taskId = randomUUID();
    tasks.push({
      organization_id: scopeA.organizationId,
      project_id: scopeA.projectId,
      user_id: scopeA.userId,
      id: taskId,
      read_retry_count: 0,
      rework_retry_count: 0,
      format_retry_count: 0,
      review_veto_count: 0,
      last_failure_digest: null,
      total_deadline_at: new Date("2026-12-21T16:00:00+08:00"),
    });

    const t1 = "2026-12-21T14:00:00+08:00";

    // Even with approvedLimit = 5, read is capped at min(2, 5) = 2
    const check0 = await canRetryBudget(tx, scopeA, { taskId, kind: "read", approvedLimit: 5, now: t1 });
    expect(check0.allowed).toBe(true);
    expect(check0.effectiveLimit).toBe(2);

    // 1st read failure
    const r1 = await recordBudgetFailure(tx, scopeA, {
      taskId,
      kind: "read",
      failureDigest: "err:timeout:page2",
      approvedLimit: 5,
      hasNewEvidence: false,
      now: t1,
    });
    expect(r1.newCount).toBe(1);
    expect(r1.canRetryNext).toBe(true);
    expect(r1.counts).toEqual({ read: 1, rework: 0, format: 0, review_veto: 0 });

    // Same failure digest without new evidence -> early stop!
    const dupCheck = await canRetryBudget(tx, scopeA, {
      taskId,
      kind: "read",
      approvedLimit: 5,
      failureDigest: "err:timeout:page2",
      hasNewEvidence: false,
      now: t1,
    });
    expect(dupCheck.allowed).toBe(false);
    expect(dupCheck.reason).toBe("duplicate_failure_without_new_evidence");

    // With new evidence -> allowed for 2nd attempt
    const newEvCheck = await canRetryBudget(tx, scopeA, {
      taskId,
      kind: "read",
      approvedLimit: 5,
      failureDigest: "err:timeout:page2",
      hasNewEvidence: true,
      now: t1,
    });
    expect(newEvCheck.allowed).toBe(true);

    // 2nd read failure exhausts read budget (2/2), while rework/format/review_veto stay at 0
    const r2 = await recordBudgetFailure(tx, scopeA, {
      taskId,
      kind: "read",
      failureDigest: "err:timeout:page3",
      approvedLimit: 5,
      hasNewEvidence: true,
      now: t1,
    });
    expect(r2.newCount).toBe(2);
    expect(r2.canRetryNext).toBe(false);
    expect(r2.stopReason).toBe("budget_exhausted");

    // Rework counter is independent (still 0, allowed)
    const reworkCheck = await canRetryBudget(tx, scopeA, {
      taskId,
      kind: "rework",
      approvedLimit: 2,
      failureDigest: "err:missing_column",
      hasNewEvidence: true,
      now: t1,
    });
    expect(reworkCheck.allowed).toBe(true);
    expect(reworkCheck.currentCount).toBe(0);

    // Past total_deadline_at -> even unused budget is blocked
    const pastDeadline = await canRetryBudget(tx, scopeA, {
      taskId,
      kind: "rework",
      approvedLimit: 2,
      now: "2026-12-21T16:00:00+08:00",
    });
    expect(pastDeadline.allowed).toBe(false);
    expect(pastDeadline.reason).toBe("deadline_exceeded");
  });
});
