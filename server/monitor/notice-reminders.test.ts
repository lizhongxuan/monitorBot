import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pendingAddsUp, pendingFromItems, pendingPlace } from "../../web/monitor/src/pending-contract.ts";
import { listReminders } from "./local-reminders.ts";
import { pendingDecisions, pendingItems, tellNotice } from "./notice-reminders.ts";
import { seedLocalFixture } from "./seed.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const scope = { organizationId: ORG, projectId: PROJECT, userId: USER };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("D1 一行告知 and 等你决定计数 (database)", () => {
  const schema = "d1notice_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const q = async <T extends object>(sql: string, args: unknown[] = []) => (await database.transaction(scope, tx => tx.query<T>(sql, args))).rows;
  const notices = (target: string) => q<{ title: string; merged_count: number; target_type: string }>(
    "SELECT title, merged_count, target_type FROM monitor_reminders WHERE kind='NOTICE' AND user_id=$1 AND target_id=$2", [USER, target]);

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("a repair that succeeded is told once as a NOTICE with its link; an automatic retry writes no reminder", async () => {
    const rule = randomUUID();
    const repair = { event: "AUTO_REPAIR" as const, target: { type: "rule" as const, id: rule, name: "支付失败" }, version: 2, detail: "改了字段映射" };
    const first = await database.transaction(scope, tx => tellNotice(tx, repair));
    expect(first).toMatchObject({ told: "notice", created: 1 });
    // The same repair again (a retry of the job, a restart) is not told twice, even after the merge window.
    const again = await database.transaction(scope, tx => tellNotice(tx, repair, { now: new Date(Date.now() + 60_000) }));
    expect(again).toMatchObject({ told: "notice", created: 0, merged: 0, repeated: 1 });
    expect(await notices(rule)).toEqual([{ title: "自动修好了规则「支付失败」", merged_count: 1, target_type: "rule" }]);
    const listed = (await database.transaction(scope, tx => listReminders(tx))).items.find(r => r.target?.id === rule);
    expect(listed).toMatchObject({ kind: "NOTICE", body: "改了字段映射", target: { type: "rule", id: rule } });

    const before = (await q("SELECT 1 FROM monitor_reminders")).length;
    expect(await database.transaction(scope, tx => tellNotice(tx, { event: "AUTO_RETRY", target: { type: "rule", id: rule }, version: 2 })))
      .toEqual({ told: "silent" });
    expect((await q("SELECT 1 FROM monitor_reminders")).length).toBe(before);
    expect(await q("SELECT 1 FROM audit_log WHERE action='notice.silent' AND object_id=$1", [rule])).toHaveLength(1);
  });

  it("notices about the same thing within 10 seconds merge into one line; a merged one is still told only once", async () => {
    const rule = randomUUID();
    const v = (version: number) => ({ event: "AUTO_REPAIR" as const, target: { type: "rule" as const, id: rule, name: "订单" }, version });
    await database.transaction(scope, tx => tellNotice(tx, v(1)));
    expect(await database.transaction(scope, tx => tellNotice(tx, v(2)))).toMatchObject({ merged: 1, created: 0 });
    expect(await database.transaction(scope, tx => tellNotice(tx, v(2)))).toMatchObject({ repeated: 1, merged: 0 });
    expect(await notices(rule)).toEqual([{ title: "自动修好了规则「订单」（共 2 次）", merged_count: 2, target_type: "rule" }]);
    // Past the window a new version is its own line.
    expect(await database.transaction(scope, tx => tellNotice(tx, v(3), { now: new Date(Date.now() + 11_000) }))).toMatchObject({ created: 1 });
    expect(await notices(rule)).toHaveLength(2);
  });

  it("round 3 (X23, W1): moni's answers are silent — audit only, no main-session reminder", async () => {
    const chat = randomUUID();
    for (const n of [1, 2, 3]) expect(await database.transaction(scope, tx => tellNotice(tx,
      { event: "MONI_ANSWERED", target: { type: "chat", id: chat, name: "写周报" }, version: n }, { now: new Date(Date.now() + n * 60_000) }))).toEqual({ told: "silent" });
    expect(await notices(chat)).toEqual([]);
    const audited = await q<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE organization_id=$1 AND project_id=$2
      AND action='notice.silent' AND object_id=$3`, [ORG, PROJECT, chat]);
    expect(audited[0]!.n).toBe(3);
  });

  it("the 等你决定 number has four parts that add up; an open data-source gap counts under 监控", async () => {
    const before = await database.transaction(scope, pendingDecisions);
    expect(pendingAddsUp(before)).toBe(true);
    await q(`INSERT INTO gaps (id, organization_id, project_id, gap_key, kind, title, reason, created_by)
      VALUES ($1,$2,$3,$4,'DATA','缺订单来源','没有订单数据',$5)`, [randomUUID(), ORG, PROJECT, "d1-" + randomUUID(), USER]);
    const after = await database.transaction(scope, pendingDecisions);
    expect(after).toEqual({ ...before, monitors: before.monitors + 1, total: before.total + 1 });
    expect(pendingAddsUp(after)).toBe(true);
    // Design (task list 等你决定): the rows behind the number; the new gap is one row, said as where it waits.
    const items = await database.transaction(scope, pendingItems);
    expect(pendingFromItems(items)).toEqual(after);
    const gap = items.find(i => i.title === "缺订单来源");
    expect(gap).toMatchObject({ part: "monitors", kind: "gap", taskId: null });
    expect(Number.isFinite(Date.parse(gap!.updatedAt))).toBe(true);
    expect(pendingPlace(gap!)).toBe("缺的数据来源 · 在监控页「AI 述求箱」");
  });
});
