// OPT-12: R&D delivery dependency graph, single-writer copy lock, reply resolution (7C),
// missing-source blocking (7D), and acceptance test_report hardening (skipped/todo & expectedCodeRevision).
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import { oneItemGoal } from "./ledger/test-fixtures.ts";
import {
  acquireCopyLock,
  applyReplyResolution,
  listDeliveryItems,
  markBlockedMissingSource,
  releaseCopyLock,
  upsertDeliveryItem,
} from "./delivery-graph.ts";
import { judge, nodeTestSummary } from "./managed-bots/acceptance.ts";

describe("OPT-12: acceptance.ts test_report hardening (unit)", () => {
  const baseRun = {
    exitCode: 0,
    timedOut: false,
    aborted: false,
    sandboxed: true,
    stdout: "",
    stderr: "",
  };

  it("parses skipped, todo, and TAP # SKIP / # TODO directives in nodeTestSummary", () => {
    expect(nodeTestSummary("ℹ tests 3\nℹ pass 2\nℹ fail 0\nℹ skipped 1\nℹ todo 0\n")).toEqual({
      passed: 2,
      failed: 0,
      skipped: 1,
    });
    expect(nodeTestSummary("# pass 2\n# fail 0\n# skipped 1\n# todo 2\n")).toEqual({
      passed: 2,
      failed: 0,
      skipped: 3,
    });
    expect(nodeTestSummary("ok 1 - works\nok 2 - bypassed # SKIP flaky\nok 3 - later # TODO\n# pass 1\n# fail 0\n")).toEqual({
      passed: 1,
      failed: 0,
      skipped: 2,
    });
    // Preserves backwards-compatible shape when zero tests are skipped
    expect(nodeTestSummary("ℹ tests 1\nℹ pass 1\nℹ fail 0\n")).toEqual({ passed: 1, failed: 0 });
  });

  it("fails test_report when skipped or todo tests exceed maxSkipped (default 0)", () => {
    const check = { kind: "test_report" as const, command: ["npx", "vitest", "run"], minPassed: 1 };

    // vitest/jest JSON with numPendingTests > 0
    const pendingRes = judge(check, "vitest", {
      ...baseRun,
      report: JSON.stringify({ success: true, numPassedTests: 5, numFailedTests: 0, numPendingTests: 1, numTodoTests: 0 }),
    });
    expect(pendingRes.ok).toBe(false);
    expect(pendingRes.detail).toContain("跳过 1");

    // vitest/jest JSON with numTodoTests > 0
    const todoRes = judge(check, "vitest", {
      ...baseRun,
      report: JSON.stringify({ success: true, numPassedTests: 5, numFailedTests: 0, numPendingTests: 0, numTodoTests: 2 }),
    });
    expect(todoRes.ok).toBe(false);
    expect(todoRes.detail).toContain("跳过 2");

    // node --test TAP with # SKIP
    const nodeSkipRes = judge({ kind: "test_report", command: ["node", "--test"] }, "node-test", {
      ...baseRun,
      stdout: "ok 1 - a\nok 2 - b # SKIP\n# pass 1\n# fail 0\n# skipped 1\n",
    });
    expect(nodeSkipRes.ok).toBe(false);
    expect(nodeSkipRes.detail).toContain("跳过 1");

    // Explicitly allowing maxSkipped: 1 permits 1 skipped test and reports skipped in detail
    const allowedRes = judge({ ...check, maxSkipped: 1 }, "vitest", {
      ...baseRun,
      report: JSON.stringify({ success: true, numPassedTests: 5, numFailedTests: 0, numPendingTests: 1, numTodoTests: 0 }),
    });
    expect(allowedRes.ok).toBe(true);
    expect(allowedRes.detail).toContain("跳过 1");
  });

  it("enforces expectedCodeRevision so stale test reports never validate newer builds", () => {
    const check = {
      kind: "test_report" as const,
      command: ["npx", "vitest", "run"],
      expectedCodeRevision: "rev-2026-12-21-b",
    };

    const staleReport = judge(check, "vitest", {
      ...baseRun,
      report: JSON.stringify({
        success: true,
        numPassedTests: 4,
        numFailedTests: 0,
        numPendingTests: 0,
        codeRevision: "rev-2026-12-21-a",
      }),
    });
    expect(staleReport.ok).toBe(false);
    expect(staleReport.detail).toContain("版本不匹配");

    const missingRevision = judge(check, "vitest", {
      ...baseRun,
      report: JSON.stringify({ success: true, numPassedTests: 4, numFailedTests: 0, numPendingTests: 0 }),
    });
    expect(missingRevision.ok).toBe(false);
    expect(missingRevision.detail).toContain("缺失");

    const matchingReport = judge(check, "vitest", {
      ...baseRun,
      report: JSON.stringify({
        success: true,
        numPassedTests: 4,
        numFailedTests: 0,
        numPendingTests: 0,
        codeRevision: "rev-2026-12-21-b",
      }),
    });
    expect(matchingReport.ok).toBe(true);
    expect(matchingReport.detail).toContain("通过 4 项");
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const userA = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const userB = { organizationId: ORG, projectId: PROJECT, userId: "fixture-viewer" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("OPT-12: delivery graph & copy locks (local database)", () => {
  const schema = "opt12_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const txA = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(userA, work);
  const txB = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(userB, work);
  let taskIdA = "";

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    taskIdA = randomUUID();
    await txA(async tx => {
      await oneItemGoal(tx, taskIdA);
      await tx.query(
        `INSERT INTO monitor_tasks (organization_id, project_id, user_id, id, request_id, request_digest, title, status, goal_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'OPT-12 R&D Delivery', 'RUNNING', $4)`,
        [userA.organizationId, userA.projectId, userA.userId, taskIdA, "req-" + taskIdA, "digest-" + taskIdA],
      );
    });
  }, 30_000);

  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("enforces single-writer copy lock with renewal, owner-only release, and TTL expiry", async () => {
    const t0 = new Date("2026-12-21T10:00:00Z");
    const writer1 = randomUUID();
    const writer2 = randomUUID();

    const lock1 = await txA(tx => acquireCopyLock(tx, userA, "repo/orders-service", writer1, 60_000, t0));
    expect(lock1.acquired).toBe(true);
    expect(lock1.holderTaskId).toBe(writer1);

    // Concurrent second writer is denied while lock is active
    const lock2Blocked = await txA(tx => acquireCopyLock(tx, userA, "repo/orders-service", writer2, 60_000, new Date("2026-12-21T10:00:30Z")));
    expect(lock2Blocked.acquired).toBe(false);
    expect(lock2Blocked.holderTaskId).toBe(writer1);

    // Non-holder cannot release lock
    const badRelease = await txA(tx => releaseCopyLock(tx, userA, "repo/orders-service", writer2));
    expect(badRelease).toBe(false);

    // Holder can release lock
    const released = await txA(tx => releaseCopyLock(tx, userA, "repo/orders-service", writer1));
    expect(released).toBe(true);

    // Now writer2 can acquire, and after TTL expires writer1 can take over
    const lock2 = await txA(tx => acquireCopyLock(tx, userA, "repo/orders-service", writer2, 30_000, new Date("2026-12-21T10:00:31Z")));
    expect(lock2.acquired).toBe(true);

    const afterExpiry = await txA(tx => acquireCopyLock(tx, userA, "repo/orders-service", writer1, 60_000, new Date("2026-12-21T10:01:05Z")));
    expect(afterExpiry.acquired).toBe(true);
    expect(afterExpiry.holderTaskId).toBe(writer1);
  });

  it("7C: applies reply resolution with deadline, verified owner, non-substantive guard, and dependency promotion", async () => {
    await txA(async tx => {
      await upsertDeliveryItem(tx, userA, {
        taskId: taskIdA,
        itemKey: "q-contract-field",
        kind: "question",
        ownerRef: "pm-alice",
        ownerRole: "PM",
        status: "waiting_reply",
      });
      await upsertDeliveryItem(tx, userA, {
        taskId: taskIdA,
        itemKey: "q-other-open",
        kind: "question",
        ownerRef: "qa-bob",
        ownerRole: "QA",
        status: "waiting_reply",
      });
      await upsertDeliveryItem(tx, userA, {
        taskId: taskIdA,
        itemKey: "code-export-patch",
        kind: "code",
        dependsOn: ["q-contract-field"],
        status: "pending",
      });
      await upsertDeliveryItem(tx, userA, {
        taskId: taskIdA,
        itemKey: "report-final",
        kind: "report",
        dependsOn: ["q-contract-field", "q-other-open"],
        status: "pending",
      });
    });

    const deadlineAt = new Date("2026-12-21T12:00:00Z");

    // Late comment after deadline NEVER reopens or applies
    const lateRes = await txA(tx => applyReplyResolution(tx, userA, {
      taskId: taskIdA,
      questionKey: "q-contract-field",
      authorRef: "pm-alice",
      resolvesQuestion: true,
      decision: "保留字段",
      now: new Date("2026-12-21T12:00:01Z"),
      deadlineAt,
    }));
    expect(lateRes).toEqual({ applied: false, reason: "after_deadline", promotedKeys: [] });

    // Unverified author is rejected
    const wrongAuthor = await txA(tx => applyReplyResolution(tx, userA, {
      taskId: taskIdA,
      questionKey: "q-contract-field",
      authorRef: "random-user",
      resolvesQuestion: true,
      decision: "随便改",
      now: new Date("2026-12-21T11:00:00Z"),
      deadlineAt,
    }));
    expect(wrongAuthor).toEqual({ applied: false, reason: "unverified_author", promotedKeys: [] });

    // Non-substantive reply ("11:00 收到") keeps waiting_reply
    const ackOnly = await txA(tx => applyReplyResolution(tx, userA, {
      taskId: taskIdA,
      questionKey: "q-contract-field",
      authorRef: "pm-alice",
      resolvesQuestion: false,
      evidenceQuote: "11:00 收到",
      now: new Date("2026-12-21T11:00:00Z"),
      deadlineAt,
    }));
    expect(ackOnly).toEqual({ applied: false, reason: "non_substantive", promotedKeys: [] });

    // Substantive reply from verified owner before deadline marks question verified and promotes satisfied dependents
    const resolved = await txA(tx => applyReplyResolution(tx, userA, {
      taskId: taskIdA,
      questionKey: "q-contract-field",
      authorRef: "pm-alice",
      resolvesQuestion: true,
      decision: "订单号按字符串原样导出",
      evidenceQuote: "订单号保留前导零，按文本列导出",
      now: new Date("2026-12-21T11:30:00Z"),
      deadlineAt,
    }));
    expect(resolved.applied).toBe(true);
    if (!resolved.applied) return;
    expect(resolved.question.status).toBe("verified");
    expect(await txA(tx=>applyReplyResolution(tx,userA,{taskId:taskIdA,questionKey:"q-contract-field",
      authorRef:"pm-alice",resolvesQuestion:false}))).toMatchObject({applied:false,reason:"already_closed"});
    expect(resolved.promotedKeys).toEqual(["code-export-patch"]);

    const itemsA = await txA(tx => listDeliveryItems(tx, userA, taskIdA));
    const byKey = new Map(itemsA.map(item => [item.itemKey, item]));
    expect(byKey.get("code-export-patch")?.status).toBe("ready");
    // report-final still depends on q-other-open, so it stays pending
    expect(byKey.get("report-final")?.status).toBe("pending");

    // Member-level RLS: userB cannot see userA's delivery items
    const itemsB = await txB(tx => listDeliveryItems(tx, userB, taskIdA));
    expect(itemsB).toHaveLength(0);
  });

  it("拒绝依赖环，换代码后逐层作废旧验收",async()=>{
    const save=(key:string,dependsOn:string[],versionHash="1")=>txA(tx=>upsertDeliveryItem(tx,userA,{
      taskId:taskIdA,itemKey:key,kind:key==="code"?"code":"report",versionHash,dependsOn,status:"verified"}));
    await save("code",[]);
    await save("checks",["code"]);
    await save("handover",["checks"]);
    await expect(save("code",["handover"])).rejects.toThrow();
    await save("code",[],"2");
    const rows=await txA(tx=>listDeliveryItems(tx,userA,taskIdA));
    expect(rows.filter(i=>i.status==="stale").map(i=>i.itemKey).sort()).toEqual(["checks","handover"]);
  });

  it("7D: explicitly marks blocked_missing_source when original input already lost leading zeros", async () => {
    await txA(tx => upsertDeliveryItem(tx, userA, {
      taskId: taskIdA,
      itemKey: "sample-customer-csv",
      kind: "sample",
      status: "pending",
    }));

    const blocked = await txA(tx => markBlockedMissingSource(
      tx,
      userA,
      taskIdA,
      "sample-customer-csv",
      "原始输入 CSV 中的客户编号已丢失前导零，无法从现有样本恢复，需向数据源索取原始文本导出",
    ));
    expect(blocked).not.toBeNull();
    expect(blocked?.status).toBe("blocked_missing_source");
    expect(blocked?.evidence.blockedReason).toContain("前导零");
  });
});
