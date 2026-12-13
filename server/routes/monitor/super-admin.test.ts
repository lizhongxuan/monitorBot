import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppConfig } from "../../config.ts";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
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
const organizationId = "00000000-0000-4000-8000-000000000002";
const projectId = "00000000-0000-4000-8000-000000000201";
const superAdminScope = {
  organizationId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000101",
  userId: "fixture-super-admin",
};

(hasDisposableDatabase ? describe : describe.skip)("super administrator permissions", () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2, application_name: "monitorbot-super-admin-test-admin" });
  const database = new MonitorDatabase(new Pool({ connectionString: databaseUrl, max: 4, application_name: "monitorbot-super-admin-test" }));
  const otherCapabilityId = randomUUID();
  let createdCapabilityId: string | undefined;
  let app: Awaited<ReturnType<typeof createMonitorApp>>;

  beforeAll(async () => {
    await applyMigrations(adminPool);
    await seedLocalFixture(adminPool);
    await database.transaction({ organizationId, projectId, userId: "fixture-other-org" }, (tx) => tx.query(
      `INSERT INTO capabilities (id, organization_id, project_id, name, source_type, source_ref, scope, created_by)
       VALUES ($1, $2, $3, 'Other organization synthetic capability', 'DATA_SOURCE', 'fixture://other-org-capability', '{}'::jsonb, 'fixture-other-org')`,
      [otherCapabilityId, organizationId, projectId],
    ));

    const config: AppConfig = {
      nodeEnv: "test",
      host: "127.0.0.1",
      port: 4170,
      databaseUrl: databaseUrl!,
      sessionSecret: "super-admin-test-session-secret-that-is-long-enough-0123456789",
      localFixtureAuth: true,
      botApiRateLimit: 10,
      botApiRateWindowMs: 60_000,
    };
    app = await createMonitorApp({ config, database, webRoot: "/nonexistent-monitorbot-test-web-root" });
  });

  afterAll(async () => {
    if (app) await app.close();
    if (createdCapabilityId) {
      await database.transaction(superAdminScope, (tx) => tx.query(
        "DELETE FROM capabilities WHERE organization_id = $1 AND project_id = $2 AND id = $3",
        [superAdminScope.organizationId, superAdminScope.projectId, createdCapabilityId],
      ));
      await database.transaction(superAdminScope, (tx) => tx.query(
        `DELETE FROM audit_log WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
           AND action = 'capability.create' AND object_id = $4`,
        [superAdminScope.organizationId, superAdminScope.projectId, superAdminScope.userId, createdCapabilityId],
      ));
    }
    if (database) await database.transaction({ organizationId, projectId, userId: "fixture-other-org" }, (tx) => tx.query(
      "DELETE FROM capabilities WHERE organization_id = $1 AND project_id = $2 AND id = $3",
      [organizationId, projectId, otherCapabilityId],
    ));
    await database.close();
    await adminPool.end();
  });

  it("has all configured actions within its project, keeps its audit role, and cannot read another organization", async () => {
    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-super-admin" } });
    expect(login.statusCode).toBe(200);
    const session = login.json<{ actor: { roles: string[] }; csrfToken: string }>();
    const cookie = String(login.headers["set-cookie"]).split(";")[0];

    const currentSession = await app.inject({ method: "GET", url: "/api/monitor/session", headers: { cookie } });
    expect(currentSession.json()).toMatchObject({ actor: { roles: ["super_admin"] } });

    const created = await app.inject({
      method: "POST",
      url: "/api/monitor/capabilities",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: `super-admin-${randomUUID()}`, name: "Super admin test capability", sourceType: "API" },
    });
    expect(created.statusCode).toBe(201);
    createdCapabilityId = created.json<{ id: string }>().id;

    const listed = await app.inject({ method: "GET", url: "/api/monitor/capabilities", headers: { cookie } });
    const items = listed.json<{ items: Array<{ id: string }> }>().items;
    expect(items.some((item) => item.id === createdCapabilityId)).toBe(true);
    expect(items.some((item) => item.id === otherCapabilityId)).toBe(false);

    const audit = await database.transaction(superAdminScope, (tx) => tx.query<{ authorization_ref: string }>(
      `SELECT authorization_ref FROM audit_log
        WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND action = 'capability.create' AND object_id = $4`,
      [superAdminScope.organizationId, superAdminScope.projectId, superAdminScope.userId, createdCapabilityId],
    ));
    expect(audit.rows[0]?.authorization_ref).toBe("fixture-or-session:super_admin");
  });

  it("does not grant the super administrator role to viewers", async () => {
    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-viewer" } });
    expect(login.statusCode).toBe(200);
    const session = login.json<{ csrfToken: string }>();
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const denied = await app.inject({
      method: "POST",
      url: "/api/monitor/capabilities",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: `viewer-denied-${randomUUID()}`, name: "Viewer should not create", sourceType: "API" },
    });
    expect(denied.statusCode).toBe(403);
  });
});
