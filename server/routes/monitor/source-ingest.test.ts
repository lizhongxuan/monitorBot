import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppConfig } from "../../config.ts";
import { createMonitorApp } from "../../main.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { claimJobs, completeJob } from "../../monitor/store/repositories.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";

function isDisposableLoopbackUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname) && url.port === "55432";
  } catch {
    return false;
  }
}

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const hasDisposableDatabase = isDisposableLoopbackUrl(databaseUrl);

(hasDisposableDatabase ? describe : describe.skip)("authenticated source event ingestion", () => {
  const organizationId = randomUUID();
  const projectId = randomUUID();
  const sourceId = randomUUID();
  const mismatchedCredentialSourceId = randomUUID();
  const capacityOrganizationId = randomUUID();
  const capacityProjectId = randomUUID();
  const capacitySourceId = randomUUID();
  const credentialRef = "secret-store/monitor/source-ingest-test";
  const sourceToken = "synthetic-source-token-material-0123456789";
  const mismatchedSourceToken = "synthetic-other-source-token-0123456789";
  const capacitySourceToken = "synthetic-capacity-source-token-0123456789";
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2, application_name: "monitorbot-source-ingest-admin" });
  const database = new MonitorDatabase(new Pool({ connectionString: databaseUrl, max: 4, application_name: "monitorbot-source-ingest-test" }));
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let capacityApp: Awaited<ReturnType<typeof createMonitorApp>>;

  beforeAll(async () => {
    const migrationResult = await applyMigrations(adminPool);
    expect(migrationResult.applied.length + migrationResult.alreadyApplied.length).toBeGreaterThan(0);
    const scope = { organizationId, projectId, userId: "source-ingest-test-admin" };
    await database.transaction(scope, async (tx) => {
      await tx.query("INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)",
        [organizationId, "Source ingest test organization", `source-ingest-${organizationId}`]);
      await tx.query("INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3)",
        [projectId, organizationId, "Source ingest test project"]);
      for (const [id, sourceName, storedCredentialRef] of [
        [sourceId, "Authenticated test source", credentialRef],
        [mismatchedCredentialSourceId, "Mismatched credential source", "secret-store/monitor/another-source"],
      ]) {
        await tx.query(
          `INSERT INTO capabilities
             (id, organization_id, project_id, name, business_domain, object_type, source_type,
              source_ref, scope, refresh_seconds, credential_ref, status, created_by)
           VALUES ($1, $2, $3, $4, 'release monitoring', 'release', 'API', $5,
                   '{"project":"synthetic"}'::jsonb, 3600, $6, 'ACTIVE', $7)`,
          [id, organizationId, projectId, sourceName, `https://source.invalid/${id}`, storedCredentialRef, scope.userId],
        );
      }
    });
    const capacityScope = { organizationId: capacityOrganizationId, projectId: capacityProjectId, userId: "source-capacity-test" };
    await database.transaction(capacityScope, async (tx) => {
      await tx.query("INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)",
        [capacityOrganizationId, "Source capacity organization", `source-capacity-${capacityOrganizationId}`]);
      await tx.query("INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3)",
        [capacityProjectId, capacityOrganizationId, "Source capacity project"]);
      await tx.query(
        `INSERT INTO capabilities
           (id, organization_id, project_id, name, business_domain, object_type, source_type,
            source_ref, scope, refresh_seconds, credential_ref, status, created_by)
         VALUES ($1, $2, $3, 'Capacity test source', 'release monitoring', 'release', 'API',
                 $4, '{"project":"synthetic"}'::jsonb, 3600, 'secret-store/monitor/capacity-test', 'ACTIVE', $5)`,
        [capacitySourceId, capacityOrganizationId, capacityProjectId,
          `https://source.invalid/${capacitySourceId}`, capacityScope.userId],
      );
    });

    const config: AppConfig = {
      nodeEnv: "test",
      host: "127.0.0.1",
      port: 4170,
      databaseUrl: databaseUrl!,
      sessionSecret: "source-ingest-test-session-secret-0123456789",
      localFixtureAuth: false,
      botApiRateLimit: 10,
      botApiRateWindowMs: 60_000,
      trustedProxies: ["127.0.0.1"],
      sourcePushCredentials: [
        { sourceId, organizationId, projectId, credentialRef, token: sourceToken },
        {
          sourceId: mismatchedCredentialSourceId,
          organizationId,
          projectId,
          credentialRef: "secret-store/monitor/configured-reference",
          token: mismatchedSourceToken,
        },
        {
          sourceId: capacitySourceId,
          organizationId: capacityOrganizationId,
          projectId: capacityProjectId,
          credentialRef: "secret-store/monitor/capacity-test",
          token: capacitySourceToken,
        },
      ],
    };
    app = await createMonitorApp({ config, database, webRoot: "/nonexistent-monitorbot-test-web-root" });
    capacityApp = await createMonitorApp({
      config: { ...config, maxOutstandingSourceEvents: 1 },
      database,
      webRoot: "/nonexistent-monitorbot-capacity-test-web-root",
    });
  });

  afterAll(async () => {
    if (app) await app.close();
    if (capacityApp) await capacityApp.close();
    await database.close();
    await adminPool.end();
  });

  it("rejects an absent or invalid source token without creating source events", async () => {
    for (const authorization of [undefined, "Bearer invalid-source-token"]) {
      const response = await app.inject({
        method: "POST",
        url: `/api/monitor/sources/${sourceId}/events`,
        ...(authorization ? { headers: { authorization } } : {}),
        payload: {
          requestId: `source-ingest-auth-${randomUUID()}`,
          sourceEventId: `auth-event-${randomUUID()}`,
          objectType: "release",
          objectRef: "release/auth-check",
          payload: { commit: "abc123" },
        },
      });
      expect(response.statusCode).toBe(401);
    }
    const count = await database.transaction({ organizationId, projectId, userId: "source-ingest-test-admin" }, async (tx) => {
      const result = await tx.query<{ count: number }>(
        "SELECT count(*)::integer AS count FROM source_events WHERE organization_id = $1 AND project_id = $2",
        [organizationId, projectId],
      );
      return result.rows[0]?.count;
    });
    expect(count).toBe(0);
  });

  it("accepts a scoped source token, audits its credential reference, and deduplicates delivery", async () => {
    const body = {
      requestId: `source-ingest-${randomUUID()}`,
      sourceEventId: `release-event-${randomUUID()}`,
      objectType: "release",
      objectRef: "release/2026.12.13",
      happenedAt: "2026-12-13T01:02:03.000Z",
      payload: { commit: "abc123", candidate: "release/2026.12.13" },
    };
    const headers = { authorization: `Bearer ${sourceToken}` };
    const first = await app.inject({
      method: "POST",
      url: `/api/monitor/sources/${sourceId}/events`,
      headers,
      payload: body,
    });
    expect(first.statusCode).toBe(202);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.json()).toMatchObject({ status: "QUEUED" });

    const replay = await app.inject({
      method: "POST",
      url: `/api/monitor/sources/${sourceId}/events`,
      headers,
      payload: body,
    });
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toEqual(first.json());

    const duplicate = await app.inject({
      method: "POST",
      url: `/api/monitor/sources/${sourceId}/events`,
      headers,
      payload: { ...body, requestId: `source-ingest-duplicate-${randomUUID()}` },
    });
    expect(duplicate.statusCode).toBe(202);
    expect(duplicate.json()).toMatchObject({ duplicate: true, status: "RECEIVED" });

    const persisted = await database.transaction({ organizationId, projectId, userId: "source-ingest-test-admin" }, async (tx) => {
      const sourceEvents = await tx.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM source_events
          WHERE organization_id = $1 AND project_id = $2 AND source_id = $3 AND source_event_id = $4`,
        [organizationId, projectId, sourceId, body.sourceEventId],
      );
      const jobs = await tx.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM jobs
          WHERE organization_id = $1 AND project_id = $2 AND kind = 'source.event.evaluate'
            AND payload->>'sourceId' = $3 AND payload->>'objectRef' = $4`,
        [organizationId, projectId, sourceId, body.objectRef],
      );
      const audits = await tx.query<{ userId: string; authorizationRef: string }>(
        `SELECT user_id AS "userId", authorization_ref AS "authorizationRef" FROM audit_log
          WHERE organization_id = $1 AND project_id = $2 AND action = 'source.event.receive'
            AND object_id = $3`,
        [organizationId, projectId, first.json<{ sourceEventId: string }>().sourceEventId],
      );
      return { sourceEventCount: sourceEvents.rows[0]?.count, evaluationJobCount: jobs.rows[0]?.count, audits: audits.rows };
    });
    expect(persisted).toMatchObject({ sourceEventCount: 1, evaluationJobCount: 1 });
    expect(persisted.audits).toEqual([{
      userId: `source:${sourceId}`,
      authorizationRef: `source-credential:${credentialRef}`,
    }]);
  });

  it("rejects concurrent source events at project capacity without partial records, then accepts a retry after work completes", async () => {
    const bodies = [1, 2].map((index) => ({
      requestId: `capacity-request-${randomUUID()}`,
      sourceEventId: `capacity-event-${randomUUID()}`,
      objectType: "release",
      objectRef: `release/capacity-${index}`,
      payload: { commit: `capacity-${index}` },
    }));
    const headers = { authorization: `Bearer ${capacitySourceToken}` };
    const responses = await Promise.all(bodies.map((payload) => capacityApp.inject({
      method: "POST",
      url: `/api/monitor/sources/${capacitySourceId}/events`,
      headers,
      payload,
    })));
    expect(responses.map((response) => response.statusCode).sort()).toEqual([202, 429]);
    const rejectedIndex = responses.findIndex((response) => response.statusCode === 429);
    const acceptedIndex = 1 - rejectedIndex;
    const rejectedResponse = responses[rejectedIndex]!;
    const acceptedResponse = responses[acceptedIndex]!;
    expect(rejectedResponse.headers["retry-after"]).toBe("5");
    expect(rejectedResponse.json()).toMatchObject({
      error: { code: "SOURCE_EVENT_CAPACITY_REACHED" },
      retryAfterSeconds: 5,
    });
    const scope = { organizationId: capacityOrganizationId, projectId: capacityProjectId, userId: "source-capacity-test" };
    const state = await database.transaction(scope, async (tx) => {
      const persisted = await tx.query<{ events: number; operations: number; jobs: number; idempotency: number; rejections: number }>(
        `SELECT
           (SELECT count(*) FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_event_id = ANY($3::text[]))::integer AS events,
           (SELECT count(*) FROM operations WHERE organization_id = $1 AND project_id = $2 AND operation_type = 'source.event.evaluate')::integer AS operations,
           (SELECT count(*) FROM jobs WHERE organization_id = $1 AND project_id = $2 AND kind = 'source.event.evaluate')::integer AS jobs,
           (SELECT count(*) FROM idempotency_keys WHERE organization_id = $1 AND project_id = $2 AND request_id = ANY($4::text[]))::integer AS idempotency,
           (SELECT count(*) FROM audit_log WHERE organization_id = $1 AND project_id = $2 AND action = 'source.event.capacity_rejected')::integer AS rejections`,
        [capacityOrganizationId, capacityProjectId, bodies.map((body) => body.sourceEventId), bodies.map((body) => body.requestId)],
      );
      return persisted.rows[0];
    });
    expect(state).toEqual({ events: 1, operations: 1, jobs: 1, idempotency: 1, rejections: 1 });

    const acceptedOperation = acceptedResponse.json<{ operationId: string }>().operationId;
    const queued = await database.transaction(scope, (tx) => claimJobs(tx, {
      workerId: "source-capacity-test-worker", limit: 1, leaseMs: 60_000, kinds: ["source.event.evaluate"],
    }));
    expect(queued[0]?.operation_id).toBe(acceptedOperation);
    expect(await database.transaction(scope, (tx) => completeJob(tx, {
      jobId: queued[0]!.id, leaseToken: queued[0]!.lease_token!, result: { fixture: true },
    }))).toBe(true);

    const retry = await capacityApp.inject({
      method: "POST",
      url: `/api/monitor/sources/${capacitySourceId}/events`,
      headers,
      payload: bodies[rejectedIndex]!,
    });
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toMatchObject({ status: "QUEUED" });
  });

  it("rejects a configured token when its credential reference does not match the capability", async () => {
    const response = await app.inject({
      method: "POST",
      url: `/api/monitor/sources/${mismatchedCredentialSourceId}/events`,
      headers: { authorization: `Bearer ${mismatchedSourceToken}` },
      payload: {
        requestId: `source-ingest-mismatch-${randomUUID()}`,
        sourceEventId: `mismatch-event-${randomUUID()}`,
        objectType: "release",
        objectRef: "release/mismatch",
        payload: { commit: "def456" },
      },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "SOURCE_NOT_AUTHORIZED" } });
  });

  it("requires HTTPS for source clients outside the loopback interface", async () => {
    const response = await app.inject({
      method: "POST",
      url: `/api/monitor/sources/${sourceId}/events`,
      remoteAddress: "203.0.113.9",
      headers: { authorization: `Bearer ${sourceToken}` },
      payload: {
        requestId: `source-ingest-tls-${randomUUID()}`,
        sourceEventId: `tls-event-${randomUUID()}`,
        objectType: "release",
        objectRef: "release/tls-check",
        payload: { commit: "jkl012" },
      },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "SOURCE_TLS_REQUIRED" } });
  });

  it("accepts HTTPS forwarded by an explicitly trusted proxy and ignores spoofed proxy headers", async () => {
    const forwarded = await app.inject({
      method: "POST",
      url: `/api/monitor/sources/${sourceId}/events`,
      remoteAddress: "127.0.0.1",
      headers: {
        authorization: `Bearer ${sourceToken}`,
        "x-forwarded-for": "203.0.113.11",
        "x-forwarded-proto": "https",
      },
      payload: {
        requestId: `source-ingest-proxy-${randomUUID()}`,
        sourceEventId: `proxy-event-${randomUUID()}`,
        objectType: "release",
        objectRef: "release/proxy-tls",
        payload: { commit: "proxy123" },
      },
    });
    expect(forwarded.statusCode).toBe(202);

    const spoofed = await app.inject({
      method: "POST",
      url: `/api/monitor/sources/${sourceId}/events`,
      remoteAddress: "203.0.113.12",
      headers: {
        authorization: `Bearer ${sourceToken}`,
        "x-forwarded-proto": "https",
      },
      payload: {
        requestId: `source-ingest-spoof-${randomUUID()}`,
        sourceEventId: `spoofed-proxy-event-${randomUUID()}`,
        objectType: "release",
        objectRef: "release/spoofed-proxy-tls",
        payload: { commit: "spoof123" },
      },
    });
    expect(spoofed.statusCode).toBe(403);
    expect(spoofed.json()).toMatchObject({ error: { code: "SOURCE_TLS_REQUIRED" } });
  });

  it("rejects invalid timestamps before persistence", async () => {
    const response = await app.inject({
      method: "POST",
      url: `/api/monitor/sources/${sourceId}/events`,
      headers: { authorization: `Bearer ${sourceToken}` },
      payload: {
        requestId: `source-ingest-time-${randomUUID()}`,
        sourceEventId: `timestamp-event-${randomUUID()}`,
        objectType: "release",
        objectRef: "release/invalid-time",
        happenedAt: "not-a-date",
        payload: { commit: "ghi789" },
      },
    });
    expect(response.statusCode).toBe(400);
  });
});
