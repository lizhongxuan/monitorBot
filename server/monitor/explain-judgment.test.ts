import { randomUUID } from "node:crypto";
import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";
import type { StoreScope } from "./store/types.ts";
import {
  classifyJudgmentCause,
  correctEventInPlace,
  reconstructJudgmentTimeline,
  replaySanitizedCase,
  type Queryable,
  type ReplayCaseSnapshot,
} from "./explain-judgment.ts";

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

describe("OPT-08 误判溯源、时间线还原、原地更正与脱敏回放 (explain-judgment)", () => {
  const deadline = "2026-12-21T15:00:00+08:00";
  const judgedAt = "2026-12-21T15:05:00+08:00";

  it("缺少提交回执时保留未知，按时提交不能归为晚交", () => {
    const sample = { deadlineAt: deadline, judgedAt, coverageComplete: true };
    expect(classifyJudgmentCause(sample)).toBe("unknown");
    expect(classifyJudgmentCause({...sample, submittedAt:deadline, observedAt:deadline})).toBe("on_time");
  });

  it("准确区分四类根因：分页漏读误报 / 同步延迟 / 真正晚交 / 仅保存草稿", () => {
    // 1a. coverageComplete === false -> page_missing_false_positive
    expect(
      classifyJudgmentCause({
        deadlineAt: deadline,
        judgedAt,
        coverageComplete: false,
        memberStatus: "missing",
      }),
    ).toBe("page_missing_false_positive");

    // 1b. overlapping coverage gap -> page_missing_false_positive
    expect(
      classifyJudgmentCause({
        deadlineAt: deadline,
        judgedAt,
        coverageComplete: true,
        overlappingCoverageGaps: [
          { gapStart: "2026-12-21T14:55:00+08:00", gapEnd: "2026-12-21T15:04:00+08:00", status: "MISSING" },
        ],
        memberStatus: "missing",
      }),
    ).toBe("page_missing_false_positive");

    // 2. sync_delay: 14:58 submitted <= 15:00 deadline, 15:06 synced > 15:00 deadline
    expect(
      classifyJudgmentCause({
        deadlineAt: deadline,
        judgedAt,
        coverageComplete: true,
        memberStatus: "submitted",
        submittedAt: "2026-12-21T14:58:00+08:00",
        observedAt: "2026-12-21T15:06:00+08:00",
      }),
    ).toBe("sync_delay");

    // 3. real_late_submission: 15:20 submitted > 15:00 deadline
    expect(
      classifyJudgmentCause({
        deadlineAt: deadline,
        judgedAt: "2026-12-21T15:25:00+08:00",
        coverageComplete: true,
        memberStatus: "submitted",
        submittedAt: "2026-12-21T15:20:00+08:00",
        observedAt: "2026-12-21T15:21:00+08:00",
      }),
    ).toBe("real_late_submission");

    // 4. draft_only: status === 'draft' at judgment time
    expect(
      classifyJudgmentCause({
        deadlineAt: deadline,
        judgedAt,
        coverageComplete: true,
        memberStatus: "draft",
        submittedAt: null,
        observedAt: "2026-12-21T14:50:00+08:00",
      }),
    ).toBe("draft_only");
  });

  it("reconstructJudgmentTimeline 聚合 roster/collection_state/coverage_gaps/local_events/audit_log 并严格隔离 RLS", async () => {
    const caseId = randomUUID();
    const collectorId = randomUUID();
    const eventId = randomUUID();

    const tx: Queryable = {
      async query<Row extends QueryResultRow = QueryResultRow>(
        text: string,
        values: readonly unknown[] = [],
      ): Promise<QueryResult<Row>> {
        const sql = text.replace(/\s+/g, " ").trim();
        const wrap = (rows: unknown[]): QueryResult<Row> =>
          ({ rows: rows as Row[], rowCount: rows.length, command: "", oid: 0, fields: [] });

        if (sql.includes("FROM monitor_local_cases")) {
          if (values[2] !== scopeA.userId || values[3] !== caseId) return wrap([]);
          return wrap([
            {
              id: caseId,
              roster: [{ key: "west", name: "西店" }, { key: "east", name: "东店" }],
              collectionState: {
                coverageComplete: true,
                checkedAt: "2026-12-21T15:05:00+08:00",
                members: [
                  {
                    key: "west",
                    name: "西店",
                    status: "submitted",
                    submittedAt: "2026-12-21T14:58:00+08:00",
                    observedAt: "2026-12-21T15:06:00+08:00",
                    checkedAt: "2026-12-21T15:05:00+08:00",
                  },
                ],
              },
              dueAt: new Date(deadline),
              checkedAt: new Date(judgedAt),
              state: "active",
            },
          ]);
        }

        if (sql.includes("FROM monitor_local_events")) {
          return wrap([
            {
              id: eventId,
              kind: "missing_notice",
              at: new Date("2026-12-21T15:05:00+08:00"),
              slotAt: null,
              notice: "15:05 检查时未见西店提交",
              evidence: { member: "west" },
              decisionKey: "missing:west",
              supersededAt: null,
              supersededBy: null,
              correctionReason: null,
            },
          ]);
        }

        if (sql.includes("FROM collector_coverage_gaps")) {
          return wrap([]);
        }

        if (sql.includes("FROM audit_log")) {
          return wrap([
            {
              id: randomUUID(),
              action: "collector.poll",
              outcome: "SUCCEEDED",
              objectId: collectorId,
              occurredAt: new Date("2026-12-21T15:06:00+08:00"),
              details: { syncedCount: 10 },
            },
          ]);
        }

        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    const explanation = await reconstructJudgmentTimeline(tx, scopeA, {
      caseId,
      memberKey: "西店",
      collectorId,
    });

    expect(explanation.rootCause).toBe("sync_delay");
    expect(explanation.memberName).toBe("西店");
    expect(explanation.timeline.map((t) => t.source)).toEqual([
      "collection_state", // 14:58 submitted
      "roster", // 15:00 deadline
      "local_event", // 15:05 missing notice
      "collection_state", // 15:06 observed
      "audit_log", // 15:06 poll
    ]);

    // RLS isolation: scopeB cannot read scopeA's case
    await expect(
      reconstructJudgmentTimeline(tx, scopeB, { caseId, memberKey: "西店", collectorId }),
    ).rejects.toThrow(/not found/i);
  });

  it("correctEventInPlace 原地标记旧误报事件 superseded_at/superseded_by/correction_reason，不改动告警规则或接收人", async () => {
    const oldEventId = randomUUID();
    const newEventId = randomUUID();
    const events = [
      {
        organization_id: scopeA.organizationId,
        project_id: scopeA.projectId,
        user_id: scopeA.userId,
        id: oldEventId,
        superseded_at: null as Date | null,
        superseded_by: null as string | null,
        correction_reason: null as string | null,
      },
    ];
    const executedSql: string[] = [];

    const tx: Queryable = {
      async query<Row extends QueryResultRow = QueryResultRow>(
        text: string,
        values: readonly unknown[] = [],
      ): Promise<QueryResult<Row>> {
        const sql = text.replace(/\s+/g, " ").trim();
        executedSql.push(sql);
        const wrap = (rows: unknown[]): QueryResult<Row> =>
          ({ rows: rows as Row[], rowCount: rows.length, command: "", oid: 0, fields: [] });

        if (sql.includes("UPDATE monitor_local_events")) {
          const ev = events.find(
            (e) =>
              e.organization_id === values[0] &&
              e.project_id === values[1] &&
              e.user_id === values[2] &&
              e.id === values[3] &&
              e.superseded_at === null,
          );
          if (!ev) return wrap([]);
          ev.superseded_at = new Date("2026-12-21T15:10:00+08:00");
          ev.superseded_by = String(values[4]);
          ev.correction_reason = String(values[5]);
          return wrap([
            {
              id: ev.id,
              supersededAt: ev.superseded_at,
              supersededBy: ev.superseded_by,
              correctionReason: ev.correction_reason,
            },
          ]);
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    // Wrong user cannot supersede
    await expect(
      correctEventInPlace(tx, scopeB, oldEventId, {
        correctedNotice: "西店已于 14:58 按时提交，15:06 同步到位",
        reason: "sync_delay: 西店 14:58 提交，15:06 同步",
        replacementEventId: newEventId,
      }),
    ).rejects.toThrow();

    const corrected = await correctEventInPlace(tx, scopeA, oldEventId, {
      correctedNotice: "西店已于 14:58 按时提交，15:06 同步到位",
      reason: "sync_delay: 西店 14:58 提交，15:06 同步",
      replacementEventId: newEventId,
    });

    expect(corrected.supersededEventId).toBe(oldEventId);
    expect(corrected.replacementEventId).toBe(newEventId);
    expect(corrected.reason).toContain("sync_delay");
    expect(corrected.mutatedAlertRules).toBe(false);
    // Only monitor_local_events was touched — no alert rules / recipients tables
    expect(executedSql.every((s) => s.includes("monitor_local_events"))).toBe(true);
    expect(events[0]?.superseded_by).toBe(newEventId);

    // Second correction on already-superseded event is rejected
    await expect(
      correctEventInPlace(tx, scopeA, oldEventId, {
        correctedNotice: "重复更正",
        reason: "duplicate",
        replacementEventId: randomUUID(),
      }),
    ).rejects.toThrow();
  });

  it("replaySanitizedCase 对个人路径、邮箱和令牌脱敏，并在同一样本集上纯函数回放验证分类结果", () => {
    const rawSnapshot: ReplayCaseSnapshot = {
      caseId: "case-10-stores",
      deadlineAt: deadline,
      judgedAt,
      coverageComplete: true,
      metadata: {
        exportPath: "/Users/alice/Documents/stores/west.csv",
        winPath: "C:\\Users\\alice\\Desktop\\report.xlsx",
        ownerEmail: "alice.manager@example.com",
        authHeader: "Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.signature",
        apiKey: "sk-proj-1234567890abcdef",
      },
      members: [
        {
          memberKey: "store-1",
          memberName: "东店",
          coverageComplete: false,
          memberStatus: "missing",
          sourcePath: "/Users/alice/reports/east.csv",
        },
        {
          memberKey: "store-2",
          memberName: "西店",
          memberStatus: "submitted",
          submittedAt: "2026-12-21T14:58:00+08:00",
          observedAt: "2026-12-21T15:06:00+08:00",
          rawNotes: "contact bob@store.cn token=ghp_abcdefghij1234567890",
        },
        {
          memberKey: "store-3",
          memberName: "南店",
          memberStatus: "submitted",
          submittedAt: "2026-12-21T15:20:00+08:00",
          observedAt: "2026-12-21T15:21:00+08:00",
        },
        {
          memberKey: "store-4",
          memberName: "北店",
          memberStatus: "draft",
          observedAt: "2026-12-21T14:50:00+08:00",
        },
      ],
    };

    const replay = replaySanitizedCase(rawSnapshot);
    const serialized = JSON.stringify(replay.sanitizedSnapshot);

    // Original snapshot is NOT mutated
    expect(rawSnapshot.metadata?.ownerEmail).toBe("alice.manager@example.com");

    // Sanitized copy contains zero personal paths, emails, or tokens
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain("C:\\\\Users\\\\alice");
    expect(serialized).not.toContain("alice.manager@example.com");
    expect(serialized).not.toContain("bob@store.cn");
    expect(serialized).not.toContain("secretpayload");
    expect(serialized).not.toContain("sk-proj-1234567890abcdef");
    expect(serialized).not.toContain("ghp_abcdefghij1234567890");
    expect(serialized).toContain("[REDACTED_PATH]");
    expect(serialized).toContain("[REDACTED_EMAIL]");
    expect(serialized).toContain("[REDACTED_TOKEN]");

    // Deterministic replay classification across all 4 categories
    expect(replay.results).toEqual([
      { memberKey: "store-1", rootCause: "page_missing_false_positive" },
      { memberKey: "store-2", rootCause: "sync_delay" },
      { memberKey: "store-3", rootCause: "real_late_submission" },
      { memberKey: "store-4", rootCause: "draft_only" },
    ]);
    expect(replay.summary).toEqual({
      on_time: 0, unknown: 0,
      page_missing_false_positive: 1,
      sync_delay: 1,
      real_late_submission: 1,
      draft_only: 1,
    });
  });
});
