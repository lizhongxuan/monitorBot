import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  isSingleItemScopedTool,
  SINGLE_ITEM_TOOLS,
  type AppServer,
} from "../routes/monitor/app-connections.ts";
import { connect, directory } from "../routes/monitor/bot-hub.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import {
  createResourceSyncGrant,
  quarantineAccountRecords,
  readActiveItemRecords,
  recordSyncFailure,
  revokeSyncGrant,
  syncSingleItemPage,
  validateScopedToolCall,
} from "./item-sync.ts";

afterEach(() => vi.unstubAllGlobals());

describe("OPT-13 single-item tool isolation & direct accountRef identity", () => {
  it("allows only declared single-item tools matching exact resourceId", () => {
    expect(SINGLE_ITEM_TOOLS.linear).toEqual(["get_issue", "list_comments"]);
    expect(SINGLE_ITEM_TOOLS.atlassian).toContain("getJiraIssue");
    expect(SINGLE_ITEM_TOOLS.notion).toEqual(["notion-fetch"]);
    expect(SINGLE_ITEM_TOOLS.sentry).toEqual(["get_issue_details"]);

    expect(isSingleItemScopedTool("linear", "get_issue", { id: "LIN-123" }, "LIN-123")).toEqual({ ok: true });
    expect(isSingleItemScopedTool("linear", "list_comments", { issueId: "LIN-123" }, "LIN-123")).toEqual({
      ok: true,
    });
    expect(
      isSingleItemScopedTool(
        "linear",
        "mcp__mb_linear_0123456789abcdef__get_issue",
        { id: "LIN-123" },
        "LIN-123",
      ),
    ).toEqual({ ok: true });
    expect(
      isSingleItemScopedTool("atlassian", "getJiraIssue", { issueIdOrKey: "PROJ-42", cloudId: "c1" }, "PROJ-42"),
    ).toEqual({ ok: true });
    expect(isSingleItemScopedTool("notion", "notion-fetch", { page_id: "pg-9" }, "pg-9")).toEqual({ ok: true });
    expect(isSingleItemScopedTool("sentry", "get_issue_details", { issueId: "S-99" }, "S-99")).toEqual({ ok: true });

    // Reject broad listing/search tools
    for (const [slug, tool, input] of [
      ["linear", "list_issues", { id: "LIN-123" }],
      ["linear", "list_projects", { id: "LIN-123" }],
      ["atlassian", "searchJiraIssuesUsingJql", { issueIdOrKey: "PROJ-42" }],
      ["notion", "notion-search", { page_id: "pg-9" }],
      ["sentry", "search_issues", { issueId: "S-99" }],
    ] as const) {
      expect(isSingleItemScopedTool(slug, tool, input, Object.values(input)[0]!)).toMatchObject({
        ok: false,
        reason: "tool_not_single_item",
      });
    }

    // Reject mismatched or conflicting resourceId
    expect(isSingleItemScopedTool("linear", "get_issue", { id: "LIN-999" }, "LIN-123")).toMatchObject({
      ok: false,
      reason: "resource_id_mismatch",
    });
    expect(
      isSingleItemScopedTool("linear", "get_issue", { id: "LIN-123", issueId: "LIN-999" }, "LIN-123"),
    ).toMatchObject({
      ok: false,
      reason: "resource_id_mismatch",
    });
    expect(isSingleItemScopedTool("linear", "get_issue", {}, "LIN-123")).toMatchObject({
      ok: false,
      reason: "resource_id_mismatch",
    });
    expect(isSingleItemScopedTool("unknown_app", "get_issue", { id: "1" }, "1")).toMatchObject({
      ok: false,
      reason: "provider_unsupported",
    });
  });

  it("changes direct card accountRef when upstream account/workspace identity changes on same MCP server", async () => {
    const local = { origin: "http://127.0.0.1:9", bot: "main" };
    const server: AppServer = {
      name: "mb_linear_0123456789abcdef",
      url: "https://mcp.linear.app/mcp/readonly",
      bot: local.bot,
      type: "http",
      auth: "signed-in",
      enabled: true,
      apps: false,
      headerKeys: [],
      accountId: "acct-alpha",
    };

    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/api/connectors/catalog") return Response.json({ configured: false, cards: [] });
      if (path === "/api/mcp/servers") return Response.json({ servers: [server] });
      return Response.json({ ok: true });
    });

    const firstCard = (await directory(local)).apps.find((a) => a.slug === "linear")!;
    expect(firstCard.accountRef).toBeTruthy();
    expect(firstCard.accountRef).not.toContain("acct-alpha");

    // Re-authenticate same MCP server entry under a different external account
    server.accountId = "acct-beta";
    const secondCard = (await directory(local)).apps.find((a) => a.slug === "linear")!;
    expect(secondCard.accountRef).toBeTruthy();
    expect(secondCard.accountRef).not.toBe(firstCard.accountRef);

    // Stale accountRef from acct-alpha must be rejected by disconnect
    await expect(
      connect(local, { action: "disconnect", slug: "linear", direct: true, accountRef: firstCard.accountRef }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

const url = process.env.MONITOR_TEST_DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(url))("OPT-13 Scoped Single-Item Sync (PostgreSQL + RLS)", () => {
  const schema = "itemsync_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: url, options: "-c search_path=" + schema });
  const db = new MonitorDatabase(pool);
  const owner = {
    organizationId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000101",
    userId: "owner-sync-user",
  };
  const otherUser = {
    ...owner,
    userId: "other-sync-user",
  };
  const run = <T>(cb: (tx: StoreTransaction) => Promise<T>, scope = owner) => db.transaction(scope, cb);

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
  }, 30000);

  afterAll(async () => {
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await db.close();
  });

  it("refuses providers without single-item isolation and returns local_copy fallback", async () => {
    const res = await run((tx) =>
      createResourceSyncGrant(tx, owner, {
        appSlug: "unsupported_crm",
        mcpServerName: "mb_crm_0123456789abcdef",
        accountRef: "acct-ref-1",
        resourceType: "issue",
        resourceId: "CRM-1",
        expiresAt: new Date("2026-12-22T00:00:00Z"),
      }),
    );
    expect(res).toMatchObject({ ok: false, fallback: "local_copy" });

    const broadToolRes = await run((tx) =>
      createResourceSyncGrant(tx, owner, {
        appSlug: "linear",
        mcpServerName: "mb_linear_0123456789abcdef",
        accountRef: "acct-ref-1",
        resourceType: "issue",
        resourceId: "LIN-1",
        allowedTools: ["list_issues"],
        expiresAt: new Date("2026-12-22T00:00:00Z"),
      }),
    );
    expect(broadToolRes).toMatchObject({ ok: false, fallback: "local_copy" });
  });

  it("validates scoped tool calls against quota, expiry, revocation, accountRef, and resourceId", async () => {
    const t0 = new Date("2026-12-21T08:00:00Z");
    const expiresAt = new Date("2026-12-21T10:00:00Z");

    const created = await run((tx) =>
      createResourceSyncGrant(tx, owner, {
        appSlug: "linear",
        mcpServerName: "mb_linear_0123456789abcdef",
        accountRef: "acct-ref-A",
        resourceType: "issue",
        resourceId: "LIN-42",
        mode: "once",
        expiresAt,
        now: t0,
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const grantId = created.grant.id;

    // Rejects wrong accountRef
    const wrongAcct = await run((tx) =>
      validateScopedToolCall(tx, owner, {
        grantId,
        tool: "get_issue",
        input: { id: "LIN-42" },
        currentAccountRef: "acct-ref-B",
        now: t0,
      }),
    );
    expect(wrongAcct).toEqual({ ok: false, reason: "account_mismatch" });

    // Rejects broad tool or wrong resourceId
    const broadTool = await run((tx) =>
      validateScopedToolCall(tx, owner, {
        grantId,
        tool: "list_issues",
        input: { id: "LIN-42" },
        currentAccountRef: "acct-ref-A",
        now: t0,
      }),
    );
    expect(broadTool).toEqual({ ok: false, reason: "tool_not_single_item" });

    const wrongId = await run((tx) =>
      validateScopedToolCall(tx, owner, {
        grantId,
        tool: "get_issue",
        input: { id: "LIN-99" },
        currentAccountRef: "acct-ref-A",
        now: t0,
      }),
    );
    expect(wrongId).toEqual({ ok: false, reason: "resource_id_mismatch" });

    // Rejects expired grant
    const expired = await run((tx) =>
      validateScopedToolCall(tx, owner, {
        grantId,
        tool: "get_issue",
        input: { id: "LIN-42" },
        currentAccountRef: "acct-ref-A",
        now: new Date("2026-12-21T10:00:00Z"),
      }),
    );
    expect(expired).toEqual({ ok: false, reason: "grant_expired" });

    // Allows first read for mode=once and increments used_reads
    const allowed = await run((tx) =>
      validateScopedToolCall(tx, owner, {
        grantId,
        tool: "get_issue",
        input: { id: "LIN-42" },
        currentAccountRef: "acct-ref-A",
        now: t0,
      }),
    );
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.grant.used_reads).toBe(1);

    // Second read rejected because mode=once allows max 1 read
    const overLimit = await run((tx) =>
      validateScopedToolCall(tx, owner, {
        grantId,
        tool: "get_issue",
        input: { id: "LIN-42" },
        currentAccountRef: "acct-ref-A",
        now: t0,
      }),
    );
    expect(overLimit).toEqual({ ok: false, reason: "read_limit_reached" });
  });

  it("syncs pages atomically with dedup, status classification, failure without cursor advance, quarantine, and RLS", async () => {
    const t0 = new Date("2026-12-21T08:00:00Z");
    const expiresAt = new Date("2026-12-22T08:00:00Z");

    const created = await run((tx) =>
      createResourceSyncGrant(tx, owner, {
        appSlug: "linear",
        mcpServerName: "mb_linear_0123456789abcdef",
        accountRef: "acct-watch-1",
        resourceType: "issue",
        resourceId: "LIN-77",
        mode: "watch",
        cadenceSeconds: 300,
        maxReads: 10,
        expiresAt,
        now: t0,
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const grantId = created.grant.id;

    // 1. Partial page (hasMore: true)
    const page1 = await run((tx) =>
      syncSingleItemPage(tx, owner, {
        grantId,
        currentAccountRef: "acct-watch-1",
        records: [
          {
            threadId: "t1",
            externalId: "c-1",
            versionHash: "v1",
            authorRef: "u1",
            authorName: "Alice",
            body: "First comment",
            sourceAt: new Date("2026-12-21T08:01:00Z"),
          },
        ],
        nextCursor: "cursor-1",
        hasMore: true,
        baselineAt: t0,
        now: new Date("2026-12-21T08:02:00Z"),
      }),
    );
    expect(page1).toMatchObject({ ok: true, status: "partial_page", insertedCount: 1 });
    if (page1.ok) expect(page1.state.cursor).toBe("cursor-1");

    // 2. Final page with 1 duplicate + 1 new -> ok_updated
    const page2 = await run((tx) =>
      syncSingleItemPage(tx, owner, {
        grantId,
        currentAccountRef: "acct-watch-1",
        records: [
          {
            threadId: "t1",
            externalId: "c-1",
            versionHash: "v1",
            body: "First comment",
          },
          {
            threadId: "t1",
            externalId: "c-2",
            versionHash: "v1",
            body: "Issue closed externally",
            sourceAt: new Date("2026-12-21T08:03:00Z"),
          },
        ],
        nextCursor: "cursor-2",
        hasMore: false,
        now: new Date("2026-12-21T08:04:00Z"),
      }),
    );
    expect(page2).toMatchObject({ ok: true, status: "ok_updated", insertedCount: 1 });
    if (page2.ok) expect(page2.state.cursor).toBe("cursor-2");

    // 3. Re-sync with no new records -> ok_no_new
    const page3 = await run((tx) =>
      syncSingleItemPage(tx, owner, {
        grantId,
        currentAccountRef: "acct-watch-1",
        records: [
          {
            threadId: "t1",
            externalId: "c-2",
            versionHash: "v1",
            body: "Issue closed externally",
          },
        ],
        nextCursor: "cursor-2",
        hasMore: false,
        now: new Date("2026-12-21T08:05:00Z"),
      }),
    );
    expect(page3).toMatchObject({ ok: true, status: "ok_no_new", insertedCount: 0 });

    // Read active records -> externalStatusOnly: true
    const active = await run((tx) => readActiveItemRecords(tx, owner, grantId, new Date("2026-12-21T08:07:00Z")));
    expect(active.externalStatusOnly).toBe(true);
    expect(active.records.map((r) => r.external_id)).toEqual(["c-1", "c-2"]);

    // 4. Record failure -> keeps cursor intact
    const failed = await run((tx) =>
      recordSyncFailure(tx, owner, grantId, "disconnected", "upstream timeout", new Date("2026-12-21T08:06:00Z")),
    );
    expect(failed?.last_status).toBe("disconnected");
    expect(failed?.cursor).toBe("cursor-2");
    expect(failed?.last_error).toBe("upstream timeout");

    const offline=await run(tx=>readActiveItemRecords(tx,owner,grantId,new Date("2026-12-21T08:07:00Z")));
    expect(offline.records).toEqual([]);

    // 6. Member-level RLS isolation: otherUser cannot read owner's grant/records
    const otherRead = await run((tx) => readActiveItemRecords(tx, otherUser, grantId), otherUser);
    expect(otherRead.grant).toBeNull();
    expect(otherRead.records).toEqual([]);

    // 7. Quarantine on account switch -> revokes grant and hides all prior records
    const quarantined = await run((tx) =>
      quarantineAccountRecords(tx, owner, "acct-watch-1", "account_switched", new Date("2026-12-21T08:10:00Z")),
    );
    expect(quarantined).toEqual({ quarantinedCount: 2, revokedGrantCount: 1 });

    const afterQuarantine = await run((tx) => readActiveItemRecords(tx, owner, grantId, new Date("2026-12-21T08:07:00Z")));
    expect(afterQuarantine.records).toEqual([]);
    expect(afterQuarantine.externalStatusOnly).toBe(true);

    // Revoked grant rejects subsequent tool calls and page syncs
    const afterRevokeCall = await run((tx) =>
      validateScopedToolCall(tx, owner, {
        grantId,
        tool: "get_issue",
        input: { id: "LIN-77" },
        currentAccountRef: "acct-watch-1",
        now: new Date("2026-12-21T08:11:00Z"),
      }),
    );
    expect(afterRevokeCall).toEqual({ ok: false, reason: "grant_revoked" });

    // Explicit revokeSyncGrant on a new grant sets last_status = 'stopped'
    const secondGrant = await run((tx) =>
      createResourceSyncGrant(tx, owner, {
        appSlug: "notion",
        mcpServerName: "mb_notion_0123456789abcdef",
        accountRef: "acct-watch-2",
        resourceType: "page",
        resourceId: "pg-55",
        expiresAt,
        now: t0,
      }),
    );
    expect(secondGrant.ok).toBe(true);
    if (!secondGrant.ok) return;
    const revoked = await run((tx) =>
      revokeSyncGrant(tx, owner, secondGrant.grant.id, "owner_stopped", new Date("2026-12-21T08:12:00Z")),
    );
    expect(revoked.grant?.revoked_at).not.toBeNull();
    expect(revoked.grant?.revoke_reason).toBe("owner_stopped");
    expect(revoked.state?.last_status).toBe("stopped");
  });
});
