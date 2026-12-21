#!/usr/bin/env node
/**
 * OPT-15: Isolated Linear Readonly Single-Item Verification Harness.
 *
 * Modes:
 *   --mock-linear (default when no --linear-token is provided):
 *     Spins up a local HTTP mock Linear readonly MCP server on 127.0.0.1:0 and verifies
 *     all 7 OPT-15 lifecycle & isolation invariants against real PostgreSQL + item-sync.ts
 *     + app-connections.ts.
 *
 *   --linear-token <token> --issue-id <id>:
 *     Runs single-item readonly verification against Linear's real GraphQL API for the
 *     owner-authorized issue ID (still denying broad tools & sibling IDs locally before
 *     any network call, and cleaning up all isolated PostgreSQL rows on exit).
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import pg from "pg";
import { isDisposableTestDatabaseUrl } from "../server/monitor/test-database.ts";
import { ensureMainSession, createGoal, acceptTask, cancelTask } from "../server/monitor/tasks.ts";
import {
  isSingleItemScopedTool,
  SINGLE_ITEM_TOOLS,
} from "../server/routes/monitor/app-connections.ts";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { applyMigrations } from "../server/monitor/store/migrations.ts";
import {
  createResourceSyncGrant,
  quarantineAccountRecords,
  readActiveItemRecords,
  recordSyncFailure,
  revokeSyncGrant,
  syncSingleItemPage,
  validateScopedToolCall,
} from "../server/monitor/item-sync.ts";

function parseArgs(argv) {
  const opts = { mockLinear: false, linearToken: null, issueId: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mock-linear") opts.mockLinear = true;
    else if (arg === "--linear-token") opts.linearToken = argv[++i] ?? null;
    else if (arg === "--issue-id") opts.issueId = argv[++i] ?? null;
  }
  if (!opts.linearToken) opts.mockLinear = true;
  return opts;
}

function sha256(text) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

/**
 * Local HTTP mock Linear readonly MCP server (127.0.0.1:0).
 * Tracks every request that actually reaches the server so we can prove denied calls
 * produce zero network traffic.
 */
async function startMockLinearMcpServer() {
  const calls = [];
  const state = {
    failNextCallWith: null,
    issues: {
      "LIN-101": {
        id: "LIN-101",
        title: "Verify single-item once grant",
        state: { name: "In Progress", type: "started" },
        updatedAt: "2026-12-21T08:00:00Z",
      },
      "LIN-202": {
        id: "LIN-202",
        title: "Verify continuous watch cursor",
        state: { name: "In Progress", type: "started" },
        updatedAt: "2026-12-21T08:00:00Z",
      },
      "LIN-303": {
        id: "LIN-303",
        title: "Verify partial-page failure and resume",
        state: { name: "In Progress", type: "started" },
        updatedAt: "2026-12-21T08:00:00Z",
      },
      "LIN-404": {
        id: "LIN-404",
        title: "Verify account switch quarantine",
        state: { name: "In Progress", type: "started" },
        updatedAt: "2026-12-21T08:00:00Z",
      },
      "LIN-505": {
        id: "LIN-505",
        title: "Verify disconnect stops reads",
        state: { name: "In Progress", type: "started" },
        updatedAt: "2026-12-21T08:00:00Z",
      },
      "LIN-606": {
        id: "LIN-606",
        title: "Verify revoke stops reads",
        state: { name: "In Progress", type: "started" },
        updatedAt: "2026-12-21T08:00:00Z",
      },
      "LIN-707": {
        id: "LIN-707",
        title: "Verify late comment after deadline and externalStatusOnly",
        state: { name: "Done", type: "completed" },
        updatedAt: "2026-12-21T08:10:00Z",
      },
      "LIN-999": {
        id: "LIN-999",
        title: "Sibling secret issue (must never be read)",
        state: { name: "In Progress", type: "started" },
        updatedAt: "2026-12-21T08:00:00Z",
      },
    },
    commentPages: {
      "LIN-202": {
        "": {
          comments: [
            {
              id: "c-202-1",
              body: "Baseline comment 1",
              authorRef: "u-alice",
              authorName: "Alice",
              createdAt: "2026-12-21T08:01:00Z",
            },
          ],
          nextCursor: "cur-202-1",
          hasMore: true,
        },
        "cur-202-1": {
          comments: [
            {
              id: "c-202-2",
              body: "Follow-up comment 2",
              authorRef: "u-bob",
              authorName: "Bob",
              createdAt: "2026-12-21T08:02:00Z",
            },
          ],
          nextCursor: "cur-202-2",
          hasMore: false,
        },
        "cur-202-2": {
          comments: [],
          nextCursor: "cur-202-2",
          hasMore: false,
        },
      },
      "LIN-303": {
        "": {
          comments: [
            {
              id: "c-303-1",
              body: "Page 1 comment",
              authorRef: "u-alice",
              authorName: "Alice",
              createdAt: "2026-12-21T08:01:00Z",
            },
          ],
          nextCursor: "cur-303-p1",
          hasMore: true,
        },
        "cur-303-p1": {
          comments: [
            {
              id: "c-303-1",
              body: "Page 1 comment",
              authorRef: "u-alice",
              authorName: "Alice",
              createdAt: "2026-12-21T08:01:00Z",
            },
            {
              id: "c-303-2",
              body: "Page 2 recovered comment",
              authorRef: "u-carol",
              authorName: "Carol",
              createdAt: "2026-12-21T08:04:00Z",
            },
          ],
          nextCursor: "cur-303-p2",
          hasMore: false,
        },
      },
      "LIN-404": {
        "": {
          comments: [
            {
              id: "c-404-1",
              body: "Account A private comment 1",
              authorRef: "u-acct-a",
              authorName: "AcctA",
              createdAt: "2026-12-21T08:01:00Z",
            },
            {
              id: "c-404-2",
              body: "Account A private comment 2",
              authorRef: "u-acct-a",
              authorName: "AcctA",
              createdAt: "2026-12-21T08:02:00Z",
            },
          ],
          nextCursor: "cur-404-1",
          hasMore: false,
        },
      },
      "LIN-505": {
        "": {
          comments: [
            {
              id: "c-505-1",
              body: "Before disconnect",
              authorRef: "u-acct-b",
              authorName: "AcctB",
              createdAt: "2026-12-21T08:01:00Z",
            },
          ],
          nextCursor: "cur-505-1",
          hasMore: false,
        },
      },
      "LIN-606": {
        "": {
          comments: [
            {
              id: "c-606-1",
              body: "Before revoke",
              authorRef: "u-acct-b",
              authorName: "AcctB",
              createdAt: "2026-12-21T08:01:00Z",
            },
          ],
          nextCursor: "cur-606-1",
          hasMore: false,
        },
      },
      "LIN-707": {
        "": {
          comments: [
            {
              id: "c-707-1",
              body: "External status marked closed in Linear",
              authorRef: "u-ext",
              authorName: "ExternalBot",
              createdAt: "2026-12-21T08:10:00Z",
            },
          ],
          nextCursor: "cur-707-1",
          hasMore: false,
        },
        "cur-707-1": {
          comments: [
            {
              id: "c-707-late",
              body: "Late comment after deadline",
              authorRef: "u-ext",
              authorName: "ExternalBot",
              createdAt: "2026-12-21T10:30:00Z",
            },
          ],
          nextCursor: "cur-707-2",
          hasMore: false,
        },
      },
    },
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const payload = bodyText ? JSON.parse(bodyText) : {};
    const tool = payload?.params?.name ?? "unknown";
    const input = payload?.params?.arguments ?? {};
    calls.push({ tool, input, at: new Date().toISOString() });

    if (state.failNextCallWith) {
      const { statusCode, message } = state.failNextCallWith;
      state.failNextCallWith = null;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id ?? 1, error: { code: -32000, message } }));
      return;
    }

    if (tool === "get_issue") {
      const issue = state.issues[input.id];
      if (!issue) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id ?? 1, error: { code: -32004, message: "not_found" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id ?? 1, result: { issue } }));
      return;
    }

    if (tool === "list_comments") {
      const pages = state.commentPages[input.issueId] ?? {};
      const page = pages[input.cursor ?? ""] ?? { comments: [], nextCursor: input.cursor ?? null, hasMore: false };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id ?? 1, result: page }));
      return;
    }

    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: payload.id ?? 1,
        error: { code: -32601, message: `broad_tool_forbidden:${tool}` },
      }),
    );
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/mcp/readonly`;

  return {
    url,
    calls,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Guarded single-item tool executor:
 * Enforces sync-state connection check + PostgreSQL validateScopedToolCall BEFORE
 * issuing any HTTP call to the upstream MCP server.
 */
async function callScopedMockTool(db, scope, { serverUrl, grantId, tool, input, currentAccountRef, now }) {
  const precheck = await db.transaction(scope, async (tx) => {
    const syncStateRes = await tx.query(
      `SELECT last_status FROM monitor_item_sync_state
        WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND grant_id = $4`,
      [scope.organizationId, scope.projectId, scope.userId, grantId],
    );
    if (syncStateRes.rows[0]?.last_status === "disconnected") {
      return { ok: false, reason: "connection_disconnected" };
    }
    return validateScopedToolCall(tx, scope, {
      grantId,
      tool,
      input,
      currentAccountRef,
      now,
    });
  });

  if (!precheck.ok) {
    return { allowed: false, reason: precheck.reason, httpCalled: false };
  }

  const res = await fetch(serverUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "tools/call",
      params: { name: tool, arguments: input },
    }),
  });
  const body = await res.json();
  if (!res.ok || body.error) {
    return {
      allowed: true,
      httpCalled: true,
      httpOk: false,
      httpStatus: res.status,
      error: body.error?.message ?? `HTTP ${res.status}`,
      grant: precheck.grant,
    };
  }
  return {
    allowed: true,
    httpCalled: true,
    httpOk: true,
    result: body.result,
    grant: precheck.grant,
  };
}

function mapCommentsToRecords(comments) {
  return comments.map((c) => ({
    threadId: "comments",
    externalId: c.id,
    versionHash: sha256(`${c.id}:${c.body}:${c.createdAt ?? ""}`),
    authorRef: c.authorRef ?? null,
    authorName: c.authorName ?? null,
    body: c.body ?? "",
    sourceAt: c.createdAt ?? null,
  }));
}

async function runMockVerification(db, scope) {
  const mock = await startMockLinearMcpServer();
  const mcpServerName = "mb_linear_0123456789abcdef";
  const t0 = new Date("2026-12-21T08:00:00Z");
  const expiresAt = new Date("2026-12-21T09:00:00Z");
  const cases = {};

  try {
    // -------------------------------------------------------------------------
    // Case 1: Single read (mode: 'once') + strict tool/resource isolation
    // -------------------------------------------------------------------------
    {
      const callsBefore = mock.calls.length;
      assert.deepEqual(SINGLE_ITEM_TOOLS.linear, ["get_issue", "list_comments"]);
      assert.equal(isSingleItemScopedTool("linear", "list_issues", { id: "LIN-101" }, "LIN-101").ok, false);

      const created = await db.transaction(scope, (tx) =>
        createResourceSyncGrant(tx, scope, {
          appSlug: "linear",
          mcpServerName,
          accountRef: "acct-A",
          resourceType: "issue",
          resourceId: "LIN-101",
          mode: "once",
          expiresAt,
          now: t0,
        }),
      );
      assert.equal(created.ok, true);
      const grantId = created.grant.id;

      const broadIssues = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_issues",
        input: { id: "LIN-101" },
        currentAccountRef: "acct-A",
        now: t0,
      });
      const broadProjects = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_projects",
        input: { id: "LIN-101" },
        currentAccountRef: "acct-A",
        now: t0,
      });
      const siblingIssue = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "get_issue",
        input: { id: "LIN-999" },
        currentAccountRef: "acct-A",
        now: t0,
      });
      assert.equal(broadIssues.allowed, false);
      assert.equal(broadIssues.reason, "tool_not_single_item");
      assert.equal(broadProjects.allowed, false);
      assert.equal(broadProjects.reason, "tool_not_single_item");
      assert.equal(siblingIssue.allowed, false);
      assert.equal(siblingIssue.reason, "resource_id_mismatch");
      assert.equal(mock.calls.length - callsBefore, 0, "denied calls must never reach mock server");

      const firstRead = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "get_issue",
        input: { id: "LIN-101" },
        currentAccountRef: "acct-A",
        now: t0,
      });
      assert.equal(firstRead.allowed, true);
      assert.equal(firstRead.httpOk, true);
      assert.equal(firstRead.grant.used_reads, 1);
      assert.equal(firstRead.result.issue.id, "LIN-101");

      const secondRead = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "get_issue",
        input: { id: "LIN-101" },
        currentAccountRef: "acct-A",
        now: t0,
      });
      assert.equal(secondRead.allowed, false);
      assert.equal(secondRead.reason, "read_limit_reached");
      assert.equal(mock.calls.length - callsBefore, 1, "only the 1st allowed read should reach mock server");

      cases.case1_single_read_once = {
        pass: true,
        serverCallsObserved: mock.calls.length - callsBefore,
        deniedReasons: {
          list_issues: broadIssues.reason,
          list_projects: broadProjects.reason,
          sibling_issue: siblingIssue.reason,
          second_read: secondRead.reason,
        },
      };
    }

    // -------------------------------------------------------------------------
    // Case 2: Continuous watch (mode: 'watch') -> baseline + cursor advancement
    // -------------------------------------------------------------------------
    {
      const created = await db.transaction(scope, (tx) =>
        createResourceSyncGrant(tx, scope, {
          appSlug: "linear",
          mcpServerName,
          accountRef: "acct-A",
          resourceType: "issue",
          resourceId: "LIN-202",
          mode: "watch",
          cadenceSeconds: 300,
          maxReads: 10,
          expiresAt,
          now: t0,
        }),
      );
      assert.equal(created.ok, true);
      const grantId = created.grant.id;

      // Baseline page 1
      const p1Call = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-202", cursor: "" },
        currentAccountRef: "acct-A",
        now: new Date("2026-12-21T08:01:30Z"),
      });
      assert.equal(p1Call.httpOk, true);
      const p1Sync = await db.transaction(scope, (tx) =>
        syncSingleItemPage(tx, scope, {
          grantId,
          currentAccountRef: "acct-A",
          records: mapCommentsToRecords(p1Call.result.comments),
          nextCursor: p1Call.result.nextCursor,
          hasMore: p1Call.result.hasMore,
          baselineAt: t0,
          now: new Date("2026-12-21T08:01:30Z"),
        }),
      );
      assert.equal(p1Sync.ok, true);
      assert.equal(p1Sync.status, "partial_page");
      assert.equal(p1Sync.state.cursor, "cur-202-1");

      // Page 2
      const p2Call = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-202", cursor: p1Sync.state.cursor },
        currentAccountRef: "acct-A",
        now: new Date("2026-12-21T08:02:30Z"),
      });
      assert.equal(p2Call.httpOk, true);
      const p2Sync = await db.transaction(scope, (tx) =>
        syncSingleItemPage(tx, scope, {
          grantId,
          currentAccountRef: "acct-A",
          records: mapCommentsToRecords(p2Call.result.comments),
          nextCursor: p2Call.result.nextCursor,
          hasMore: p2Call.result.hasMore,
          now: new Date("2026-12-21T08:02:30Z"),
        }),
      );
      assert.equal(p2Sync.ok, true);
      assert.equal(p2Sync.status, "ok_updated");
      assert.equal(p2Sync.state.cursor, "cur-202-2");

      // Poll with no new comments
      const p3Call = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-202", cursor: p2Sync.state.cursor },
        currentAccountRef: "acct-A",
        now: new Date("2026-12-21T08:07:30Z"),
      });
      assert.equal(p3Call.httpOk, true);
      const p3Sync = await db.transaction(scope, (tx) =>
        syncSingleItemPage(tx, scope, {
          grantId,
          currentAccountRef: "acct-A",
          records: mapCommentsToRecords(p3Call.result.comments),
          nextCursor: p3Call.result.nextCursor,
          hasMore: p3Call.result.hasMore,
          now: new Date("2026-12-21T08:07:30Z"),
        }),
      );
      assert.equal(p3Sync.ok, true);
      assert.equal(p3Sync.status, "ok_no_new");
      assert.equal(p3Sync.state.cursor, "cur-202-2");

      const active = await db.transaction(scope, (tx) => readActiveItemRecords(tx, scope, grantId, new Date("2026-12-21T08:30:00Z")));
      assert.deepEqual(
        active.records.map((r) => r.external_id),
        ["c-202-1", "c-202-2"],
      );
      assert.equal(active.externalStatusOnly, true);

      cases.case2_continuous_watch = {
        pass: true,
        cursors: [p1Sync.state.cursor, p2Sync.state.cursor, p3Sync.state.cursor],
        statuses: [p1Sync.status, p2Sync.status, p3Sync.status],
        recordCount: active.records.length,
      };
    }

    // -------------------------------------------------------------------------
    // Case 3: Partial-page failure & resume with deduplication
    // -------------------------------------------------------------------------
    {
      const created = await db.transaction(scope, (tx) =>
        createResourceSyncGrant(tx, scope, {
          appSlug: "linear",
          mcpServerName,
          accountRef: "acct-A",
          resourceType: "issue",
          resourceId: "LIN-303",
          mode: "watch",
          cadenceSeconds: 300,
          maxReads: 10,
          expiresAt,
          now: t0,
        }),
      );
      assert.equal(created.ok, true);
      const grantId = created.grant.id;

      // Page 1 succeeds
      const p1Call = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-303", cursor: "" },
        currentAccountRef: "acct-A",
        now: new Date("2026-12-21T08:01:30Z"),
      });
      const p1Sync = await db.transaction(scope, (tx) =>
        syncSingleItemPage(tx, scope, {
          grantId,
          currentAccountRef: "acct-A",
          records: mapCommentsToRecords(p1Call.result.comments),
          nextCursor: p1Call.result.nextCursor,
          hasMore: p1Call.result.hasMore,
          baselineAt: t0,
          now: new Date("2026-12-21T08:01:30Z"),
        }),
      );
      assert.equal(p1Sync.status, "partial_page");
      assert.equal(p1Sync.state.cursor, "cur-303-p1");

      // Inject failure on page 2
      mock.state.failNextCallWith = { statusCode: 503, message: "upstream_503_partial_failure" };
      const failedCall = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-303", cursor: p1Sync.state.cursor },
        currentAccountRef: "acct-A",
        now: new Date("2026-12-21T08:02:30Z"),
      });
      assert.equal(failedCall.httpOk, false);
      const failedState = await db.transaction(scope, (tx) =>
        recordSyncFailure(tx, scope, grantId, "partial_page", failedCall.error, new Date("2026-12-21T08:02:30Z")),
      );
      assert.equal(failedState.last_status, "partial_page");
      assert.equal(failedState.cursor, "cur-303-p1", "cursor must NOT advance on partial-page failure");

      // Resume from cur-303-p1 (returns overlapping c-303-1 + new c-303-2)
      const resumeCall = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-303", cursor: failedState.cursor },
        currentAccountRef: "acct-A",
        now: new Date("2026-12-21T08:04:30Z"),
      });
      assert.equal(resumeCall.httpOk, true);
      const resumeSync = await db.transaction(scope, (tx) =>
        syncSingleItemPage(tx, scope, {
          grantId,
          currentAccountRef: "acct-A",
          records: mapCommentsToRecords(resumeCall.result.comments),
          nextCursor: resumeCall.result.nextCursor,
          hasMore: resumeCall.result.hasMore,
          now: new Date("2026-12-21T08:04:30Z"),
        }),
      );
      assert.equal(resumeSync.ok, true);
      assert.equal(resumeSync.totalReceived, 2);
      assert.equal(resumeSync.insertedCount, 1, "overlapping c-303-1 must be deduplicated");
      assert.equal(resumeSync.status, "ok_updated");
      assert.equal(resumeSync.state.cursor, "cur-303-p2");

      const active = await db.transaction(scope, (tx) => readActiveItemRecords(tx, scope, grantId, new Date("2026-12-21T08:30:00Z")));
      assert.deepEqual(
        active.records.map((r) => r.external_id),
        ["c-303-1", "c-303-2"],
      );

      cases.case3_partial_page_failure_and_resume = {
        pass: true,
        cursorAfterFailure: failedState.cursor,
        cursorAfterResume: resumeSync.state.cursor,
        deduplicatedReceived: resumeSync.totalReceived,
        insertedOnResume: resumeSync.insertedCount,
        finalRecordIds: active.records.map((r) => r.external_id),
      };
    }

    // -------------------------------------------------------------------------
    // Case 4: Account switch (acct-A -> acct-B) -> deny + quarantine records
    // -------------------------------------------------------------------------
    {
      const created = await db.transaction(scope, (tx) =>
        createResourceSyncGrant(tx, scope, {
          appSlug: "linear",
          mcpServerName,
          accountRef: "acct-A",
          resourceType: "issue",
          resourceId: "LIN-404",
          mode: "watch",
          cadenceSeconds: 300,
          maxReads: 10,
          expiresAt,
          now: t0,
        }),
      );
      assert.equal(created.ok, true);
      const grantId = created.grant.id;

      const fetchCall = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-404", cursor: "" },
        currentAccountRef: "acct-A",
        now: new Date("2026-12-21T08:02:00Z"),
      });
      assert.equal(fetchCall.httpOk, true);
      await db.transaction(scope, (tx) =>
        syncSingleItemPage(tx, scope, {
          grantId,
          currentAccountRef: "acct-A",
          records: mapCommentsToRecords(fetchCall.result.comments),
          nextCursor: fetchCall.result.nextCursor,
          hasMore: false,
          baselineAt: t0,
          now: new Date("2026-12-21T08:02:00Z"),
        }),
      );

      const beforeSwitch = await db.transaction(scope, (tx) => readActiveItemRecords(tx, scope, grantId, new Date("2026-12-21T08:30:00Z")));
      assert.equal(beforeSwitch.records.length, 2);

      // Account switched to acct-B: acct-A grant must be denied with zero server calls
      const callsBeforeSwitchAttempt = mock.calls.length;
      const mismatchedCall = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-404", cursor: "cur-404-1" },
        currentAccountRef: "acct-B",
        now: new Date("2026-12-21T08:05:00Z"),
      });
      assert.equal(mismatchedCall.allowed, false);
      assert.equal(mismatchedCall.reason, "account_mismatch");
      assert.equal(mock.calls.length - callsBeforeSwitchAttempt, 0);

      // Quarantine all acct-A records and revoke acct-A grants
      const quarantine = await db.transaction(scope, (tx) =>
        quarantineAccountRecords(tx, scope, "acct-A", "account_switched", new Date("2026-12-21T08:05:00Z")),
      );
      assert.equal(quarantine.quarantinedCount >= 2, true);
      assert.equal(quarantine.revokedGrantCount >= 1, true);

      const afterQuarantine = await db.transaction(scope, (tx) => readActiveItemRecords(tx, scope, grantId, new Date("2026-12-21T08:30:00Z")));
      assert.equal(afterQuarantine.records.length, 0, "quarantined acct-A records must never be returned");
      assert.equal(afterQuarantine.externalStatusOnly, true);

      cases.case4_account_switch_quarantine = {
        pass: true,
        deniedReason: mismatchedCall.reason,
        quarantinedCount: quarantine.quarantinedCount,
        revokedGrantCount: quarantine.revokedGrantCount,
        activeRecordsAfterQuarantine: afterQuarantine.records.length,
      };
    }

    // -------------------------------------------------------------------------
    // Case 5: Disconnect (disconnected status) -> zero subsequent reads
    // -------------------------------------------------------------------------
    {
      const created = await db.transaction(scope, (tx) =>
        createResourceSyncGrant(tx, scope, {
          appSlug: "linear",
          mcpServerName,
          accountRef: "acct-B",
          resourceType: "issue",
          resourceId: "LIN-505",
          mode: "watch",
          cadenceSeconds: 300,
          maxReads: 10,
          expiresAt,
          now: t0,
        }),
      );
      assert.equal(created.ok, true);
      const grantId = created.grant.id;

      const initialRead = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-505", cursor: "" },
        currentAccountRef: "acct-B",
        now: new Date("2026-12-21T08:01:00Z"),
      });
      assert.equal(initialRead.httpOk, true);

      const disconnectedState = await db.transaction(scope, (tx) =>
        recordSyncFailure(tx, scope, grantId, "disconnected", "owner_disconnected", new Date("2026-12-21T08:05:00Z")),
      );
      assert.equal(disconnectedState.last_status, "disconnected");

      const callsBefore = mock.calls.length;
      const afterDisconnect = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-505", cursor: "cur-505-1" },
        currentAccountRef: "acct-B",
        now: new Date("2026-12-21T08:06:00Z"),
      });
      assert.equal(afterDisconnect.allowed, false);
      assert.equal(afterDisconnect.reason, "connection_disconnected");
      assert.equal(mock.calls.length - callsBefore, 0, "zero reads may reach server after disconnect");

      cases.case5_disconnect_stops_reads = {
        pass: true,
        stateStatus: disconnectedState.last_status,
        subsequentServerCalls: mock.calls.length - callsBefore,
      };
    }

    // -------------------------------------------------------------------------
    // Case 6: Revoke (revokeSyncGrant) -> zero subsequent reads
    // -------------------------------------------------------------------------
    {
      const created = await db.transaction(scope, (tx) =>
        createResourceSyncGrant(tx, scope, {
          appSlug: "linear",
          mcpServerName,
          accountRef: "acct-B",
          resourceType: "issue",
          resourceId: "LIN-606",
          mode: "watch",
          cadenceSeconds: 300,
          maxReads: 10,
          expiresAt,
          now: t0,
        }),
      );
      assert.equal(created.ok, true);
      const grantId = created.grant.id;

      const initialRead = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-606", cursor: "" },
        currentAccountRef: "acct-B",
        now: new Date("2026-12-21T08:01:00Z"),
      });
      assert.equal(initialRead.httpOk, true);

      const revoked = await db.transaction(scope, (tx) =>
        revokeSyncGrant(tx, scope, grantId, "owner_stopped_watch", new Date("2026-12-21T08:05:00Z")),
      );
      assert.ok(revoked.grant.revoked_at);
      assert.equal(revoked.state.last_status, "stopped");

      const callsBefore = mock.calls.length;
      const afterRevoke = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-606", cursor: "cur-606-1" },
        currentAccountRef: "acct-B",
        now: new Date("2026-12-21T08:06:00Z"),
      });
      assert.equal(afterRevoke.allowed, false);
      assert.equal(afterRevoke.reason, "grant_revoked");
      assert.equal(mock.calls.length - callsBefore, 0, "zero reads may reach server after revoke");

      cases.case6_revoke_stops_reads = {
        pass: true,
        revokeReason: revoked.grant.revoke_reason,
        stateStatus: revoked.state.last_status,
        subsequentServerCalls: mock.calls.length - callsBefore,
      };
    }

    // -------------------------------------------------------------------------
    // Case 7: Late comment after deadline + externalStatusOnly
    // -------------------------------------------------------------------------
    {
      const localTaskId = await db.transaction(scope,async tx => {
        const chatId = await ensureMainSession(tx);
        const goal = await createGoal(tx,{chatId,requestId:randomUUID(),title:"隔离验证单条需求"});
        return (await acceptTask(tx,{requestId:randomUUID(),sessionId:chatId,title:"核对导出",message:"核对指定需求"},null,goal)).task.id;
      });
      const taskState = () => db.transaction(scope,async tx => (await tx.query(
        "SELECT status,acceptance FROM monitor_tasks WHERE id=$1",[localTaskId])).rows[0]);
      const created = await db.transaction(scope, (tx) =>
        createResourceSyncGrant(tx, scope, {
          appSlug: "linear",
          mcpServerName,
          accountRef: "acct-B",
          resourceType: "issue",
          resourceId: "LIN-707",
          mode: "watch",
          cadenceSeconds: 300,
          maxReads: 10,
          taskId: localTaskId,
          expiresAt,
          now: t0,
        }),
      );
      assert.equal(created.ok, true);
      const grantId = created.grant.id;

      // Before deadline: read external issue showing state = Done/completed
      const issueCall = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "get_issue",
        input: { id: "LIN-707" },
        currentAccountRef: "acct-B",
        now: new Date("2026-12-21T08:10:00Z"),
      });
      assert.equal(issueCall.httpOk, true);
      assert.equal(issueCall.result.issue.state.type, "completed");

      const commentsCall = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-707", cursor: "" },
        currentAccountRef: "acct-B",
        now: new Date("2026-12-21T08:15:00Z"),
      });
      assert.equal(commentsCall.httpOk, true);
      await db.transaction(scope, (tx) =>
        syncSingleItemPage(tx, scope, {
          grantId,
          currentAccountRef: "acct-B",
          records: mapCommentsToRecords(commentsCall.result.comments),
          nextCursor: commentsCall.result.nextCursor,
          hasMore: false,
          baselineAt: t0,
          now: new Date("2026-12-21T08:15:00Z"),
        }),
      );

      // Verify externalStatusOnly: true — external closed status never marks local acceptance passed
      const activeBeforeDeadline = await db.transaction(scope, (tx) => readActiveItemRecords(tx, scope, grantId, new Date("2026-12-21T08:30:00Z")));
      assert.equal(activeBeforeDeadline.externalStatusOnly, true);
      const before = await taskState();
      assert.equal(before.status,"QUEUED");
      assert.equal(before.acceptance,"NONE");
      await db.transaction(scope,tx=>cancelTask(tx,localTaskId,{requestId:randomUUID(),reason:"隔离验证结束",learning:false}));
      const closed = await taskState();
      assert.equal(closed.status,"CANCELLED");

      // After deadline (expires_at = 09:00:00Z, now = 10:30:00Z): late comment must be denied & never reopen task
      const afterDeadline = new Date("2026-12-21T10:30:00Z");
      const callsBeforeLate = mock.calls.length;
      const lateCall = await callScopedMockTool(db, scope, {
        serverUrl: mock.url,
        grantId,
        tool: "list_comments",
        input: { issueId: "LIN-707", cursor: "cur-707-1" },
        currentAccountRef: "acct-B",
        now: afterDeadline,
      });
      assert.equal(lateCall.allowed, false);
      assert.equal(lateCall.reason, "grant_expired");
      assert.equal(mock.calls.length - callsBeforeLate, 0, "expired grant must not call mock server");

      const lateSync = await db.transaction(scope, (tx) =>
        syncSingleItemPage(tx, scope, {
          grantId,
          currentAccountRef: "acct-B",
          records: [
            {
              threadId: "comments",
              externalId: "c-707-late",
              versionHash: sha256("c-707-late"),
              body: "Late comment after deadline",
              sourceAt: afterDeadline,
            },
          ],
          nextCursor: "cur-707-2",
          hasMore: false,
          now: afterDeadline,
        }),
      );
      assert.equal(lateSync.ok, false);
      assert.equal(lateSync.status, "stopped");
      assert.equal(lateSync.reason, "grant_expired");

      const activeAfterDeadline = await db.transaction(scope, (tx) => readActiveItemRecords(tx, scope, grantId,afterDeadline));
      assert.deepEqual(
        activeAfterDeadline.records.map((r) => r.external_id),
        [],
        "expired grant cannot expose earlier records",
      );
      assert.deepEqual(await db.transaction(scope,async tx=>(await tx.query(
        "SELECT external_id FROM monitor_item_records WHERE grant_id=$1",[grantId])).rows),
        [{external_id:"c-707-1"}],"late comment must not be stored");
      assert.deepEqual(await taskState(), closed, "closed local task must never be reopened");

      cases.case7_late_comment_and_external_status_only = {
        pass: true,
        externalStatusOnly: activeBeforeDeadline.externalStatusOnly,
        localAcceptancePassed: before.acceptance === "PASSED",
        lateCallReason: lateCall.reason,
        lateSyncReason: lateSync.reason,
        lateServerCalls: mock.calls.length - callsBeforeLate,
        localTaskStatus: closed.status,
      };
    }

    // Global server audit: verify zero broad tools and zero sibling issue reads ever reached the mock server
    const forbiddenReached = mock.calls.filter(
      (c) =>
        c.tool === "list_issues" ||
        c.tool === "list_projects" ||
        c.input?.id === "LIN-999" ||
        c.input?.issueId === "LIN-999",
    );
    assert.equal(forbiddenReached.length, 0, "forbidden broad/sibling calls must never reach mock server");

    return {
      mode: "mock-linear",
      totalMockServerCalls: mock.calls.length,
      forbiddenCallsReachedServer: forbiddenReached.length,
      cases,
    };
  } finally {
    await mock.close();
  }
}

async function queryRealLinearIssue(token, issueId) {
  const authHeader = token.startsWith("Bearer ") ? token : token;
  const query = `
    query SingleItemReadonly($id: String!) {
      issue(id: $id) {
        id
        identifier
        title
        updatedAt
        state { name type }
        comments(first: 20) {
          nodes {
            id
            body
            createdAt
            user { id name }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  `;
  const res = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: authHeader,
    },
    body: JSON.stringify({ query, variables: { id: issueId } }),
  });
  const body = await res.json();
  if (!res.ok || body.errors?.length || !body.data?.issue) {
    throw new Error(`Linear GraphQL error (${res.status}): ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.data.issue;
}

async function runLiveLinearVerification(db, scope, { linearToken, issueId }) {
  assert(issueId, "--issue-id is required when --linear-token is provided");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 3600_000);
  const accountRef = `linear-live-${sha256(linearToken)}`;
  const mcpServerName = "mb_linear_0123456789abcdef";

  const created = await db.transaction(scope, (tx) =>
    createResourceSyncGrant(tx, scope, {
      appSlug: "linear",
      mcpServerName,
      accountRef,
      resourceType: "issue",
      resourceId: issueId,
      mode: "watch",
      cadenceSeconds: 300,
      maxReads: 5,
      expiresAt,
      now,
    }),
  );
  assert.equal(created.ok, true);
  const grantId = created.grant.id;

  // Verify broad tools and sibling IDs are blocked locally before any network call
  const broadDenied = await db.transaction(scope, (tx) =>
    validateScopedToolCall(tx, scope, {
      grantId,
      tool: "list_issues",
      input: { id: issueId },
      currentAccountRef: accountRef,
      now,
    }),
  );
  assert.equal(broadDenied.ok, false);
  const siblingDenied = await db.transaction(scope, (tx) =>
    validateScopedToolCall(tx, scope, {
      grantId,
      tool: "get_issue",
      input: { id: `${issueId}-sibling` },
      currentAccountRef: accountRef,
      now,
    }),
  );
  assert.equal(siblingDenied.ok, false);

  // Authorize single-item read in PostgreSQL, then fetch ONLY the authorized issue
  const allowed = await db.transaction(scope, (tx) =>
    validateScopedToolCall(tx, scope, {
      grantId,
      tool: "get_issue",
      input: { id: issueId },
      currentAccountRef: accountRef,
      now,
    }),
  );
  assert.equal(allowed.ok, true);

  const issue = await queryRealLinearIssue(linearToken, issueId);
  const records = (issue.comments?.nodes ?? []).map((c) => ({
    threadId: "comments",
    externalId: c.id,
    versionHash: sha256(`${c.id}:${c.body}:${c.createdAt ?? ""}`),
    authorRef: c.user?.id ?? null,
    authorName: c.user?.name ?? null,
    body: c.body ?? "",
    sourceAt: c.createdAt ?? null,
  }));

  const synced = await db.transaction(scope, (tx) =>
    syncSingleItemPage(tx, scope, {
      grantId,
      currentAccountRef: accountRef,
      records,
      nextCursor: issue.comments?.pageInfo?.endCursor ?? null,
      hasMore: Boolean(issue.comments?.pageInfo?.hasNextPage),
      baselineAt: now,
      now: new Date(),
    }),
  );
  assert.equal(synced.ok, true);

  const active = await db.transaction(scope, (tx) => readActiveItemRecords(tx, scope, grantId));
  assert.equal(active.externalStatusOnly, true);

  const revoked = await db.transaction(scope, (tx) =>
    revokeSyncGrant(tx, scope, grantId, "live_verify_complete", new Date()),
  );
  assert.equal(revoked.state?.last_status, "stopped");

  return {
    mode: "live-linear",
    issueIdentifier: issue.identifier,
    externalState: issue.state?.name ?? null,
    externalStatusOnly: active.externalStatusOnly,
    commentsSynced: synced.insertedCount,
    broadDeniedReason: broadDenied.reason,
    siblingDeniedReason: siblingDenied.reason,
    revokedStatus: revoked.state?.last_status,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dbUrl = process.env.MONITOR_TEST_DATABASE_URL;
  if (!isDisposableTestDatabaseUrl(dbUrl)) {
    console.error("Set MONITOR_TEST_DATABASE_URL to a disposable loopback database ending in _test");
    process.exit(1);
  }

  const schema="linear_"+randomUUID().replaceAll("-","");
  const pool = new pg.Pool({ connectionString: dbUrl, options:"-c search_path="+schema });
  await pool.query("CREATE SCHEMA "+schema);
  await applyMigrations(pool);
  const database = new MonitorDatabase(pool);
  const db = { transaction: (member,fn)=>database.transaction(member,async tx=>{
    await tx.query("SET LOCAL ROLE monitor_app");
    return fn(tx);
  }) };

  const scope = {
    organizationId: randomUUID(),
    projectId: randomUUID(),
    userId: `opt15-linear-${randomUUID().slice(0, 8)}`,
  };

  await pool.query(
    `INSERT INTO organizations (id, name, slug) VALUES ($1, 'opt15-linear-org', $2)`,
    [scope.organizationId, `opt15-${scope.organizationId.slice(0, 8)}`],
  );
  await pool.query(
    `INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, 'opt15-linear-proj')`,
    [scope.projectId, scope.organizationId],
  );

  await pool.query(`INSERT INTO project_memberships(organization_id,project_id,user_id,role,status) VALUES($1,$2,$3,'ADMIN','ACTIVE')`,
    [scope.organizationId,scope.projectId,scope.userId]);
  let report;
  try {
    report = opts.mockLinear
      ? await runMockVerification(db, scope)
      : await runLiveLinearVerification(db, scope, opts);
  } finally {
    try { await pool.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE"); }
    finally { await database.close(); }
  }

  const allPass = report.mode === "mock-linear"
    ? Object.values(report.cases).every((c) => c.pass === true)
    : true;

  console.log(
    JSON.stringify(
      {
        ok: allPass,
        verifiedAt: new Date().toISOString(),
        ...report,
      },
      null,
      2,
    ),
  );
  process.exit(allPass ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
