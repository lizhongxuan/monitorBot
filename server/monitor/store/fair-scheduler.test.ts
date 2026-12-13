import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { MonitorDatabase } from "./database.ts";
import { applyMigrations } from "./migrations.ts";
import { claimFairScopeTurn, claimJobs, completeJob, createOperation, enqueueJob } from "./repositories.ts";
import type { StoreScope } from "./types.ts";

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

(hasDisposableDatabase ? describe : describe.skip)("equal-weight worker scope scheduler", () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2, application_name: "monitorbot-scheduler-test-admin" });
  let pool: Pool;
  let database: MonitorDatabase;
  const orgA1: StoreScope = {
    organizationId: "10000000-0000-4000-8000-000000000001",
    projectId: "10000000-0000-4000-8000-000000000101",
    userId: "system:monitor-worker",
  };
  const orgA2: StoreScope = { ...orgA1, projectId: "10000000-0000-4000-8000-000000000102" };
  const orgB: StoreScope = {
    organizationId: "20000000-0000-4000-8000-000000000002",
    projectId: "20000000-0000-4000-8000-000000000201",
    userId: "system:monitor-worker",
  };

  beforeAll(async () => {
    const version = await adminPool.query<{ version: string }>("SELECT current_setting('server_version_num') AS version");
    expect(Number(version.rows[0]?.version)).toBeGreaterThanOrEqual(180000);
    await applyMigrations(adminPool);
    await adminPool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'monitorbot_store_test_app') THEN
        CREATE ROLE monitorbot_store_test_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
      END IF;
    END $$`);
    await adminPool.query("GRANT USAGE ON SCHEMA public TO monitorbot_store_test_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO monitorbot_store_test_app");
    const scopedUrl = new URL(databaseUrl!);
    scopedUrl.searchParams.set("options", "-c role=monitorbot_store_test_app");
    pool = new Pool({ connectionString: scopedUrl.toString(), max: 8, application_name: "monitorbot-scheduler-tests" });
    database = new MonitorDatabase(pool);
    await adminPool.query(
      "INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [orgA1.organizationId, "Fair scheduler synthetic A", "fair-scheduler-a"],
    );
    await adminPool.query(
      "INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [orgB.organizationId, "Fair scheduler synthetic B", "fair-scheduler-b"],
    );
    await adminPool.query(
      "INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [orgA1.projectId, orgA1.organizationId, "Fair scheduler project A"],
    );
    await adminPool.query(
      "INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [orgB.projectId, orgB.organizationId, "Fair scheduler project B"],
    );
  });

  afterAll(async () => {
    if (database) await database.close();
    await adminPool.end();
  });

  it("rotates organizations equally and rotates projects within an organization", async () => {
    const schedulerKey = `test-equal-${randomUUID()}`;
    const scopes = [orgA1, orgA2, orgB];
    const next = () => database.transaction(scopes[0]!, (tx) => claimFairScopeTurn(tx, { schedulerKey, scopes }));

    const turns = [];
    for (let index = 0; index < 6; index += 1) turns.push(await next());
    expect(turns.map((scope) => scope.organizationId)).toEqual([
      orgA1.organizationId,
      orgB.organizationId,
      orgA1.organizationId,
      orgB.organizationId,
      orgA1.organizationId,
      orgB.organizationId,
    ]);
    const orgAProjects = turns.filter((scope) => scope.organizationId === orgA1.organizationId).map((scope) => scope.projectId);
    const sortedOrgAProjects = [orgA1.projectId, orgA2.projectId].sort();
    expect(orgAProjects).toEqual([sortedOrgAProjects[0], sortedOrgAProjects[1], sortedOrgAProjects[0]]);
  });

  it("serializes concurrent worker turns and resumes after a new database wrapper", async () => {
    const schedulerKey = `test-concurrent-${randomUUID()}`;
    const scopes = [orgA1, orgB];
    const next = (store: MonitorDatabase) => store.transaction(scopes[0]!, (tx) => claimFairScopeTurn(tx, { schedulerKey, scopes }));

    const allocations = await Promise.all(Array.from({ length: 10 }, () => next(database)));
    expect(allocations.filter((scope) => scope.organizationId === orgA1.organizationId)).toHaveLength(5);
    expect(allocations.filter((scope) => scope.organizationId === orgB.organizationId)).toHaveLength(5);

    // A fresh MonitorDatabase instance, as after a Worker process restart, reads
    // the persisted cursor rather than restarting at the first organization.
    const restartedWorkerDatabase = new MonitorDatabase(pool);
    expect((await next(restartedWorkerDatabase)).organizationId).toBe(orgA1.organizationId);
  });

  it("claims one queued job only inside each selected organization scope", async () => {
    const schedulerKey = `test-claim-${randomUUID()}`;
    const kind = `fair.fixture.${randomUUID()}`;
    const scopes = [orgA1, orgB];
    const jobIds = new Map<string, string>();
    for (const scope of scopes) {
      const operationId = randomUUID();
      const jobId = randomUUID();
      jobIds.set(scope.organizationId, jobId);
      await database.transaction(scope, async (tx) => {
        await createOperation(tx, { id: operationId, operationType: kind });
        await enqueueJob(tx, { id: jobId, operationId, kind, aggregateType: "fair-scheduler-test", payload: { fixture: true } });
      });
    }

    for (const expectedScope of scopes) {
      const selectedScope = await database.transaction(scopes[0]!, (tx) => claimFairScopeTurn(tx, { schedulerKey, scopes }));
      expect(selectedScope.organizationId).toBe(expectedScope.organizationId);
      const [claimed] = await database.transaction(selectedScope, (tx) => claimJobs(tx, {
        workerId: `fair-scheduler-test:${randomUUID()}`, limit: 1, leaseMs: 60_000, kinds: [kind],
      }));
      expect(claimed?.organization_id).toBe(expectedScope.organizationId);
      expect(claimed?.id).toBe(jobIds.get(expectedScope.organizationId));
      expect(claimed?.lease_token).toBeTruthy();
      expect(await database.transaction(selectedScope, (tx) => completeJob(tx, {
        jobId: claimed!.id, leaseToken: claimed!.lease_token!,
      }))).toBe(true);
    }
  });

  it("does not let a busy organization starve a lightly loaded organization", async () => {
    const schedulerKey = `test-no-starvation-${randomUUID()}`;
    const kind = `fair.starvation.${randomUUID()}`;
    const scopes = [orgA1, orgB];
    const noisyJobIds: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      const operationId = randomUUID();
      const jobId = randomUUID();
      noisyJobIds.push(jobId);
      await database.transaction(orgA1, async (tx) => {
        await createOperation(tx, { id: operationId, operationType: kind });
        await enqueueJob(tx, { id: jobId, operationId, kind, aggregateType: "fair-starvation-test" });
      });
    }
    const quietOperationId = randomUUID();
    const quietJobId = randomUUID();
    await database.transaction(orgB, async (tx) => {
      await createOperation(tx, { id: quietOperationId, operationType: kind });
      await enqueueJob(tx, { id: quietJobId, operationId: quietOperationId, kind, aggregateType: "fair-starvation-test" });
    });

    const turn = () => database.transaction(orgA1, (tx) => claimFairScopeTurn(tx, { schedulerKey, scopes }));
    const firstScope = await turn();
    const [firstJob] = await database.transaction(firstScope, (tx) => claimJobs(tx, {
      workerId: `fair-starvation-test:${randomUUID()}`, limit: 1, leaseMs: 60_000, kinds: [kind],
    }));
    expect(firstScope.organizationId).toBe(orgA1.organizationId);
    expect(firstJob?.organization_id).toBe(orgA1.organizationId);
    expect(noisyJobIds).toContain(firstJob?.id);
    expect(await database.transaction(firstScope, (tx) => completeJob(tx, {
      jobId: firstJob!.id, leaseToken: firstJob!.lease_token!,
    }))).toBe(true);

    const secondScope = await turn();
    const [secondJob] = await database.transaction(secondScope, (tx) => claimJobs(tx, {
      workerId: `fair-starvation-test:${randomUUID()}`, limit: 1, leaseMs: 60_000, kinds: [kind],
    }));
    expect(secondScope.organizationId).toBe(orgB.organizationId);
    expect(secondJob?.organization_id).toBe(orgB.organizationId);
    expect(secondJob?.id).toBe(quietJobId);
    expect(await database.transaction(secondScope, (tx) => completeJob(tx, {
      jobId: secondJob!.id, leaseToken: secondJob!.lease_token!,
    }))).toBe(true);

    for (const scope of scopes) {
      await database.transaction(scope, async (tx) => {
        await tx.query("DELETE FROM jobs WHERE organization_id = $1 AND project_id = $2 AND kind = $3",
          [scope.organizationId, scope.projectId, kind]);
        await tx.query("DELETE FROM operations WHERE organization_id = $1 AND project_id = $2 AND operation_type = $3",
          [scope.organizationId, scope.projectId, kind]);
      });
    }
  });

  it("rejects empty or invalid candidate scopes", async () => {
    const schedulerKey = `test-invalid-${randomUUID()}`;
    await expect(database.transaction(orgA1, (tx) => claimFairScopeTurn(tx, { schedulerKey, scopes: [] }))).rejects.toThrow("At least one trusted scheduler scope");
    await expect(database.transaction(orgA1, (tx) => claimFairScopeTurn(tx, {
      schedulerKey, scopes: [{ ...orgA1, organizationId: "not-an-org" }],
    }))).rejects.toThrow("valid organization and project UUIDs");
  });
});
