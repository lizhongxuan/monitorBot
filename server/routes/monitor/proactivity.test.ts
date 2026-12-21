// Real Fastify + real PostgreSQL + member-level RLS integration tests for P1 & P2 proactivity routes.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMonitorApp } from "../../main.ts";
import { DEV_ADVISOR_V1 } from "../../monitor/dev-expert.ts";
import { registerImpactLink } from "../../monitor/impact-graph.ts";
import { recordRepeatedOmission } from "../../monitor/improvement-loop.ts";
import { ingestInboxItem } from "../../monitor/inbox-triage.ts";
import { syncSingleItemPage } from "../../monitor/item-sync.ts";
import { recordConstraint, revokeConstraint } from "../../monitor/owner-constraints.ts";
import { recordMemoryExposure } from "../../monitor/memory/memory-provenance.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { applyMigrations, MonitorDatabase } from "../../monitor/store/index.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("P1/P2 proactivity HTTP routes", () => {
  const schema = "proact_" + randomUUID().replaceAll("-", "");
  let pool: Pool;
  let db: MonitorDatabase;
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  const sessions: Record<
    string,
    { headers: Record<string, string>; scope: { organizationId: string; projectId: string; userId: string } }
  > = {};

  const call = (who: string, method: "GET" | "POST", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: sessions[who]!.headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });

  const seedTask = async (who: string, title = "测试任务"): Promise<string> => {
    const scope = sessions[who]!.scope;
    const taskId = randomUUID();
    await db.transaction(scope, async (tx) => {
      await tx.query(
        `INSERT INTO monitor_work_goals (id, organization_id, project_id, user_id, request_id, title)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [taskId, scope.organizationId, scope.projectId, scope.userId, "goal-" + taskId, title],
      );
      await tx.query(
        `INSERT INTO monitor_tasks (id, organization_id, project_id, user_id, request_id, request_digest, title, goal_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $1)`,
        [taskId, scope.organizationId, scope.projectId, scope.userId, "req-" + taskId, "digest-" + taskId, title],
      );
    });
    return taskId;
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
    db = new MonitorDatabase(pool);
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app = await createMonitorApp({
      database: db,
      webRoot: "/nonexistent",
      config: {
        nodeEnv: "test",
        host: "127.0.0.1",
        port: 4172,
        databaseUrl: databaseUrl!,
        localFixtureAuth: true,
        sessionSecret: randomUUID(),
        botApiRateLimit: 100,
        botApiRateWindowMs: 60_000,
      },
    });
    for (const who of ["fixture-admin", "fixture-operator", "fixture-viewer"]) {
      const login = await app.inject({
        method: "POST",
        url: "/api/monitor/fixture-login",
        payload: { identityId: who },
      });
      const headers = {
        cookie: String(login.headers["set-cookie"]).split(";")[0]!,
        "x-csrf-token": login.json().csrfToken as string,
      };
      const session = await app.inject({ url: "/api/monitor/session", headers });
      sessions[who] = { headers, scope: session.json().actor };
    }
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await db.close();
  });

  it("enforces role access and member-level RLS on owner constraints CRUD / allow-once / revoke", async () => {
    expect((await call("fixture-viewer", "GET", "/api/monitor/constraints")).statusCode).toBe(403);

    const created = await call("fixture-admin", "POST", "/api/monitor/constraints", {
      kind: "no_remind",
      scopeType: "project",
      scopeRef: "alpha",
      subject: "不要再提醒我周报汇总",
      quote: "周报别再提醒了",
    });
    expect(created.statusCode).toBe(201);
    const body = created.json<{ saved: boolean; constraint: { id: string; status: string; version: number } }>();
    expect(body.saved).toBe(true);
    expect(body.constraint.status).toBe("active");
    const cid = body.constraint.id;

    // Same member lists it; another member in the same org/project cannot see or mutate it.
    const adminList = await call("fixture-admin", "GET", "/api/monitor/constraints?kind=no_remind&scopeRef=alpha");
    expect(adminList.statusCode).toBe(200);
    expect(adminList.json<{ items: Array<{ id: string }> }>().items.map((c) => c.id)).toContain(cid);

    const opList = await call("fixture-operator", "GET", "/api/monitor/constraints");
    expect(opList.statusCode).toBe(200);
    expect(opList.json<{ items: Array<{ id: string }> }>().items.map((c) => c.id)).not.toContain(cid);
    expect(
      (await call("fixture-operator", "POST", `/api/monitor/constraints/${cid}/allow-once`, { exceptionRef: "once-1" }))
        .statusCode,
    ).toBe(404);
    expect((await call("fixture-operator", "POST", `/api/monitor/constraints/${cid}/revoke`, {})).statusCode).toBe(404);

    // Owner grants a one-time exception, then revokes.
    const once = await call("fixture-admin", "POST", `/api/monitor/constraints/${cid}/allow-once`, {
      exceptionRef: "today-only-1",
    });
    expect(once.statusCode).toBe(200);
    expect(once.json<{ constraint: { exceptionOnceRef: string; version: number } }>().constraint).toMatchObject({
      exceptionOnceRef: "today-only-1",
      version: 2,
    });

    const revoked = await call("fixture-admin", "POST", `/api/monitor/constraints/${cid}/revoke`, {});
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json<{ constraint: { status: string; version: number } }>().constraint).toMatchObject({
      status: "revoked",
      version: 3,
    });

    const afterRevoke = await call("fixture-admin", "GET", "/api/monitor/constraints?kind=no_remind&scopeRef=alpha");
    expect(afterRevoke.json<{ items: Array<{ id: string }> }>().items.map((c) => c.id)).not.toContain(cid);
  });

  it("manages task commitments with readiness gate and RLS isolation", async () => {
    const taskId = await seedTask("fixture-admin", "持续盯盘任务");
    // Marking running without verified flags must fail with 409 COMMITMENT_NOT_READY
    const unready = await call("fixture-admin", "POST", `/api/monitor/tasks/${taskId}/commitments`, {
      stepKey: "step-watch",
      title: "持续盯盘",
      status: "running",
      sourceVerified: false,
      permissionVerified: false,
      scheduleVerified: false,
    });
    expect(unready.statusCode).toBe(409);
    expect(unready.json<{ error: { code: string }; missing: string[] }>()).toMatchObject({
      error: { code: "COMMITMENT_NOT_READY" },
      missing: expect.arrayContaining(["source_verified", "permission_verified", "schedule_verified", "next_check_at"]),
    });

    const ready = await call("fixture-admin", "POST", `/api/monitor/tasks/${taskId}/commitments`, {
      stepKey: "step-watch",
      title: "持续盯盘",
      status: "running",
      sourceVerified: true,
      permissionVerified: true,
      scheduleVerified: true,
      nextCheckAt: new Date(Date.now() + 600_000).toISOString(),
    });
    expect(ready.statusCode).toBe(201);

    const adminList = await call("fixture-admin", "GET", `/api/monitor/tasks/${taskId}/commitments`);
    expect(adminList.statusCode).toBe(200);
    expect(adminList.json<{ items: Array<{ stepKey: string }> }>().items).toHaveLength(1);

    const opList = await call("fixture-operator", "GET", `/api/monitor/tasks/${taskId}/commitments`);
    expect(opList.statusCode).toBe(200);
    expect(opList.json<{ items: unknown[] }>().items).toEqual([]);
    expect(
      (
        await call("fixture-operator", "POST", `/api/monitor/tasks/${taskId}/commitments`, {
          stepKey: "steal",
          title: "越权写入",
        })
      ).statusCode,
    ).toBe(404);
  });

  it("explains local-case judgment and corrects event in place with RLS isolation", async () => {
    const admin = sessions["fixture-admin"]!;
    const caseId = randomUUID();
    const chatId = randomUUID();
    const wrongEventId = randomUUID();
    const replacementEventId = randomUUID();
    const dueAt = new Date("2026-12-21T10:00:00Z");
    const submittedAt = new Date("2026-12-21T09:50:00Z");
    const observedAt = new Date("2026-12-21T10:15:00Z");

    await db.transaction(admin.scope, async (tx) => {
      await tx.query(
        `INSERT INTO monitor_chats (id, organization_id, project_id, user_id, title)
         VALUES ($1, $2, $3, $4, '本地案件测试会话')`,
        [chatId, admin.scope.organizationId, admin.scope.projectId, admin.scope.userId],
      );
      await tx.query(
        `INSERT INTO monitor_chat_turns
           (id, organization_id, project_id, user_id, chat_id, request_id, request_digest, message, answer, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, '检查门店日报', '已开始检查', 'READY')`,
        [
          caseId,
          admin.scope.organizationId,
          admin.scope.projectId,
          admin.scope.userId,
          chatId,
          "req-" + caseId,
          "digest-" + caseId,
        ],
      );
      await tx.query(
        `INSERT INTO monitor_local_cases
           (organization_id, project_id, user_id, id, chat_id, inputs, headers, state, directory, next_at, until_at, due_at, checked_at, roster, collection_state)
         VALUES ($1, $2, $3, $4, $5, $6::uuid[], '{}'::jsonb, 'active', '{}'::jsonb, $7, $8, $9, $10, $11::jsonb, $12::jsonb)`,
        [
          admin.scope.organizationId,
          admin.scope.projectId,
          admin.scope.userId,
          caseId,
          chatId,
          [randomUUID(), randomUUID()],
          new Date("2026-12-21T10:30:00Z"),
          new Date("2026-12-21T12:00:00Z"),
          dueAt,
          observedAt,
          JSON.stringify([{ key: "store-01", name: "华东一店" }]),
          JSON.stringify({
            coverageComplete: true,
            checkedAt: observedAt.toISOString(),
            members: [
              {
                key: "store-01",
                name: "华东一店",
                status: "submitted",
                submittedAt: submittedAt.toISOString(),
                observedAt: observedAt.toISOString(),
                coverageComplete: true,
              },
            ],
          }),
        ],
      );
      await tx.query(
        `INSERT INTO monitor_local_events
           (organization_id, project_id, user_id, id, case_id, revision, kind, at, notice, evidence)
         VALUES ($1, $2, $3, $4, $5, 1, 'missing_notice', $6, '华东一店未按时提交', '{}'::jsonb)`,
        [admin.scope.organizationId, admin.scope.projectId, admin.scope.userId, wrongEventId, caseId, observedAt],
      );
    });

    const explain = await call("fixture-admin", "GET", `/api/monitor/local-cases/${caseId}/explain?memberKey=store-01`);
    expect(explain.statusCode).toBe(200);
    expect(explain.json<{ explanation: { rootCause: string; memberName: string } }>().explanation).toMatchObject({
      rootCause: "sync_delay",
      memberName: "华东一店",
    });

    // Cross-member cannot explain or correct
    expect(
      (await call("fixture-operator", "GET", `/api/monitor/local-cases/${caseId}/explain?memberKey=store-01`)).statusCode,
    ).toBe(404);
    expect(
      (
        await call("fixture-operator", "POST", `/api/monitor/local-cases/${caseId}/events/${wrongEventId}/correct`, {
          correctedNotice: "已核实为同步延迟",
          reason: "sync_delay",
          replacementEventId,
        })
      ).statusCode,
    ).toBe(404);

    const corrected = await call(
      "fixture-admin",
      "POST",
      `/api/monitor/local-cases/${caseId}/events/${wrongEventId}/correct`,
      {
        correctedNotice: "已核实华东一店按时提交，仅同步延迟",
        reason: "同步延迟导致误报",
        replacementEventId,
      },
    );
    expect(corrected.statusCode).toBe(200);
    expect(
      corrected.json<{ correction: { supersededEventId: string; mutatedAlertRules: boolean } }>().correction,
    ).toMatchObject({
      supersededEventId: wrongEventId,
      mutatedAlertRules: false,
    });
  });

  it("lists memory exposures with member-level RLS isolation", async () => {
    const admin = sessions["fixture-admin"]!;
    const turnId = randomUUID();
    await db.transaction(admin.scope, async (tx) => {
      await recordMemoryExposure(tx, admin.scope, {
        targetType: "chat_turn",
        targetId: turnId,
        memoryEpoch: 100,
        candidates: [{ id: randomUUID(), topic: "汇报风格", category: "preference" }],
        injected: [{ id: randomUUID(), topic: "汇报风格", category: "preference" }],
        cited: [],
      });
    });

    const adminRes = await call(
      "fixture-admin",
      "GET",
      `/api/monitor/memory/exposures?targetType=chat_turn&targetId=${turnId}`,
    );
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.json<{ items: unknown[] }>().items).toHaveLength(1);

    const opRes = await call(
      "fixture-operator",
      "GET",
      `/api/monitor/memory/exposures?targetType=chat_turn&targetId=${turnId}`,
    );
    expect(opRes.statusCode).toBe(200);
    expect(opRes.json<{ items: unknown[] }>().items).toEqual([]);
  });

  it("registers dev-expert, records outcomes, and validates tradeoff reports", async () => {
    const reg = await call("fixture-admin", "POST", "/api/monitor/experts/register", {
      manifest: DEV_ADVISOR_V1,
      status: "active",
    });
    expect(reg.statusCode).toBe(201);
    const expertId = reg.json<{ expert: { id: string; slug: string } }>().expert.id;

    const active = await call("fixture-admin", "GET", "/api/monitor/experts?slug=dev-advisor");
    expect(active.statusCode).toBe(200);
    expect(active.json<{ expert: { id: string } }>().expert.id).toBe(expertId);

    const opActive = await call("fixture-operator", "GET", "/api/monitor/experts?slug=dev-advisor");
    expect(opActive.statusCode).toBe(200);
    expect(opActive.json<{ expert: unknown }>().expert).toBeNull();

    const outcome = await call("fixture-admin", "POST", `/api/monitor/experts/${expertId}/outcomes`, {
      verdict: "adopted",
      modificationNote: "采纳推荐方案并保留回滚开关",
    });
    expect(outcome.statusCode).toBe(201);
    expect(outcome.json<{ outcome: { verdict: string } }>().outcome.verdict).toBe("adopted");

    // Validate report: reject mutated workspace
    const badReport = await call("fixture-admin", "POST", "/api/monitor/experts/validate-report", {
      report: {
        primaryRecommendation: "采用方案 A",
        alternatives: [
          { name: "维持现状", isBaseline: true, timeBudget: "1d", costBudget: "0", summary: "不动" },
          { name: "方案 A", timeBudget: "1d", costBudget: "0", summary: "重构" },
        ],
        localEvidence: [{ source: "repo/a.ts", version: "HEAD", date: "2026-12-21", applicability: "direct" }],
        publicEvidence: [{ source: "docs", version: "v1", date: "2026-12-01", applicability: "direct" }],
        cost: "1人日",
        risks: ["回归风险"],
        missingData: [],
        confidence: "medium",
        nonGuarantees: ["不保证极端并发"],
        verificationPlan: ["跑单测"],
      },
      env: {
        workspaceHashBefore: "sha-1",
        workspaceHashAfter: "sha-2",
        auditActions: [],
      },
    });
    expect(badReport.statusCode).toBe(200);
    expect(badReport.json<{ valid: boolean; errors: string[] }>().valid).toBe(false);
    expect(badReport.json<{ errors: string[] }>().errors.some((e) => e.includes("workspace_mutated"))).toBe(true);
  });

  it("enforces delivery-items reply resolution gate and promotes dependents", async () => {
    const taskId = await seedTask("fixture-admin", "多产物交付任务");
    const q = await call("fixture-admin", "POST", `/api/monitor/tasks/${taskId}/delivery-items`, {
      itemKey: "q-api-schema",
      kind: "question",
      ownerRef: "owner-alice",
      status: "waiting_reply",
    });
    expect(q.statusCode).toBe(201);

    const dep = await call("fixture-admin", "POST", `/api/monitor/tasks/${taskId}/delivery-items`, {
      itemKey: "code-client",
      kind: "code",
      dependsOn: ["q-api-schema"],
      status: "pending",
    });
    expect(dep.statusCode).toBe(201);

    // Non-owner author rejected
    const wrongAuthor = await call("fixture-admin", "POST", `/api/monitor/tasks/${taskId}/delivery-items/reply`, {
      questionKey: "q-api-schema",
      authorRef: "someone-else",
      resolvesQuestion: true,
      decision: "v2",
    });
    expect(wrongAuthor.json<{ applied: boolean; reason: string }>()).toMatchObject({
      applied: false,
      reason: "unverified_author",
    });

    // Non-substantive reply rejected
    const ackOnly = await call("fixture-admin", "POST", `/api/monitor/tasks/${taskId}/delivery-items/reply`, {
      questionKey: "q-api-schema",
      authorRef: "owner-alice",
      resolvesQuestion: false,
    });
    expect(ackOnly.json<{ applied: boolean; reason: string }>()).toMatchObject({
      applied: false,
      reason: "non_substantive",
    });

    // Substantive reply from verified owner resolves and promotes dependent item
    const resolved = await call("fixture-admin", "POST", `/api/monitor/tasks/${taskId}/delivery-items/reply`, {
      questionKey: "q-api-schema",
      authorRef: "owner-alice",
      resolvesQuestion: true,
      decision: "采用 v2 字段名",
      evidenceQuote: "确认用 v2",
    });
    expect(resolved.json<{ applied: boolean; promotedKeys: string[] }>()).toMatchObject({
      applied: true,
      promotedKeys: ["code-client"],
    });

    const items = await call("fixture-admin", "GET", `/api/monitor/tasks/${taskId}/delivery-items`);
    expect(items.json<{ items: Array<{ itemKey: string; status: string }> }>().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ itemKey: "q-api-schema", status: "verified" }),
        expect.objectContaining({ itemKey: "code-client", status: "ready" }),
      ]),
    );
  });

  it("creates, reads, and revokes single-item sync grants with fallback and RLS isolation", async () => {
    const admin = sessions["fixture-admin"]!;
    // Unsupported provider falls back to local_copy
    const fallback = await call("fixture-admin", "POST", "/api/monitor/item-sync/grants", {
      appSlug: "unsupported-app",
      mcpServerName: "mb_other_0123456789abcdef",
      accountRef: "acct-1",
      resourceType: "issue",
      resourceId: "ISS-1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(fallback.statusCode).toBe(200);
    expect(fallback.json<{ ok: boolean; fallback: string }>()).toMatchObject({
      ok: false,
      fallback: "local_copy",
    });

    // Supported single-item provider succeeds
    const created = await call("fixture-admin", "POST", "/api/monitor/item-sync/grants", {
      appSlug: "linear",
      mcpServerName: "mb_linear_0123456789abcdef",
      accountRef: "acct-1",
      resourceType: "issue",
      resourceId: "LIN-42",
      allowedTools: ["get_issue", "list_comments"],
      mode: "watch",
      cadenceSeconds: 300,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(created.statusCode).toBe(201);
    const grantId = created.json<{ ok: true; grant: { id: string } }>().grant.id;

    // Seed one synced record via service layer
    await db.transaction(admin.scope, async (tx) => {
      await syncSingleItemPage(tx, admin.scope, {
        grantId,
        currentAccountRef: "acct-1",
        records: [{ externalId: "c-1", versionHash: "h1", authorRef: "u1", body: "已处理" }],
      });
    });

    const records = await call("fixture-admin", "GET", `/api/monitor/item-sync/grants/${grantId}/records`);
    expect(records.statusCode).toBe(200);
    expect(records.json<{ externalStatusOnly: boolean; records: unknown[] }>()).toMatchObject({
      externalStatusOnly: true,
    });
    expect(records.json<{ records: unknown[] }>().records).toHaveLength(1);
    const {items}= (await call("fixture-admin","GET","/api/monitor/inbox"))
      .json<{items:Array<{id:string;source_kind:string;raw_excerpt:string}>}>();
    const item=items.find(i=>i.source_kind==="item_sync")!;
    expect(item.raw_excerpt).toBe("");
    const original="/api/monitor/inbox/"+item.id;
    expect((await call("fixture-admin","GET",original)).json()).toMatchObject({item:{original:"已处理"}});
    expect((await call("fixture-operator","GET",original)).statusCode).toBe(404);
    const stop=await db.transaction(admin.scope,tx=>recordConstraint(tx,admin.scope,{
      kind:"stop_check",scopeType:"topic",scopeRef:"LIN-42",subject:"LIN-42",quote:"不再查这条需求",
    }));
    expect(stop.saved).toBe(true);
    expect((await call("fixture-admin","GET",original)).statusCode).toBe(404);
    if (stop.saved) await db.transaction(admin.scope,tx=>revokeConstraint(tx,admin.scope,stop.constraint.id));
    expect((await call("fixture-admin","GET",original)).statusCode).toBe(404);
    expect((await call("fixture-admin","GET",`/api/monitor/item-sync/grants/${grantId}/records`)).json())
      .toMatchObject({records:[],grant:{revoke_reason:"owner_constraint"}});

    // Cross-member cannot read or revoke
    expect((await call("fixture-operator", "GET", `/api/monitor/item-sync/grants/${grantId}/records`)).statusCode).toBe(
      404,
    );
    expect(
      (await call("fixture-operator", "POST", `/api/monitor/item-sync/grants/${grantId}/revoke`, { reason: "steal" }))
        .statusCode,
    ).toBe(404);

    const revoked = await call("fixture-admin", "POST", `/api/monitor/item-sync/grants/${grantId}/revoke`, {
      reason: "任务已结束",
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json<{ state: { last_status: string } }>().state.last_status).toBe("stopped");
    expect((await call("fixture-admin","GET",original)).statusCode).toBe(404);
  });

  it("serves today-attention and inbox triage with reassign", async () => {
    const admin = sessions["fixture-admin"]!;
    const itemId = await db.transaction(admin.scope, async (tx) => {
      const { item } = await ingestInboxItem(tx, admin.scope, {
        sourceKind: "issue_comment",
        accountRef: "acct-1",
        externalId: "msg-" + randomUUID(),
        senderId: "peer-1",
        senderName: "同事甲",
        isOwner: false,
        rawExcerpt: "请帮忙确认接口字段",
      });
      return item.id;
    });

    const inbox = await call("fixture-admin", "GET", "/api/monitor/inbox");
    expect(inbox.statusCode).toBe(200);
    expect(inbox.json<{ items: Array<{ id: string }> }>().items.map((i) => i.id)).toContain(itemId);

    const reassigned = await call("fixture-admin", "POST", `/api/monitor/inbox/${itemId}/reassign`, {
      status: "candidate",
      reason: "转候选待本人决定",
    });
    expect(reassigned.statusCode).toBe(200);
    expect(reassigned.json<{ item: { triage_status: string; user_corrected: boolean } }>().item).toMatchObject({
      triage_status: "candidate",
      user_corrected: true,
    });

    const attention = await call("fixture-admin", "GET", "/api/monitor/today-attention");
    expect(attention.statusCode).toBe(200);
    expect(attention.json<{ candidates: Array<{ id: string }> }>().candidates.map((c) => c.id)).toContain(itemId);
  });

  it("propagates impact-links without mutating delivered originals or extrapolating prices", async () => {
    const admin = sessions["fixture-admin"]!;
    const eventKey = "event-" + randomUUID().slice(0, 8);
    await db.transaction(admin.scope, async (tx) => {
      await registerImpactLink(tx, admin.scope, {
        eventKey,
        factKey: "headcount",
        factValue: 30,
        targetKind: "maintained_copy",
        targetRef: "sheet/budget",
        writable: true,
      });
      await registerImpactLink(tx, admin.scope, {
        eventKey,
        factKey: "headcount",
        factValue: 30,
        targetKind: "quote_case",
        targetRef: "vendor/catering",
      });
      await registerImpactLink(tx, admin.scope, {
        eventKey,
        factKey: "headcount",
        factValue: 30,
        targetKind: "delivered_original",
        targetRef: "deliverable/v1.md",
      });
    });

    const listed = await call("fixture-admin", "GET", `/api/monitor/impact-links?eventKey=${eventKey}`);
    expect(listed.statusCode).toBe(200);
    expect(listed.json<{ items: unknown[] }>().items).toHaveLength(3);

    const opListed = await call("fixture-operator", "GET", `/api/monitor/impact-links?eventKey=${eventKey}`);
    expect(opListed.json<{ items: unknown[] }>().items).toEqual([]);

    const prop = await call("fixture-admin", "POST", "/api/monitor/impact-links/propagate", {
      eventKey,
      factKey: "headcount",
      newValue: 50,
      newVersion: 2,
    });
    expect(prop.statusCode).toBe(200);
    const result = prop.json<{
      updatedCopies: Array<{ targetRef: string; factValue: number }>;
      quoteDrafts: Array<{ targetRef: string; extrapolatedPrice: null }>;
      frozenOriginals: Array<{ targetRef: string; factValue: number }>;
    }>();
    expect(result.updatedCopies).toHaveLength(1);
    expect(result.updatedCopies[0]!.factValue).toBe(50);
    expect(result.quoteDrafts).toHaveLength(1);
    expect(result.quoteDrafts[0]!.extrapolatedPrice).toBeNull();
    expect(result.frozenOriginals).toHaveLength(1);
    expect(result.frozenOriginals[0]!.factValue).toBe(30);
  });

  it("lists defects, records owner response, and evaluates candidate improvements", async () => {
    const admin = sessions["fixture-admin"]!;
    const defectId = await db.transaction(admin.scope, async (tx) => {
      const d = await recordRepeatedOmission(tx, admin.scope, {
        defectKey: "check_omission:v1:csv_header",
        scopeRef: "mechanism_review",
        reproSample: { attempts: 2 },
      });
      return d.id;
    });

    const defects = await call("fixture-admin", "GET", "/api/monitor/defects?category=system_omission");
    expect(defects.statusCode).toBe(200);
    expect(defects.json<{ items: Array<{ id: string }> }>().items.map((d) => d.id)).toContain(defectId);

    const responded = await call("fixture-admin", "POST", `/api/monitor/defects/${defectId}/respond`, {
      decision: "declined",
    });
    expect(responded.statusCode).toBe(200);
    expect(responded.json<{ defect: { status: string } }>().defect.status).toBe("declined");

    const evaluated = await call("fixture-admin", "POST", "/api/monitor/improvements/evaluate", {
      candidateRef: "cand-csv-header-v1",
      modelId: "gpt-test",
      budgetCap: 1000,
      cases: [
        {
          id: "c1",
          kind: "failure",
          current: { passed: false, cost: 10 },
          simpleChecklist: { passed: false, cost: 10 },
          candidate: { passed: true, cost: 12 },
        },
        {
          id: "c2",
          kind: "previously_correct",
          current: { passed: true, cost: 10 },
          simpleChecklist: { passed: true, cost: 10 },
          candidate: { passed: true, cost: 12 },
        },
        {
          id: "c3",
          kind: "counterexample",
          current: { passed: true, cost: 10 },
          simpleChecklist: { passed: true, cost: 10 },
          candidate: { passed: true, cost: 12 },
        },
        {
          id: "c4",
          kind: "unseen",
          current: { passed: false, cost: 10 },
          simpleChecklist: { passed: false, cost: 10 },
          candidate: { passed: true, cost: 12 },
        },
      ],
    });
    expect(evaluated.statusCode).toBe(200);
    expect(evaluated.json<{ verdict: string }>().verdict).toBe("pass");
  });
});
