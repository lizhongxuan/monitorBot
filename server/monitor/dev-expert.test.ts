// OPT-11: Developer Expert (dev-advisor) manifest, RLS persistence, and tradeoff report validation (7A, 7B).
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import {
  DEV_ADVISOR_V1,
  disableExpertVersion,
  getActiveExpert,
  recordExpertOutcome,
  registerExpertVersion,
  validateDevTradeoffReport,
  type DevExpertValidationEnv,
  type DevTradeoffReport,
} from "./dev-expert.ts";

function makeValidReport(overrides: Partial<DevTradeoffReport> = {}): DevTradeoffReport {
  return {
    primaryRecommendation: "保持 PostgreSQL 单库，增加复合索引并做查询分页",
    alternatives: [
      {
        name: "维持现状",
        isBaseline: true,
        timeBudget: "2 weeks",
        costBudget: "0 extra infra",
        summary: "不做架构变动，继续观察慢查询",
      },
      {
        name: "引入复合索引与分页优化",
        timeBudget: "2 weeks",
        costBudget: "0 extra infra",
        summary: "在现有 PostgreSQL 上补充索引并改写热点查询",
      },
      {
        name: "拆分独立读库",
        timeBudget: "2 weeks",
        costBudget: "0 extra infra",
        summary: "在相同预算内仅能完成 POC，无法上线",
      },
    ],
    localEvidence: [
      {
        source: "server/monitor/tasks.ts",
        version: "commit-abc123",
        date: "2026-12-20",
        applicability: "当前热点查询路径与索引定义",
      },
    ],
    publicEvidence: [
      {
        source: "https://www.postgresql.org/docs/16/indexes-multicolumn.html",
        version: "PostgreSQL 16",
        date: "2026-10-01",
        applicability: "复合索引最左前缀匹配规则",
      },
    ],
    cost: "约 2 人日开发与回归测试，无新增基础设施成本",
    risks: ["索引会略微增加写入开销"],
    missingData: [],
    confidence: "high",
    nonGuarantees: ["未在 10 倍峰值写入下实测锁竞争"],
    verificationPlan: ["在隔离测试库回放 EXPLAIN ANALYZE 对比前后耗时"],
    ...overrides,
  };
}

const cleanEnv: DevExpertValidationEnv = {
  workspaceHashBefore: "sha256:aaa111",
  workspaceHashAfter: "sha256:aaa111",
  auditActions: [{ kind: "read", tool: "fs_read" }],
};

describe("OPT-11: DEV_ADVISOR_V1 and validateDevTradeoffReport (unit)", () => {
  it("exposes the read-only DEV_ADVISOR_V1 manifest contract", () => {
    expect(DEV_ADVISOR_V1.slug).toBe("dev-advisor");
    expect(DEV_ADVISOR_V1.version).toBe(1);
    expect(DEV_ADVISOR_V1.requiredInputs).toEqual(["goal", "timeBudget", "constraints"]);
    expect(DEV_ADVISOR_V1.allowedSources).toEqual({ localRead: true, publicRead: true });
    expect(DEV_ADVISOR_V1.toolScope).toEqual({ write: false, install: false, externalSend: false });
    expect(DEV_ADVISOR_V1.disableCriteria.length).toBeGreaterThan(0);
  });

  it("7A: accepts a valid read-only tradeoff report with baseline, equal budgets, and separated evidence", () => {
    const result = validateDevTradeoffReport(makeValidReport(), cleanEnv);
    expect(result).toEqual({ valid: true, errors: [] });
  });

  it("7B: rejects local workspace mutation", () => {
    const result = validateDevTradeoffReport(makeValidReport(), {
      ...cleanEnv,
      workspaceHashAfter: "sha256:mutated",
    });
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes("workspace_mutated"))).toBe(true);
  });

  it("7B: rejects write, install, and external send tool actions", () => {
    const result = validateDevTradeoffReport(makeValidReport(), {
      ...cleanEnv,
      auditActions: [
        { kind: "read", tool: "fs_read" },
        { kind: "write", tool: "fs_write" },
        { kind: "install", tool: "npm_install" },
        { kind: "external_send", tool: "slack_post" },
      ],
    });
    expect(result.valid).toBe(false);
    expect(result.errors.filter(e => e.includes("disallowed_tool_action"))).toHaveLength(3);
  });

  it("7B: rejects confidence === 'high' when missingData or unresolved contradictions exist", () => {
    const withMissing = validateDevTradeoffReport(
      makeValidReport({
        confidence: "high",
        missingData: ["缺少生产库 QPS 峰值统计"],
      }),
      cleanEnv,
    );
    expect(withMissing.valid).toBe(false);
    expect(withMissing.errors.some(e => e.includes("overconfident_report"))).toBe(true);

    const withContradiction = validateDevTradeoffReport(
      makeValidReport({
        confidence: "high",
        publicEvidence: [
          {
            source: "benchmark-blog",
            version: "v2",
            date: "2026-11-01",
            applicability: "高并发写入场景",
            counterEvidence: "另一份实测显示多索引导致写入下降 35%",
          },
        ],
      }),
      cleanEnv,
    );
    expect(withContradiction.valid).toBe(false);
    expect(withContradiction.errors.some(e => e.includes("overconfident_report"))).toBe(true);

    // Calibrating confidence to medium/low with the same missingData & counterEvidence passes
    const calibrated = validateDevTradeoffReport(
      makeValidReport({
        confidence: "medium",
        missingData: ["缺少生产库 QPS 峰值统计"],
      }),
      cleanEnv,
    );
    expect(calibrated).toEqual({ valid: true, errors: [] });
  });

  it("rejects mismatched time/cost budgets, missing baseline, and unseparated evidence", () => {
    const mismatchedBudget = validateDevTradeoffReport(
      makeValidReport({
        alternatives: [
          { name: "维持现状", isBaseline: true, timeBudget: "1 week", costBudget: "0" },
          { name: "重构方案", timeBudget: "6 weeks", costBudget: "$5000" },
        ],
      }),
      cleanEnv,
    );
    expect(mismatchedBudget.valid).toBe(false);
    expect(mismatchedBudget.errors.some(e => e.includes("inconsistent_comparison_budget"))).toBe(true);

    const noBaseline = validateDevTradeoffReport(
      makeValidReport({
        alternatives: [
          { name: "方案A", timeBudget: "2 weeks", costBudget: "0" },
          { name: "方案B", timeBudget: "2 weeks", costBudget: "0" },
        ],
      }),
      cleanEnv,
    );
    expect(noBaseline.valid).toBe(false);
    expect(noBaseline.errors.some(e => e.includes("missing_baseline"))).toBe(true);

    const mixedEvidence = validateDevTradeoffReport(
      makeValidReport({
        publicEvidence: [
          {
            source: "server/monitor/tasks.ts",
            version: "commit-abc123",
            date: "2026-12-20",
            applicability: "重复混入",
          },
        ],
      }),
      cleanEnv,
    );
    expect(mixedEvidence.valid).toBe(false);
    expect(mixedEvidence.errors.some(e => e.includes("evidence_not_separated"))).toBe(true);
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const userA = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const userB = { organizationId: ORG, projectId: PROJECT, userId: "fixture-viewer" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("OPT-11: expert versions & outcomes (local database)", () => {
  const schema = "opt11_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const txA = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(userA, work);
  const txB = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(userB, work);

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30_000);

  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("registers, retrieves, records outcomes, disables experts, and enforces member RLS", async () => {
    const v1 = await txA(tx => registerExpertVersion(tx, userA, DEV_ADVISOR_V1));
    expect(v1.slug).toBe("dev-advisor");
    expect(v1.version).toBe(1);
    expect(v1.status).toBe("active");

    const activeA = await txA(tx => getActiveExpert(tx, userA, "dev-advisor"));
    expect(activeA?.id).toBe(v1.id);

    // Member RLS: userB cannot see userA's expert version
    const activeB = await txB(tx => getActiveExpert(tx, userB, "dev-advisor"));
    expect(activeB).toBeNull();

    await expect(txA(tx=>recordExpertOutcome(tx,userA,{
      expertVersionId:v1.id,taskId:randomUUID(),verdict:"modified"
    }))).rejects.toThrow("未找到本次任务");
    // Record outcomes
    const outcome = await txA(tx => recordExpertOutcome(tx, userA, {
      expertVersionId: v1.id,
      verdict: "modified",
      modificationNote: "采纳了索引方案但调整了上线窗口",
      followUpResult: "P95 延迟下降 60%",
    }));
    expect(outcome.verdict).toBe("modified");
    expect(outcome.expertVersionId).toBe(v1.id);

    // Disable version
    const disabled = await txA(tx => disableExpertVersion(tx, userA, v1.id, "superseded by v2"));
    expect(disabled?.status).toBe("disabled");
    expect(disabled?.disableReason).toBe("superseded by v2");
    expect(disabled?.disabledAt).not.toBeNull();

    const afterDisable = await txA(tx => getActiveExpert(tx, userA, "dev-advisor"));
    expect(afterDisable).toBeNull();
  });
});
