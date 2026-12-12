import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pollCollector } from "../worker.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import {
  createCollectorWithVersion,
  reviewCollectorVersion,
  setCollectorAction,
  upsertCapability,
  type StoreScope,
  type StoredJob,
} from "./store/index.ts";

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

(hasDisposableDatabase ? describe : describe.skip)("source collector polling PostgreSQL integration", () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2, application_name: "monitorbot-source-poll-test-admin" });
  const scope: StoreScope = {
    organizationId: randomUUID(),
    projectId: randomUUID(),
    userId: "source-poll-fixture-admin",
  };
  const capabilityId = randomUUID();
  let collectorId: string;
  let pool: Pool;
  let database: MonitorDatabase;

  beforeAll(async () => {
    const version = await adminPool.query<{ version: string }>("SELECT current_setting('server_version_num') AS version");
    expect(Number(version.rows[0]?.version)).toBeGreaterThanOrEqual(180000);
    const migrations = await applyMigrations(adminPool);
    expect(migrations.applied.length + migrations.alreadyApplied.length).toBeGreaterThan(0);
    await adminPool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'monitorbot_source_poll_test_app') THEN
        CREATE ROLE monitorbot_source_poll_test_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
      END IF;
    END $$`);
    await adminPool.query("GRANT USAGE ON SCHEMA public TO monitorbot_source_poll_test_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO monitorbot_source_poll_test_app");
    const scopedUrl = new URL(databaseUrl!);
    scopedUrl.searchParams.set("options", "-c role=monitorbot_source_poll_test_app");
    pool = new Pool({ connectionString: scopedUrl.toString(), max: 4, application_name: "monitorbot-source-poll-tests" });
    database = new MonitorDatabase(pool);

    await database.transaction(scope, async (tx) => {
      await tx.query("INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)",
        [scope.organizationId, "Source poll fixture organization", `source-poll-${scope.organizationId}`]);
      await tx.query("INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3)",
        [scope.projectId, scope.organizationId, "Source poll fixture project"]);
      await tx.query("INSERT INTO project_memberships (organization_id, project_id, user_id, role) VALUES ($1, $2, $3, 'ADMIN')",
        [scope.organizationId, scope.projectId, scope.userId]);

      await upsertCapability(tx, {
        id: capabilityId,
        name: "Synthetic release source",
        businessDomain: "release monitoring",
        objectType: "release",
        sourceType: "DATA_SOURCE",
        sourceRef: "fixture://source-collector-poll",
        scope: { project: "synthetic" },
        freshnessSeconds: 3_600,
        status: "ACTIVE",
      });

      const collector = await createCollectorWithVersion(tx, {
        id: randomUUID(),
        name: "Synthetic 27 event collector",
        sourceType: "DATA_SOURCE",
        content: {
          version: 1,
          cadenceSeconds: 3_600,
          definition: {
            capabilityId,
            objectType: "release",
            sampleEvents: Array.from({ length: 27 }, (_, index) => ({
              sourceEventId: `release-event-${String(index + 1).padStart(3, "0")}`,
              objectType: "release",
              objectRef: `release-${index + 1}`,
              riskFlag: index % 2 === 0,
            })),
          },
        },
      });
      collectorId = String(collector.id);
      const approved = await reviewCollectorVersion(tx, {
        collectorId,
        version: 1,
        decision: "approve",
        comment: "Synthetic integration fixture.",
      });
      if (!approved) throw new Error("Could not approve synthetic collector version.");
      const activated = await setCollectorAction(tx, {
        collectorId,
        expectedCurrentVersion: 1,
        action: "activate",
      });
      if (!activated) throw new Error("Could not activate synthetic collector.");
    });
  });

  afterAll(async () => {
    if (database) await database.close();
    await adminPool.end();
  });

  it("paginates 27 records, deduplicates the second poll, and preserves missing happenedAt", async () => {
    const job = { id: randomUUID(), payload: { collectorId } } as unknown as StoredJob;

    const first = await pollCollector(database, scope, job);
    expect(first).toMatchObject({ status: "DONE", emitted: 27 });

    const second = await pollCollector(database, scope, job);
    expect(second).toMatchObject({ status: "DONE", emitted: 0 });

    const counts = await database.transaction(scope, async (tx) => {
      const result = await tx.query<{
        sourceEvents: number;
        eventsWithoutHappenedAt: number;
        evaluationJobs: number;
        evaluationOperations: number;
      }>(
        `SELECT
           (SELECT count(*)::integer FROM source_events
             WHERE organization_id = $1 AND project_id = $2 AND source_id = $3) AS "sourceEvents",
           (SELECT count(*)::integer FROM source_events
             WHERE organization_id = $1 AND project_id = $2 AND source_id = $3 AND happened_at IS NULL) AS "eventsWithoutHappenedAt",
           (SELECT count(*)::integer FROM jobs
             WHERE organization_id = $1 AND project_id = $2 AND kind = 'source.event.evaluate') AS "evaluationJobs",
           (SELECT count(*)::integer FROM operations
             WHERE organization_id = $1 AND project_id = $2 AND operation_type = 'source.event.evaluate') AS "evaluationOperations"`,
        [scope.organizationId, scope.projectId, capabilityId],
      );
      return result.rows[0];
    });

    expect(counts).toEqual({
      sourceEvents: 27,
      eventsWithoutHappenedAt: 27,
      evaluationJobs: 27,
      evaluationOperations: 27,
    });
  });
});
