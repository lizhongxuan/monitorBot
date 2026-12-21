// OPT-16: Cascading impact graph tests (Test Case 3D + RLS isolation).
import { randomUUID } from "node:crypto";
import { Pool, type QueryResult, type QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  listImpactLinks,
  propagateFactChange,
  registerImpactLink,
  setOwnerOverride,
  type ImpactLinkRow,
} from "./impact-graph.ts";
import { seedLocalFixture } from "./seed.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";

const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const userA: StoreScope = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const userB: StoreScope = { organizationId: ORG, projectId: PROJECT, userId: "fixture-viewer" };

function createInMemoryImpactTx(rows: ImpactLinkRow[], scope: StoreScope): StoreTransaction {
  return {
    client: {} as StoreTransaction["client"],
    scope,
    async query<Row extends QueryResultRow = QueryResultRow>(
      text: string,
      values: readonly unknown[] = [],
    ): Promise<QueryResult<Row>> {
      const sql = text.replace(/\s+/g, " ").trim();

      if (sql.startsWith("INSERT INTO monitor_impact_links")) {
        const [org, proj, user, id, eventKey, factKey, factValueJson, factVersion, targetKind, targetRef, writable, ownerOverride, status, note] =
          values as [string, string, string, string, string, string, string, number, ImpactLinkRow["target_kind"], string, boolean, boolean, ImpactLinkRow["status"], string | null];
        const parsedValue = JSON.parse(factValueJson);
        const existing = rows.find(
          (r) =>
            r.organization_id === org &&
            r.project_id === proj &&
            r.user_id === user &&
            r.event_key === eventKey &&
            r.fact_key === factKey &&
            r.target_kind === targetKind &&
            r.target_ref === targetRef,
        );
        if (existing) {
          if (existing.target_kind !== "delivered_original") {
            existing.fact_value = parsedValue;
            existing.fact_version = factVersion;
            existing.writable = writable;
            existing.status = status;
          }
          existing.owner_override = ownerOverride;
          existing.note = note ?? existing.note;
          existing.updated_at = new Date();
          return { rows: [{ ...existing } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
        }
        const created: ImpactLinkRow = {
          organization_id: org,
          project_id: proj,
          user_id: user,
          id,
          event_key: eventKey,
          fact_key: factKey,
          fact_value: parsedValue,
          fact_version: factVersion,
          target_kind: targetKind,
          target_ref: targetRef,
          writable,
          owner_override: ownerOverride,
          status,
          note,
          updated_at: new Date(),
        };
        rows.push(created);
        return { rows: [{ ...created } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
      }

      if (sql.startsWith("SELECT * FROM monitor_impact_links")) {
        let filtered = rows.filter(
          (r) =>
            r.organization_id === scope.organizationId &&
            r.project_id === scope.projectId &&
            r.user_id === scope.userId,
        );
        if (sql.includes("event_key = $4 AND fact_key = $5")) {
          filtered = filtered.filter((r) => r.event_key === values[3] && r.fact_key === values[4]);
        } else {
          const matchParam = (col: string, idx: number) => {
            if (col === "event_key") filtered = filtered.filter((r) => r.event_key === values[idx]);
            if (col === "fact_key") filtered = filtered.filter((r) => r.fact_key === values[idx]);
            if (col === "target_kind") filtered = filtered.filter((r) => r.target_kind === values[idx]);
            if (col === "status") filtered = filtered.filter((r) => r.status === values[idx]);
          };
          for (const col of ["event_key", "fact_key", "target_kind", "status"]) {
            const m = sql.match(new RegExp(`${col} = \\$(\\d+)`));
            if (m) matchParam(col, Number(m[1]) - 1);
          }
        }
        filtered.sort((a, b) =>
          a.event_key.localeCompare(b.event_key) ||
          a.fact_key.localeCompare(b.fact_key) ||
          a.target_kind.localeCompare(b.target_kind) ||
          a.target_ref.localeCompare(b.target_ref),
        );
        return { rows: filtered.map((r) => ({ ...r }) as unknown as Row), rowCount: filtered.length } as QueryResult<Row>;
      }

      if (sql.startsWith("UPDATE monitor_impact_links SET owner_override = $5")) {
        const [org, proj, user, id, ownerOverride, note] = values as [string, string, string, string, boolean, string | null];
        const row = rows.find((r) => r.organization_id === org && r.project_id === proj && r.user_id === user && r.id === id);
        if (!row) return { rows: [], rowCount: 0 } as unknown as QueryResult<Row>;
        row.owner_override = ownerOverride;
        if (note !== null) row.note = note;
        row.updated_at = new Date();
        return { rows: [{ ...row } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
      }

      if (sql.startsWith("UPDATE monitor_impact_links SET fact_value = $5::jsonb")) {
        const [org, proj, user, id, factValueJson, factVersion, note] = values as [string, string, string, string, string, number, string | null];
        const row = rows.find((r) => r.organization_id === org && r.project_id === proj && r.user_id === user && r.id === id);
        if (!row) return { rows: [], rowCount: 0 } as unknown as QueryResult<Row>;
        row.fact_value = JSON.parse(factValueJson);
        row.fact_version = factVersion;
        row.status = "updated";
        if (note !== null) row.note = note;
        row.updated_at = new Date();
        return { rows: [{ ...row } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
      }

      if (sql.startsWith("UPDATE monitor_impact_links SET status = 'draft_ready'")) {
        const [org, proj, user, id, note] = values as [string, string, string, string, string];
        const row = rows.find((r) => r.organization_id === org && r.project_id === proj && r.user_id === user && r.id === id);
        if (!row) return { rows: [], rowCount: 0 } as unknown as QueryResult<Row>;
        row.status = "draft_ready";
        row.note = note;
        if (values.length === 7) {
          row.fact_version=Number(values[5]);
          row.fact_value=JSON.parse(String(values[6]));
        }
        row.updated_at = new Date();
        return { rows: [{ ...row } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
      }

      if (sql.startsWith("UPDATE monitor_impact_links SET status = 'needs_recheck'")) {
        const [org, proj, user, id, note] = values as [string, string, string, string, string];
        const row = rows.find((r) => r.organization_id === org && r.project_id === proj && r.user_id === user && r.id === id);
        if (!row) return { rows: [], rowCount: 0 } as unknown as QueryResult<Row>;
        row.status = "needs_recheck";
        row.note = note;
        if (values.length === 7) {
          row.fact_version=Number(values[5]);
          row.fact_value=JSON.parse(String(values[6]));
        }
        row.updated_at = new Date();
        return { rows: [{ ...row } as unknown as Row], rowCount: 1 } as QueryResult<Row>;
      }

      throw new Error(`Unexpected SQL in mock tx: ${sql}`);
    },
  };
}

async function runScenario3D(
  txA: StoreTransaction,
  txB: StoreTransaction,
) {
  const eventA = "client-dinner:event-a";
  const eventB = "client-dinner:event-b"; // Same display name "客户答谢会", different event_key

  // Event A dependencies on headcount = 20 (v1)
  const signInCopy = await registerImpactLink(txA, userA, {
    eventKey: eventA,
    factKey: "headcount",
    factValue: 20,
    factVersion: 1,
    targetKind: "maintained_copy",
    targetRef: "copy:sign-in-sheet-a",
    writable: true,
  });
  await registerImpactLink(txA, userA, {
    eventKey: eventA,
    factKey: "headcount",
    factValue: 20,
    factVersion: 1,
    targetKind: "maintained_copy",
    targetRef: "copy:readonly-summary-a",
    writable: false,
  });
  await registerImpactLink(txA, userA, {
    eventKey: eventA,
    factKey: "headcount",
    factValue: 20,
    factVersion: 1,
    targetKind: "quote_case",
    targetRef: "quote:venue-20pax",
  });
  await registerImpactLink(txA, userA, {
    eventKey: eventA,
    factKey: "headcount",
    factValue: 20,
    factVersion: 1,
    targetKind: "suggestion",
    targetRef: "suggestion:seating-plan-a",
  });
  await registerImpactLink(txA, userA, {
    eventKey: eventA,
    factKey: "headcount",
    factValue: 20,
    factVersion: 1,
    targetKind: "waiting_step",
    targetRef: "step:catering-confirm-a",
  });
  await registerImpactLink(txA, userA, {
    eventKey: eventA,
    factKey: "headcount",
    factValue: 20,
    factVersion: 1,
    targetKind: "delivered_original",
    targetRef: "delivered:invitation-v1.pdf",
    writable: true, // Must still be forced false / frozen_original
  });
  const chosenVenue = await registerImpactLink(txA, userA, {
    eventKey: eventA,
    factKey: "headcount",
    factValue: 20,
    factVersion: 1,
    targetKind: "suggestion",
    targetRef: "suggestion:owner-chosen-venue",
    ownerOverride: false,
  });
  await setOwnerOverride(txA, userA, chosenVenue.id, true, "主人已选定备选场地");

  // Event B (same name, different event_key) must NEVER be touched
  await registerImpactLink(txA, userA, {
    eventKey: eventB,
    factKey: "headcount",
    factValue: 20,
    factVersion: 1,
    targetKind: "maintained_copy",
    targetRef: "copy:sign-in-sheet-b",
    writable: true,
  });
  await registerImpactLink(txA, userA, {
    eventKey: eventB,
    factKey: "headcount",
    factValue: 20,
    factVersion: 1,
    targetKind: "quote_case",
    targetRef: "quote:venue-b-20pax",
  });

  // Propagate Event A headcount: 20 -> 24 (v2)
  const result = await propagateFactChange(txA, userA, {
    eventKey: eventA,
    factKey: "headcount",
    newValue: 24,
    newVersion: 2,
  });

  // 1. Authorized sign-in copy updated to 24 (v2)
  expect(result.updatedCopies).toHaveLength(1);
  expect(result.updatedCopies[0]).toMatchObject({
    id: signInCopy.id,
    targetRef: "copy:sign-in-sheet-a",
    status: "updated",
    factValue: 24,
    factVersion: 2,
  });

  // 2. 20-person quote invalidated & inquiry draft prepared WITHOUT extrapolating price
  expect(result.quoteDrafts).toHaveLength(1);
  expect(result.quoteDrafts[0]).toMatchObject({
    targetRef: "quote:venue-20pax",
    previousFactValue: 20,
    newFactValue: 24,
    newFactVersion: 2,
    status: "draft_ready",
    extrapolatedPrice: null,
  });
  expect(result.quoteDrafts[0]!.inquiryDraftNote).toContain("不推算真实价格");

  // 3. Suggestion, waiting_step, and read-only maintained_copy flagged for targeted recheck
  expect(result.recheckTargets.map((r) => r.targetRef).sort()).toEqual([
    "copy:readonly-summary-a",
    "step:catering-confirm-a",
    "suggestion:seating-plan-a",
  ]);
  for (const t of result.recheckTargets) {
    expect(t.status).toBe("needs_recheck");
  }

  // 4. Delivered original stays permanently frozen_original with original factValue/factVersion
  expect(result.frozenOriginals).toHaveLength(1);
  expect(result.frozenOriginals[0]).toMatchObject({
    targetRef: "delivered:invitation-v1.pdf",
    status: "frozen_original",
    writable: false,
    factValue: 20,
    factVersion: 1,
  });

  // 5. Owner override stays untouched
  expect(result.preservedOverrides).toHaveLength(1);
  expect(result.preservedOverrides[0]).toMatchObject({
    targetRef: "suggestion:owner-chosen-venue",
    ownerOverride: true,
    status: "current",
    factValue: 20,
    factVersion: 1,
  });

  for (const version of [2,1]) {
    const stale=await propagateFactChange(txA,userA,{eventKey:eventA,factKey:"headcount",newVersion:version,newValue:version===1 ? 20:24});
    expect(stale.updatedCopies).toHaveLength(0);
    expect(stale.quoteDrafts).toHaveLength(0);
    expect(stale.recheckTargets).toHaveLength(0);
  }
  // 6. Event B (same name, different event_key) is completely untouched
  const eventBLinks = await listImpactLinks(txA, userA, { eventKey: eventB });
  expect(eventBLinks).toHaveLength(2);
  for (const link of eventBLinks) {
    expect(link.status).toBe("current");
    expect(link.factValue).toBe(20);
    expect(link.factVersion).toBe(1);
  }

  // 7. Member-level isolation: userB cannot see userA's impact links
  const userBLinks = await listImpactLinks(txB, userB);
  expect(userBLinks).toEqual([]);
}

describe("OPT-16: impact-graph (unit / mock tx)", () => {
  it("3D: Event A headcount 20 -> 24 propagates accurately without touching Event B, originals, or owner overrides", async () => {
    const store: ImpactLinkRow[] = [];
    const txA = createInMemoryImpactTx(store, userA);
    const txB = createInMemoryImpactTx(store, userB);
    await runScenario3D(txA, txB);
  });

  it("validates eventKey, factKey, targetRef, and positive factVersion", async () => {
    const store: ImpactLinkRow[] = [];
    const txA = createInMemoryImpactTx(store, userA);
    await expect(
      registerImpactLink(txA, userA, {
        eventKey: " ",
        factKey: "headcount",
        factValue: 20,
        targetKind: "suggestion",
        targetRef: "s1",
      }),
    ).rejects.toThrow(/eventKey/);
    await expect(
      propagateFactChange(txA, userA, {
        eventKey: "e1",
        factKey: "headcount",
        newValue: 24,
        newVersion: 0,
      }),
    ).rejects.toThrow(/newVersion/);
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("OPT-16: impact-graph (PostgreSQL RLS integration)", () => {
  const schema = "opt16_" + randomUUID().replaceAll("-", "");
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

  it("3D with real PostgreSQL RLS policies", async () => {
    await database.transaction(userA, async (txA) => {
      await database.transaction(userB, async (txB) => {
        await runScenario3D(txA, txB);
      });
    });
  });
});
