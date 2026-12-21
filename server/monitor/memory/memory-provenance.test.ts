// OPT-10: Memory provenance, project/member isolation (1C), exposure audit, and epoch staleness (1D).
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import {
  currentMemoryEpoch,
  filterApplicableMemories,
  isThreadMemoryStale,
  listMemoryExposures,
  recordMemoryExposure,
  type ProvenanceMemoryItem,
} from "./memory-provenance.ts";

describe("OPT-10: filterApplicableMemories (unit)", () => {
  const now = new Date("2026-12-21T12:00:00Z");

  const baseItems: ProvenanceMemoryItem[] = [
    {
      id: "m-global-format",
      topic: "报表格式",
      value: "CSV",
      project: "",
      status: "active",
      category: "preference",
      confirmed: true,
    },
    {
      id: "m-global-lang",
      topic: "语言",
      value: "中文",
      project: "",
      status: "active",
      category: "fact",
      confirmed: true,
    },
    {
      id: "m-proj-a-format",
      topic: "报表格式",
      value: "Excel",
      project: "项目A",
      status: "active",
      category: "decision",
      confirmed: true,
    },
    {
      id: "m-proj-a-secret",
      topic: "发布窗口",
      value: "周五晚",
      project: "项目A",
      status: "active",
      category: "decision",
      confirmed: true,
    },
    {
      id: "m-forgotten",
      topic: "旧习惯",
      value: "发邮件",
      project: "",
      status: "forgotten",
      category: "preference",
      confirmed: true,
    },
    {
      id: "m-expired",
      topic: "临时值班",
      value: "本周暂停提醒",
      project: "",
      status: "active",
      category: "decision",
      expiresAt: "2026-12-21T11:59:59Z",
      confirmed: true,
    },
    {
      id: "m-future",
      topic: "下周安排",
      value: "周一评审",
      project: "",
      status: "active",
      category: "decision",
      expiresAt: "2026-12-22T00:00:00Z",
      confirmed: true,
    },
    {
      id: "m-unconfirmed-inf",
      topic: "推测偏好",
      value: "喜欢深色模式",
      project: "",
      status: "active",
      category: "inference",
      confidence: 0.6,
      confirmed: false,
    },
    {
      id: "m-confirmed-inf",
      topic: "确认推断",
      value: "上午专注写代码",
      project: "",
      status: "active",
      category: "inference",
      confidence: 0.9,
      confirmed: true,
    },
  ];

  it("1C: enforces project isolation so project A items never leak into project B while global items apply to both", () => {
    const forA = filterApplicableMemories(baseItems, { project: "项目A", now });
    const idsA = forA.map(m => m.id);
    // Project A gets its own items, global non-shadowed items, future non-expired, and confirmed inference
    expect(idsA).toContain("m-proj-a-format");
    expect(idsA).toContain("m-proj-a-secret");
    expect(idsA).toContain("m-global-lang");
    expect(idsA).toContain("m-future");
    expect(idsA).toContain("m-confirmed-inf");
    // Global '报表格式' is shadowed by project A's '报表格式'
    expect(idsA).not.toContain("m-global-format");

    const forB = filterApplicableMemories(baseItems, { project: "项目B", now });
    const idsB = forB.map(m => m.id);
    // Project B gets global items and NEVER sees project A items
    expect(idsB).toContain("m-global-format");
    expect(idsB).toContain("m-global-lang");
    expect(idsB).toContain("m-future");
    expect(idsB).toContain("m-confirmed-inf");
    expect(idsB).not.toContain("m-proj-a-format");
    expect(idsB).not.toContain("m-proj-a-secret");

    // Unscoped query gets global items only
    const forGlobal = filterApplicableMemories(baseItems, { project: "", now });
    expect(forGlobal.map(m => m.id)).not.toContain("m-proj-a-secret");
    expect(forGlobal.map(m => m.id)).toContain("m-global-format");
  });

  it("excludes forgotten, expired, and unconfirmed inferences unless explicitly requested", () => {
    const defaultFiltered = filterApplicableMemories(baseItems, { project: "项目B", now });
    const ids = defaultFiltered.map(m => m.id);
    expect(ids).not.toContain("m-forgotten");
    expect(ids).not.toContain("m-expired");
    expect(ids).not.toContain("m-unconfirmed-inf");

    const withUnconfirmed = filterApplicableMemories(baseItems, {
      project: "项目B",
      now,
      includeUnconfirmedInferences: true,
    });
    expect(withUnconfirmed.map(m => m.id)).toContain("m-unconfirmed-inf");
    expect(withUnconfirmed.map(m => m.id)).not.toContain("m-forgotten");
    expect(withUnconfirmed.map(m => m.id)).not.toContain("m-expired");
  });

  it("enforces member/tenant scope isolation when items carry scope markers", () => {
    const items: ProvenanceMemoryItem[] = [
      { id: "a", topic: "t", value: "v", status: "active", organizationId: "org1", projectId: "p1", userId: "u1" },
      { id: "b", topic: "t", value: "v", status: "active", organizationId: "org1", projectId: "p1", userId: "u2" },
    ];
    const res = filterApplicableMemories(items, {
      now,
      scope: { organizationId: "org1", projectId: "p1", userId: "u1" },
    });
    expect(res.map(i => i.id)).toEqual(["a"]);
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const userA = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const userB = { organizationId: ORG, projectId: PROJECT, userId: "fixture-viewer" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("OPT-10: memory provenance & staleness (local database)", () => {
  const schema = "opt10_" + randomUUID().replaceAll("-", "");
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

  it("1D: bumps memory epoch on edit/forget, isolates exposures by RLS, and detects stale threads", async () => {
    const epoch0 = await txA(tx => currentMemoryEpoch(tx, userA));
    expect(epoch0).toBe(0);

    // Insert an active preference with new OPT-10 columns
    const prefId = randomUUID();
    await txA(tx => tx.query(
      `INSERT INTO monitor_preferences (
         organization_id, project_id, user_id, id, topic, value, subject_project,
         source, kind, status, use, sensitive, category, version, confidence, confirmed
       ) VALUES ($1, $2, $3, $4, '导出格式', 'CSV', '', 'chat', 'preference', 'active', '交付', false, 'preference', 1, 0.95, true)`,
      [userA.organizationId, userA.projectId, userA.userId, prefId],
    ));

    const epoch1 = await txA(tx => currentMemoryEpoch(tx, userA));
    expect(epoch1).toBeGreaterThan(epoch0);

    // Record memory exposure separately for candidates, injected, and cited
    const turnId = randomUUID();
    const recorded = await txA(tx => recordMemoryExposure(tx, userA, {
      targetType: "chat_turn",
      targetId: turnId,
      revision: 1,
      memoryEpoch: epoch1,
      candidates: [{ id: prefId, topic: "导出格式" }, { id: "other", topic: "其他" }],
      injected: [{ id: prefId, topic: "导出格式", category: "preference", version: 1 }],
      cited: [{ id: prefId, topic: "导出格式" }],
    }));
    expect(recorded.candidates).toHaveLength(2);
    expect(recorded.injected).toHaveLength(1);
    expect(recorded.cited).toHaveLength(1);
    expect(recorded.memoryEpoch).toBe(epoch1);

    const listA = await txA(tx => listMemoryExposures(tx, userA, "chat_turn", turnId));
    expect(listA).toHaveLength(1);
    expect(listA[0]!.id).toBe(recorded.id);

    // Member-level RLS: userB cannot see userA's exposure records
    const listB = await txB(tx => listMemoryExposures(tx, userB, "chat_turn", turnId));
    expect(listB).toHaveLength(0);

    // Thread is fresh at epoch1 with active prefId
    const staleBefore = await txA(tx => isThreadMemoryStale(tx, userA, {
      lastEpoch: epoch1,
      injectedIds: [prefId],
    }));
    expect(staleBefore).toBe(false);

    // Forget the preference -> epoch advances and thread is immediately stale (1D)
    await txA(tx => tx.query(
      `UPDATE monitor_preferences
       SET status = 'forgotten', forgotten_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4`,
      [userA.organizationId, userA.projectId, userA.userId, prefId],
    ));

    const epoch2 = await txA(tx => currentMemoryEpoch(tx, userA));
    expect(epoch2).toBeGreaterThan(epoch1);

    const staleAfterForget = await txA(tx => isThreadMemoryStale(tx, userA, {
      lastEpoch: epoch1,
      injectedIds: [prefId],
    }));
    expect(staleAfterForget).toBe(true);

    // Even if caller passes epoch2 as lastEpoch, the forgotten injectedId still marks the thread stale
    const staleEvenWithNewEpoch = await txA(tx => isThreadMemoryStale(tx, userA, {
      lastEpoch: epoch2,
      injectedIds: [prefId],
    }));
    expect(staleEvenWithNewEpoch).toBe(true);

    // UserB's epoch is completely isolated from userA's changes
    const epochB = await txB(tx => currentMemoryEpoch(tx, userB));
    expect(epochB).toBe(0);
  });
});
