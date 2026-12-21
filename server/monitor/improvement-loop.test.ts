// OPT-17: Defect recording, workaround suggestion boundaries (8B, 8D),
// fixed-input blind candidate evaluation, and rollbackTo widening guard.
import { randomUUID } from "node:crypto";
import { Pool, type QueryResult, type QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  canSuggestImprovement,
  evaluateCandidateImprovement,
  listDefectRecords,
  markDefectSuggested,
  recordRepeatedOmission,
  recordUserWorkaround,
  respondToImprovementSuggestion,
  type DefectRecordRow,
  type ImprovementEvalCase,
  type ImprovementEvalRow,
} from "./improvement-loop.ts";
import { rollbackTo } from "./managed-bots/activation.ts";
import type { SubBotSpec } from "./managed-bots/spec.ts";
import { seedLocalFixture } from "./seed.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";

const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const userA: StoreScope = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const userB: StoreScope = { organizationId: ORG, projectId: PROJECT, userId: "fixture-viewer" };

interface InMemoryStore {
  defects: DefectRecordRow[];
  evals: ImprovementEvalRow[];
}

function createInMemoryTx(store: InMemoryStore, scope: StoreScope): StoreTransaction {
  return {
    client: {} as StoreTransaction["client"],
    scope,
    async query<Row extends QueryResultRow = QueryResultRow>(
      text: string,
      values: readonly unknown[] = [],
    ): Promise<QueryResult<Row>> {
      const sql = text.replace(/\s+/g, " ").trim();

      if (sql.includes("FROM monitor_constraint_failures") || sql.includes("FROM monitor_owner_constraints"))
        return {rows:[],rowCount:0} as unknown as QueryResult<Row>;
      if (sql.startsWith("SELECT defect_key,scope_ref")) {
        const rows=store.defects.filter(r=>r.user_id===values[2] && r.id===values[3] && r.status==="open" && r.occurrences>=2);
        return {rows,rowCount:rows.length} as unknown as QueryResult<Row>;
      }
      if (sql.startsWith("INSERT INTO monitor_defect_records")) {
        const [org, proj, user, id, defectKey, reproSampleJson, scopeRef] = values as [
          string,
          string,
          string,
          string,
          string,
          string,
          string,
        ];
        const category = sql.includes("'system_omission'") ? "system_omission" : "user_workaround";
        const reproSample = JSON.parse(reproSampleJson);
        const existing = store.defects.find(
          (r) =>
            r.organization_id === org &&
            r.project_id === proj &&
            r.user_id === user &&
            r.defect_key === defectKey &&
            r.scope_ref === scopeRef,
        );
        if (existing) {
          existing.occurrences += 1;
          existing.repro_sample = reproSample;
          existing.updated_at = new Date();
          return { rows: [{ ...existing } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
        }
        const now = new Date();
        const created: DefectRecordRow = {
          organization_id: org,
          project_id: proj,
          user_id: user,
          id,
          defect_key: defectKey,
          category,
          occurrences: 1,
          repro_sample: reproSample,
          status: "open",
          scope_ref: scopeRef,
          created_at: now,
          updated_at: now,
        };
        store.defects.push(created);
        return { rows: [{ ...created } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
      }

      if (sql.startsWith("UPDATE monitor_defect_records SET status = 'suggested'")) {
        const [org, proj, user, id] = values as [string, string, string, string];
        const row = store.defects.find(
          (r) => r.organization_id === org && r.project_id === proj && r.user_id === user && r.id === id && r.status === "open",
        );
        if (!row) return { rows: [], rowCount: 0 } as unknown as QueryResult<Row>;
        row.status = "suggested";
        row.updated_at = new Date();
        return { rows: [{ ...row } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
      }

      if (sql.startsWith("UPDATE monitor_defect_records SET status = $5")) {
        const [org, proj, user, id, decision] = values as [string, string, string, string, DefectRecordRow["status"]];
        const row = store.defects.find(
          (r) => r.organization_id === org && r.project_id === proj && r.user_id === user && r.id === id,
        );
        if (!row) return { rows: [], rowCount: 0 } as unknown as QueryResult<Row>;
        row.status = decision;
        row.updated_at = new Date();
        return { rows: [{ ...row } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
      }

      if (sql.startsWith("UPDATE monitor_defect_records SET status = 'disabled'")) {
        const [org, proj, user, id] = values as [string, string, string, string];
        const row = store.defects.find(
          (r) => r.organization_id === org && r.project_id === proj && r.user_id === user && r.id === id,
        );
        if (!row) return { rows: [], rowCount: 0 } as unknown as QueryResult<Row>;
        row.status = "disabled";
        row.updated_at = new Date();
        return { rows: [{ ...row } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
      }

      if (sql.startsWith("SELECT * FROM monitor_defect_records")) {
        let filtered = store.defects.filter(
          (r) => r.organization_id === scope.organizationId && r.project_id === scope.projectId && r.user_id === scope.userId,
        );
        for (const col of ["category", "status", "scope_ref"] as const) {
          const m = sql.match(new RegExp(`${col} = \\$(\\d+)`));
          if (m) filtered = filtered.filter((r) => r[col] === values[Number(m[1]) - 1]);
        }
        return { rows: filtered.map((r) => ({ ...r }) as unknown as Row), rowCount: filtered.length } as QueryResult<Row>;
      }

      if (sql.startsWith("INSERT INTO monitor_improvement_evals")) {
        const [org, proj, user, id, candidateRef, modelId, budgetCap, resultsJson, verdict] = values as [
          string,
          string,
          string,
          string,
          string,
          string,
          number,
          string,
          ImprovementEvalRow["verdict"],
        ];
        const created: ImprovementEvalRow = {
          organization_id: org,
          project_id: proj,
          user_id: user,
          id,
          candidate_ref: candidateRef,
          model_id: modelId,
          budget_cap: budgetCap,
          results: JSON.parse(resultsJson),
          verdict,
          created_at: new Date(),
        };
        store.evals.push(created);
        return { rows: [{ ...created } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
      }

      throw new Error(`Unexpected SQL in mock tx: ${sql}`);
    },
  };
}

describe("OPT-17: improvement-loop", () => {
  it("records repeated system omissions directly as system_omission (never as user preference)", async () => {
    const store: InMemoryStore = { defects: [], evals: [] };
    const txA = createInMemoryTx(store, userA);

    const first = await recordRepeatedOmission(txA, userA, {
      defectKey: "missed-csv-header-check",
      reproSample: { taskId: "t-1", column: "updated_at" },
      scopeRef: "table-merge",
    });
    expect(first.category).toBe("system_omission");
    expect(first.occurrences).toBe(1);
    expect(first.status).toBe("open");

    const second = await recordRepeatedOmission(txA, userA, {
      defectKey: "missed-csv-header-check",
      reproSample: { taskId: "t-2", column: "updated_at" },
      scopeRef: "table-merge",
    });
    expect(second.id).toBe(first.id);
    expect(second.category).toBe("system_omission");
    expect(second.occurrences).toBe(2);
    expect(canSuggestImprovement(second, false)).toBe(true);
  });

  it("8B & 8D: workarounds respect learningEnabled, suggest once, and re-enabling learning never resurrects declined/disabled", async () => {
    const store: InMemoryStore = { defects: [], evals: [] };
    const txA = createInMemoryTx(store, userA);
    const txB = createInMemoryTx(store, userB);

    // Learning disabled -> nothing recorded
    const blocked = await recordUserWorkaround(txA, userA, {
      defectKey: "manual-dedupe-sort",
      reproSample: { step: "sort desc" },
      scopeRef: "weekly-report",
      learningEnabled: false,
    });
    expect(blocked).toEqual({ recorded: false, record: null, canSuggest: false, reason: "learning_disabled" });

    // Learning enabled -> first occurrence recorded, not yet suggested (threshold = 2)
    const w1 = await recordUserWorkaround(txA, userA, {
      defectKey: "manual-dedupe-sort",
      reproSample: { step: "sort desc #1" },
      scopeRef: "weekly-report",
      learningEnabled: true,
    });
    expect(w1.recorded).toBe(true);
    expect(w1.record?.occurrences).toBe(1);
    expect(w1.canSuggest).toBe(false);

    // Second occurrence -> eligible to suggest once
    const w2 = await recordUserWorkaround(txA, userA, {
      defectKey: "manual-dedupe-sort",
      reproSample: { step: "sort desc #2" },
      scopeRef: "weekly-report",
      learningEnabled: true,
    });
    expect(w2.record?.occurrences).toBe(2);
    expect(w2.canSuggest).toBe(true);

    // Mark suggested -> canSuggest becomes false (never re-suggested)
    const suggested = await markDefectSuggested(txA, userA, w2.record!.id);
    expect(suggested?.status).toBe("suggested");
    expect(canSuggestImprovement(suggested!, true)).toBe(false);

    // User declines -> status = declined
    const declined = await respondToImprovementSuggestion(txA, userA, w2.record!.id, "declined");
    expect(declined?.status).toBe("declined");
    expect(canSuggestImprovement(declined!, true)).toBe(false);

    // Re-enabling learning & another workaround occurrence NEVER resurrects declined record
    const w3 = await recordUserWorkaround(txA, userA, {
      defectKey: "manual-dedupe-sort",
      reproSample: { step: "sort desc #3" },
      scopeRef: "weekly-report",
      learningEnabled: true,
    });
    expect(w3.record?.status).toBe("declined");
    expect(w3.canSuggest).toBe(false);

    // Disabled record also never resurrects when learning is toggled back on
    const disabledRec = await recordUserWorkaround(txA, userA, {
      defectKey: "auto-cc-finance",
      reproSample: { recipient: "finance" },
      learningEnabled: true,
    });
    await respondToImprovementSuggestion(txA, userA, disabledRec.record!.id, "disabled");
    const afterReenable = await recordUserWorkaround(txA, userA, {
      defectKey: "auto-cc-finance",
      reproSample: { recipient: "finance" },
      learningEnabled: true,
    });
    expect(afterReenable.record?.status).toBe("disabled");
    expect(afterReenable.canSuggest).toBe(false);

    // RLS isolation: userB sees no defects from userA
    expect(await listDefectRecords(txB, userB)).toEqual([]);
  });

  it("evaluates candidate vs current and simpleChecklist across all 4 case kinds, handles blind swap and auto-disables on regression", async () => {
    const store: InMemoryStore = { defects: [], evals: [] };
    const txA = createInMemoryTx(store, userA);

    // 1. Clear pass: fixes failure, matches/beats simpleChecklist, no regressions, stable under blind swap
    const passCases: ImprovementEvalCase[] = [
      {
        id: "f1",
        kind: "failure",
        current: { passed: false, cost: 10 },
        simpleChecklist: { passed: true, cost: 10 },
        candidate: { passed: true, cost: 10 },
        swapped: { current: { passed: false }, simpleChecklist: { passed: true }, candidate: { passed: true } },
      },
      {
        id: "pc1",
        kind: "previously_correct",
        current: { passed: true, cost: 10 },
        simpleChecklist: { passed: true, cost: 10 },
        candidate: { passed: true, cost: 10 },
      },
      {
        id: "ce1",
        kind: "counterexample",
        current: { passed: true, cost: 10 },
        simpleChecklist: { passed: false, cost: 10 },
        candidate: { passed: true, cost: 10 },
      },
      {
        id: "u1",
        kind: "unseen",
        current: { passed: true, cost: 10 },
        simpleChecklist: { passed: true, cost: 10 },
        candidate: { passed: true, cost: 10 },
      },
    ];
    const passRes = await evaluateCandidateImprovement(txA, userA, {
      candidateRef: "cand-v2",
      modelId: "gpt-5.4",
      budgetCap: 100,
      cases: passCases,
    });
    expect(passRes.verdict).toBe("pass");
    expect(passRes.autoDisabled).toBe(false);
    expect(passRes.arms.candidate.passed).toBe(4);
    expect(store.evals).toHaveLength(1);

    const insufficient=await evaluateCandidateImprovement(txA,userA,{
      candidateRef:"few",modelId:"fixture",budgetCap:100,cases:passCases.slice(0,1)});
    expect(insufficient.verdict).toBe("inconclusive");
    await expect(evaluateCandidateImprovement(txA,userA,{
      candidateRef:"duplicate",modelId:"fixture",budgetCap:100,cases:[...passCases,...passCases]})).rejects.toThrow();
    // 2. Regression on counterexample -> auto-disables linked defect
    const defect = await recordRepeatedOmission(txA, userA, {
      defectKey: "quote-regression-test",
      reproSample: { case: "ce1" },
    });
    const regressedRes = await evaluateCandidateImprovement(txA, userA, {
      candidateRef: "cand-v3-bad",
      modelId: "gpt-5.4",
      budgetCap: 100,
      defectId: defect.id,
      cases: [
        {
          id: "f1",
          kind: "failure",
          current: { passed: false },
          simpleChecklist: { passed: false },
          candidate: { passed: true },
        },
        {
          id: "ce1",
          kind: "counterexample",
          current: { passed: true },
          simpleChecklist: { passed: true },
          candidate: { passed: false },
        },
      ],
    });
    expect(regressedRes.verdict).toBe("regressed");
    expect(regressedRes.autoDisabled).toBe(true);
    expect(regressedRes.regressions).toEqual(["ce1"]);
    const updatedDefects = await listDefectRecords(txA, userA, { status: "disabled" });
    expect(updatedDefects.map((d) => d.id)).toContain(defect.id);

    // 3. Blind order-swap disagreement -> inconclusive
    const blindRes = await evaluateCandidateImprovement(txA, userA, {
      candidateRef: "cand-v4-flaky",
      modelId: "gpt-5.4",
      budgetCap: 100,
      cases: [
        {
          id: "f1",
          kind: "failure",
          current: { passed: false },
          simpleChecklist: { passed: false },
          candidate: { passed: true },
          swapped: { current: { passed: false }, simpleChecklist: { passed: false }, candidate: { passed: false } },
        },
      ],
    });
    expect(blindRes.verdict).toBe("inconclusive");
    expect(blindRes.blindDisagreements).toEqual(["f1"]);
  });

  it("rollbackTo security fix: rejects rolling back to a version with wider tools or different folder", async () => {
    const v1Wide: SubBotSpec = {
      name: "bot",
      purpose: "test",
      tools: { allow: ["read", "write", "exec"], deny: [] },
      folder: "/tmp/bot",
      moniTools: [],
    } as unknown as SubBotSpec;
    const v2Narrow: SubBotSpec = {
      name: "bot",
      purpose: "test",
      tools: { allow: ["read"], deny: ["exec"] },
      folder: "/tmp/bot",
      moniTools: [],
    } as unknown as SubBotSpec;

    const mockTx: StoreTransaction = {
      client: {} as StoreTransaction["client"],
      scope: userA,
      async query<Row extends QueryResultRow = QueryResultRow>(text: string, values: readonly unknown[] = []): Promise<QueryResult<Row>> {
        if (text.includes("FROM monitor_managed_bots")) {
          return { rows: [{ status: "ACTIVE", active_version: 2, activation_epoch: "2" } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
        }
        if (text.includes("FROM monitor_managed_bot_versions")) {
          const ver = values[1];
          const spec = ver === 1 ? v1Wide : v2Narrow;
          const status = ver === 1 ? "RETIRED" : "ACTIVE";
          return { rows: [{ status, spec } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
        }
        throw new Error(`Should not mutate on widening rollback: ${text}`);
      },
    };

    await expect(rollbackTo(mockTx, "bot-1", 1)).rejects.toThrow(/权限更宽/);
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("OPT-17: improvement-loop (PostgreSQL RLS integration)", () => {
  const schema = "opt17_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30_000);

  afterAll(async () => {
    try {
      await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    } finally {
      await database.close();
    }
  });

  it("persists defect records and evals with RLS isolation and auto-disables on regression", async () => {
    const defect = await database.transaction(userA, (tx) =>
      recordRepeatedOmission(tx, userA, {
        defectKey: "pg-omission-test",
        reproSample: { sample: 1 },
        scopeRef: "pg-scope",
      }),
    );
    expect(defect.category).toBe("system_omission");

    const evalRes = await database.transaction(userA, (tx) =>
      evaluateCandidateImprovement(tx, userA, {
        candidateRef: "pg-cand-1",
        modelId: "gpt-5.4",
        budgetCap: 50,
        defectId: defect.id,
        cases: [
          {
            id: "pc1",
            kind: "previously_correct",
            current: { passed: true },
            simpleChecklist: { passed: true },
            candidate: { passed: false },
          },
        ],
      }),
    );
    expect(evalRes.verdict).toBe("regressed");
    expect(evalRes.autoDisabled).toBe(true);

    const aDefects = await database.transaction(userA, (tx) => listDefectRecords(tx, userA));
    expect(aDefects[0]?.status).toBe("disabled");

    const bDefects = await database.transaction(userB, (tx) => listDefectRecords(tx, userB));
    expect(bDefects).toEqual([]);
  });
});
