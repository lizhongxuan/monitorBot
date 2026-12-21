import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { inspect } from "./trace/index.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { deliverNotification, evaluateSourceEvent, pollCollector } from "../worker.ts";
import { FixtureSourceAdapter } from "./adapters/source/fixture.ts";
import { SourceAdapterError, type SourceAdapter } from "./adapters/source/contract.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import { buildHealthResponse } from "../routes/monitor/health.ts";
import {
  claimJobs,
  completeJob,
  createCollectorWithVersion,
  createRuleWithVersion,
  enqueueJob,
  getHealthSummary,
  reviewCollectorVersion,
  reviewRuleVersion,
  setRuleAction,
  setCollectorAction,
  upsertCapability,
  type StoreScope,
  type StoredJob,
} from "./store/index.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const hasDisposableDatabase = isDisposableTestDatabaseUrl(databaseUrl);

function waitForChildOutput(
  child: ReturnType<typeof spawn>,
  marker: string,
  timeoutMs = 10_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onStdout = (chunk: Buffer | string) => {
      stdout += String(chunk);
      if (stdout.includes(marker)) {
        cleanup();
        resolve(stdout);
      }
    };
    const onStderr = (chunk: Buffer | string) => { stderr += String(chunk); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Poll child exited before ${marker} (code=${code}, signal=${signal}): ${stderr || stdout}`));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${marker}: ${stderr || stdout}`));
    }, timeoutMs);
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function killChild(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

async function waitForChildExit(child: ReturnType<typeof spawn>): Promise<[number | null, NodeJS.Signals | null]> {
  if (child.exitCode !== null || child.signalCode !== null) return [child.exitCode, child.signalCode];
  return await once(child, "exit") as [number | null, NodeJS.Signals | null];
}

(hasDisposableDatabase ? describe : describe.skip)("source collector polling PostgreSQL integration", () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2, application_name: "monitorbot-source-poll-test-admin" });
  const scope: StoreScope = {
    organizationId: randomUUID(),
    projectId: randomUUID(),
    userId: "source-poll-fixture-admin",
  };
  const capabilityId = randomUUID();
  let collectorId: string;
  let recoveryCollectorId: string;
  let credentialFailureCollectorId: string;
  let processRestartCollectorId: string;
  let processRestartJobId: string;
  let scopedDatabaseUrl: string;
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
    scopedDatabaseUrl = scopedUrl.toString();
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

      const recoveryCollector = await createCollectorWithVersion(tx, {
        id: randomUUID(),
        name: "Synthetic cursor recovery collector",
        sourceType: "DATA_SOURCE",
        content: {
          version: 1,
          cadenceSeconds: 3_600,
          definition: {
            capabilityId,
            objectType: "release",
            sampleEvents: Array.from({ length: 27 }, (_, index) => ({
              sourceEventId: `recovery-event-${String(index + 1).padStart(3, "0")}`,
              objectType: "release",
              objectRef: `recovery-release-${index + 1}`,
              riskFlag: index % 2 === 0,
            })),
          },
        },
      });
      recoveryCollectorId = String(recoveryCollector.id);
      const recoveryApproved = await reviewCollectorVersion(tx, {
        collectorId: recoveryCollectorId,
        version: 1,
        decision: "approve",
        comment: "Synthetic cursor recovery fixture.",
      });
      if (!recoveryApproved) throw new Error("Could not approve synthetic recovery collector version.");
      const recoveryActivated = await setCollectorAction(tx, {
        collectorId: recoveryCollectorId,
        expectedCurrentVersion: 1,
        action: "activate",
      });
      if (!recoveryActivated) throw new Error("Could not activate synthetic recovery collector.");

      const credentialFailureCollector = await createCollectorWithVersion(tx, {
        id: randomUUID(),
        name: "Synthetic credential failure collector",
        sourceType: "DATA_SOURCE",
        content: {
          version: 1,
          cadenceSeconds: 3_600,
          definition: {
            capabilityId,
            objectType: "release",
            sampleEvents: [{
              sourceEventId: "credential-recovery-event",
              objectType: "release",
              objectRef: "credential-recovery-release",
              riskFlag: true,
            }],
          },
        },
      });
      credentialFailureCollectorId = String(credentialFailureCollector.id);
      const credentialFailureApproved = await reviewCollectorVersion(tx, {
        collectorId: credentialFailureCollectorId,
        version: 1,
        decision: "approve",
        comment: "Synthetic credential failure fixture.",
      });
      if (!credentialFailureApproved) throw new Error("Could not approve credential failure fixture.");
      const credentialFailureActivated = await setCollectorAction(tx, {
        collectorId: credentialFailureCollectorId,
        expectedCurrentVersion: 1,
        action: "activate",
      });
      if (!credentialFailureActivated) throw new Error("Could not activate credential failure fixture.");

      const processRestartCollector = await createCollectorWithVersion(tx, {
        id: randomUUID(),
        name: "Synthetic poll process restart collector",
        sourceType: "DATA_SOURCE",
        content: {
          version: 1,
          cadenceSeconds: 3_600,
          definition: {
            capabilityId,
            objectType: "release",
            sampleEvents: Array.from({ length: 27 }, (_, index) => ({
              sourceEventId: `process-crash-event-${String(index + 1).padStart(3, "0")}`,
              objectType: "release",
              objectRef: `process-crash-release-${index + 1}`,
              riskFlag: index % 2 === 0,
            })),
          },
        },
      });
      processRestartCollectorId = String(processRestartCollector.id);
      const processRestartApproved = await reviewCollectorVersion(tx, {
        collectorId: processRestartCollectorId,
        version: 1,
        decision: "approve",
        comment: "Synthetic poll process restart fixture.",
      });
      if (!processRestartApproved) throw new Error("Could not approve synthetic process restart collector.");
      const processRestartActivated = await setCollectorAction(tx, {
        collectorId: processRestartCollectorId,
        expectedCurrentVersion: 1,
        action: "activate",
      });
      if (!processRestartActivated) throw new Error("Could not activate synthetic process restart collector.");

      processRestartJobId = randomUUID();
      await enqueueJob(tx, {
        id: processRestartJobId,
        kind: "collector.poll",
        aggregateType: "collector",
        aggregateId: processRestartCollectorId,
        dedupeKey: `source-poll-process-restart:${processRestartJobId}`,
        payload: { collectorId: processRestartCollectorId },
        priority: 1000,
        maxAttempts: 3,
      });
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

  it("commits each page with its cursor and resumes after an adapter failure using a new worker database session", async () => {
    const job = { id: randomUUID(), payload: { collectorId: recoveryCollectorId } } as unknown as StoredJob;
    let failed = false;
    let savedNextCursor: string | null = null;

    const interrupted = await pollCollector(database, scope, job, {
      createAdapter: (options): SourceAdapter => {
        const fixture = new FixtureSourceAdapter(options);
        return {
          verify: (input) => fixture.verify(input),
          readPage: async (input) => {
            if (input.cursor && !failed) {
              failed = true;
              throw new Error("synthetic connection reset");
            }
            const page = await fixture.readPage(input);
            if (input.cursor === null) savedNextCursor = page.nextCursor;
            return page;
          },
        };
      },
    });
    expect(interrupted).toMatchObject({ status: "UNKNOWN", emitted: 25, read: 25, pages: 1 });
    expect(savedNextCursor).toBeTruthy();

    const failedHealth = buildHealthResponse(await database.transaction(scope, getHealthSummary), []);
    expect(failedHealth.status).toBe("warning");
    expect(failedHealth.metrics).toMatchObject({
      collectorPollJobs24h: 3,
      successfulCollectorPollJobs24h: 2,
      failedCollectorPollJobs24h: 1,
      currentCollectorPollFailures: 1,
      collectorSuccessRate24h: 66.7,
    });
    expect(failedHealth.issues).toContainEqual(expect.objectContaining({
      id: "collector-poll-failures", status: "SOURCE_UNAVAILABLE",
    }));

    const checkpoint = await database.transaction(scope, async (tx) => tx.query<{
      cursor: string | null;
      lastErrorCode: string | null;
      lastPageAt: Date | string | null;
    }>(
      `SELECT cursor, last_error_code AS "lastErrorCode", last_page_at AS "lastPageAt"
         FROM collector_poll_cursors
        WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3
          AND collector_version = 1 AND capability_id = $4`,
      [scope.organizationId, scope.projectId, recoveryCollectorId, capabilityId],
    ));
    expect(checkpoint.rows).toHaveLength(1);
    expect(checkpoint.rows[0]).toMatchObject({ cursor: savedNextCursor, lastErrorCode: "SOURCE_UNAVAILABLE" });
    expect(checkpoint.rows[0]?.lastPageAt).toBeTruthy();

    const restartedPool = new Pool({ connectionString: scopedDatabaseUrl, max: 2, application_name: "monitorbot-source-poll-restart" });
    const restartedDatabase = new MonitorDatabase(restartedPool);
    try {
      const resumed = await pollCollector(restartedDatabase, scope, job);
      expect(resumed).toMatchObject({ status: "DONE", emitted: 2, read: 2, pages: 1 });
      const recoveredHealth = buildHealthResponse(await restartedDatabase.transaction(scope, getHealthSummary), []);
      expect(recoveredHealth.metrics).toMatchObject({
        collectorPollJobs24h: 4,
        successfulCollectorPollJobs24h: 3,
        failedCollectorPollJobs24h: 1,
        currentCollectorPollFailures: 0,
        collectorSuccessRate24h: 75,
      });
      expect(recoveredHealth.issues).not.toContainEqual(expect.objectContaining({ id: "collector-poll-failures" }));
      const result = await restartedDatabase.transaction(scope, async (tx) => tx.query<{
        cursor: string | null;
        lastErrorCode: string | null;
        lastSuccessAt: Date | string | null;
        sourceEvents: number;
        evaluationJobs: number;
      }>(
        `SELECT state.cursor, state.last_error_code AS "lastErrorCode", state.last_success_at AS "lastSuccessAt",
                (SELECT count(*)::integer FROM source_events
                  WHERE organization_id = $1 AND project_id = $2 AND source_id = $4::text
                    AND source_event_id LIKE 'recovery-event-%') AS "sourceEvents",
                (SELECT count(*)::integer FROM jobs
                  WHERE organization_id = $1 AND project_id = $2 AND kind = 'source.event.evaluate'
                    AND payload->>'sourceId' = $4::text
                    AND payload->>'objectRef' LIKE 'recovery-release-%') AS "evaluationJobs"
           FROM collector_poll_cursors state
          WHERE state.organization_id = $1 AND state.project_id = $2 AND state.collector_id = $3
            AND state.collector_version = 1 AND state.capability_id = $4::uuid`,
        [scope.organizationId, scope.projectId, recoveryCollectorId, capabilityId],
      ));
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({ cursor: null, lastErrorCode: null, sourceEvents: 27, evaluationJobs: 27 });
      expect(result.rows[0]?.lastSuccessAt).toBeTruthy();
    } finally {
      await restartedDatabase.close();
    }
  });

  it("① 采集读取源分页时不持游标写锁——慢源不挡另一会话取同一游标行", async () => {
    // Build a fresh collector so this poll owns its own cursor row.
    let probeCollectorId = "";
    await database.transaction(scope, async (tx) => {
      const collector = await createCollectorWithVersion(tx, {
        id: randomUUID(),
        name: "① cursor lock probe collector",
        sourceType: "DATA_SOURCE",
        content: {
          version: 1,
          cadenceSeconds: 3_600,
          definition: {
            capabilityId,
            objectType: "release",
            sampleEvents: Array.from({ length: 3 }, (_, index) => ({
              sourceEventId: `lockprobe-event-${index + 1}`,
              objectType: "release",
              objectRef: `lockprobe-release-${index + 1}`,
              riskFlag: true,
            })),
          },
        },
      });
      probeCollectorId = String(collector.id);
      if (!(await reviewCollectorVersion(tx, { collectorId: probeCollectorId, version: 1, decision: "approve", comment: "①" }))) {
        throw new Error("Could not approve lock probe collector.");
      }
      if (!(await setCollectorAction(tx, { collectorId: probeCollectorId, expectedCurrentVersion: 1, action: "activate" }))) {
        throw new Error("Could not activate lock probe collector.");
      }
    });

    // While the (synthetic slow) source read is in flight, a separate session must be able to take the cursor row
    // FOR UPDATE NOWAIT. If the read still ran inside the FOR UPDATE transaction, NOWAIT would raise lock_not_available.
    let lockObtainableDuringRead: boolean | null = null;
    const job = { id: randomUUID(), payload: { collectorId: probeCollectorId } } as unknown as StoredJob;
    const result = await pollCollector(database, scope, job, {
      createAdapter: (options): SourceAdapter => {
        const fixture = new FixtureSourceAdapter(options);
        return {
          verify: (input) => fixture.verify(input),
          readPage: async (input) => {
            if (lockObtainableDuringRead === null) {
              try {
                await database.transaction(scope, async (tx) => {
                  await tx.query(
                    `SELECT cursor FROM collector_poll_cursors
                       WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3
                         AND collector_version = 1 AND capability_id = $4
                       FOR UPDATE NOWAIT`,
                    [scope.organizationId, scope.projectId, probeCollectorId, capabilityId],
                  );
                });
                lockObtainableDuringRead = true;
              } catch {
                lockObtainableDuringRead = false;
              }
            }
            return fixture.readPage(input);
          },
        };
      },
    });

    expect(result).toMatchObject({ status: "DONE", emitted: 3, read: 3 });
    expect(lockObtainableDuringRead).toBe(true);
  });

  it("reports an explicit invalid credential and clears the current issue after a successful poll", async () => {
    const job = { id: randomUUID(), payload: { collectorId: credentialFailureCollectorId } } as unknown as StoredJob;
    const failed = await pollCollector(database, scope, job, {
      createAdapter: () => ({
        async verify() {
          throw new SourceAdapterError("SOURCE_CREDENTIAL_INVALID", "Synthetic secret rejection: bearer synthetic-secret.");
        },
        async readPage() {
          throw new Error("The source must reject credentials before reading records.");
        },
      }),
    });
    expect(failed).toMatchObject({ status: "UNKNOWN", reason: "SOURCE_CREDENTIAL_INVALID: Source credentials were rejected." });
    expect(JSON.stringify(failed)).not.toContain("synthetic-secret");

    const failedHealth = buildHealthResponse(await database.transaction(scope, getHealthSummary), []);
    expect(failedHealth.metrics).toMatchObject({
      currentInvalidSourceCredentials: 1,
      credentialValidity: "INVALID",
      currentCollectorPollFailures: 1,
    });
    expect(failedHealth.issues).toContainEqual(expect.objectContaining({
      id: "source-credentials-invalid",
      status: "INVALID",
    }));

    const audit = await database.transaction(scope, async (tx) => tx.query<{ errorCode: string | null; error: string | null }>(
      `SELECT details->>'errorCode' AS "errorCode", details->>'error' AS error
         FROM audit_log WHERE organization_id = $1 AND project_id = $2
          AND action = 'collector.poll' AND object_id = $3 ORDER BY occurred_at DESC LIMIT 1`,
      [scope.organizationId, scope.projectId, credentialFailureCollectorId],
    ));
    expect(audit.rows[0]).toMatchObject({ errorCode: "SOURCE_CREDENTIAL_INVALID" });
    expect(JSON.stringify(audit.rows[0])).not.toContain("synthetic-secret");

    const recovered = await pollCollector(database, scope, job);
    expect(recovered).toMatchObject({ status: "DONE", emitted: 1 });
    const recoveredHealth = buildHealthResponse(await database.transaction(scope, getHealthSummary), []);
    expect(recoveredHealth.metrics).toMatchObject({
      currentInvalidSourceCredentials: 0,
      credentialValidity: "UNKNOWN",
      currentCollectorPollFailures: 0,
    });
    expect(recoveredHealth.issues).not.toContainEqual(expect.objectContaining({ id: "source-credentials-invalid" }));
  });

  it("reclaims a leased collector poll and resumes committed pages after an OS process is killed", async () => {
    const childEnv = {
      ...process.env,
      MONITOR_POLL_CHILD_DATABASE_URL: scopedDatabaseUrl,
    };
    const args = [
      "--experimental-strip-types",
      "tests/monitor/source-poll-worker-child.ts",
      "block-after-first-page",
      processRestartJobId,
      JSON.stringify(scope),
    ];
    const interrupted = spawn(process.execPath, args, {
      cwd: process.cwd(), env: childEnv, stdio: ["ignore", "pipe", "pipe"],
    });
    let resumer: ReturnType<typeof spawn> | undefined;
    try {
      await waitForChildOutput(interrupted, "PAGE_BLOCKED");
      const interruptedExit = once(interrupted, "exit");
      interrupted.kill("SIGKILL");
      const [interruptedCode, interruptedSignal] = await interruptedExit as [number | null, NodeJS.Signals | null];
      expect(interruptedCode).toBeNull();
      expect(interruptedSignal).toBe("SIGKILL");

      const interruptedJob = await database.transaction(scope, async (tx) => tx.query<{
        status: string;
        attempts: number;
        leaseToken: string | null;
        leaseUntil: Date | string | null;
      }>(
        `SELECT status, attempts, lease_token AS "leaseToken", lease_until AS "leaseUntil"
           FROM jobs WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
        [scope.organizationId, scope.projectId, processRestartJobId],
      ));
      expect(interruptedJob.rows).toHaveLength(1);
      expect(interruptedJob.rows[0]).toMatchObject({
        status: "RUNNING",
        attempts: 1,
        leaseToken: expect.any(String),
        leaseUntil: expect.anything(),
      });

      const checkpoint = await database.transaction(scope, async (tx) => tx.query<{
        cursor: string | null;
        lastErrorCode: string | null;
        sourceEvents: number;
        evaluationJobs: number;
      }>(
        `SELECT state.cursor, state.last_error_code AS "lastErrorCode",
                (SELECT count(*)::integer FROM source_events
                  WHERE organization_id = $1 AND project_id = $2 AND source_id = $4::text
                    AND source_event_id LIKE 'process-crash-event-%') AS "sourceEvents",
                (SELECT count(*)::integer FROM jobs
                  WHERE organization_id = $1 AND project_id = $2 AND kind = 'source.event.evaluate'
                    AND payload->>'sourceId' = $4::text
                    AND payload->>'objectRef' LIKE 'process-crash-release-%') AS "evaluationJobs"
           FROM collector_poll_cursors state
          WHERE state.organization_id = $1 AND state.project_id = $2 AND state.collector_id = $3
            AND state.collector_version = 1 AND state.capability_id = $4::uuid`,
        [scope.organizationId, scope.projectId, processRestartCollectorId, capabilityId],
      ));
      expect(checkpoint.rows).toHaveLength(1);
      expect(checkpoint.rows[0]).toMatchObject({
        cursor: expect.any(String),
        lastErrorCode: null,
        sourceEvents: 25,
        evaluationJobs: 25,
      });

      const expiredLease = await database.transaction(scope, async (tx) => tx.query(
        `UPDATE jobs SET lease_until = now() - interval '1 second', updated_at = now()
          WHERE organization_id = $1 AND project_id = $2 AND id = $3
            AND status = 'RUNNING' AND attempts = 1`,
        [scope.organizationId, scope.projectId, processRestartJobId],
      ));
      expect(expiredLease.rowCount).toBe(1);

      resumer = spawn(process.execPath, [
        "--experimental-strip-types",
        "tests/monitor/source-poll-worker-child.ts",
        "resume",
        processRestartJobId,
        JSON.stringify(scope),
      ], { cwd: process.cwd(), env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
      const resumeOutput = await waitForChildOutput(resumer, "RESULT ");
      const resultLine = resumeOutput.split("\n").find((line) => line.startsWith("RESULT "));
      if (!resultLine) throw new Error(`Poll child did not return its result: ${resumeOutput}`);
      const result = JSON.parse(resultLine.slice("RESULT ".length)) as Record<string, unknown>;
      expect(result).toMatchObject({
        poll: { status: "DONE", emitted: 2, read: 2, pages: 1 },
        completed: true,
        attempts: 2,
      });
      const [resumeCode, resumeSignal] = await waitForChildExit(resumer);
      expect(resumeCode).toBe(0);
      expect(resumeSignal).toBeNull();

      const completed = await database.transaction(scope, async (tx) => tx.query<{
        cursor: string | null;
        lastErrorCode: string | null;
        lastSuccessAt: Date | string | null;
        sourceEvents: number;
        evaluationJobs: number;
        jobStatus: string;
        jobAttempts: number;
      }>(
        `SELECT state.cursor, state.last_error_code AS "lastErrorCode",
                state.last_success_at AS "lastSuccessAt",
                (SELECT count(*)::integer FROM source_events
                  WHERE organization_id = $1 AND project_id = $2 AND source_id = $4::text
                    AND source_event_id LIKE 'process-crash-event-%') AS "sourceEvents",
                (SELECT count(*)::integer FROM jobs
                  WHERE organization_id = $1 AND project_id = $2 AND kind = 'source.event.evaluate'
                    AND payload->>'sourceId' = $4::text
                    AND payload->>'objectRef' LIKE 'process-crash-release-%') AS "evaluationJobs",
                (SELECT status FROM jobs WHERE organization_id = $1 AND project_id = $2 AND id = $5) AS "jobStatus",
                (SELECT attempts FROM jobs WHERE organization_id = $1 AND project_id = $2 AND id = $5) AS "jobAttempts"
           FROM collector_poll_cursors state
          WHERE state.organization_id = $1 AND state.project_id = $2 AND state.collector_id = $3
            AND state.collector_version = 1 AND state.capability_id = $4::uuid`,
        [scope.organizationId, scope.projectId, processRestartCollectorId, capabilityId, processRestartJobId],
      ));
      expect(completed.rows).toHaveLength(1);
      expect(completed.rows[0]).toMatchObject({
        cursor: null,
        lastErrorCode: null,
        sourceEvents: 27,
        evaluationJobs: 27,
        jobStatus: "DONE",
        jobAttempts: 2,
      });
      expect(completed.rows[0]?.lastSuccessAt).toBeTruthy();
    } finally {
      if (interrupted.exitCode === null && interrupted.signalCode === null) await killChild(interrupted);
      if (resumer && resumer.exitCode === null && resumer.signalCode === null) await killChild(resumer);
    }
  }, 25_000);

  it("polls random synthetic user activity through the approved collector and deduplicates the same window", async () => {
    const simulatedCapabilityId = randomUUID();
    const simulatedUserId = "demo-alice";
    const simulatedCollector = await database.transaction(scope, async (tx) => {
      await upsertCapability(tx, {
        id: simulatedCapabilityId,
        name: "Simulated user activity",
        businessDomain: "user monitoring demo",
        objectType: "user_activity",
        sourceType: "DATA_SOURCE",
        sourceRef: `fixture://simulated-user/${simulatedUserId}`,
        scope: { userId: simulatedUserId },
        outputContract: {
          type: "object",
          properties: {
            userId: { type: "string" },
            eventType: { type: "string" },
            riskScore: { type: "integer" },
            synthetic: { type: "boolean" },
          },
          required: ["userId", "eventType", "riskScore", "synthetic"],
        },
        freshnessSeconds: 86_400,
        status: "ACTIVE",
      });
      const collector = await createCollectorWithVersion(tx, {
        id: randomUUID(),
        name: "Simulated user activity collector",
        sourceType: "DATA_SOURCE",
        content: {
          version: 1,
          cadenceSeconds: 86_400,
          definition: {
            capabilityId: simulatedCapabilityId,
            objectType: "user_activity",
            parameters: {},
          },
        },
      });
      const collectorId = String(collector.id);
      const approved = await reviewCollectorVersion(tx, {
        collectorId,
        version: 1,
        decision: "approve",
        comment: "Local synthetic source integration test.",
      });
      expect(approved).toBeTruthy();
      const activated = await setCollectorAction(tx, {
        collectorId,
        expectedCurrentVersion: 1,
        action: "activate",
      });
      expect(activated).toBeTruthy();

      const rule = await createRuleWithVersion(tx, {
        id: randomUUID(),
        name: "Simulated user risk rule",
        summary: "Routes synthetic user activity through the local monitor workflow.",
        content: {
          version: 1,
          definition: {
            capabilityId: simulatedCapabilityId,
            objectType: "user_activity",
            checks: [{
              id: "synthetic-user-activity",
              field: "riskScore",
              operator: "greater_or_equal",
              value: 0,
              outcome: "RISK",
              reason: "模拟用户活动进入本地风险处置流程。",
            }],
            defaultOutcome: "UNKNOWN",
          },
          severity: "HIGH",
        },
      });
      const ruleId = String(rule.id);
      const ruleApproved = await reviewRuleVersion(tx, {
        ruleId,
        version: 1,
        decision: "approve",
        comment: "Synthetic end-to-end workflow test.",
      });
      expect(ruleApproved).toBeTruthy();
      const ruleActivated = await setRuleAction(tx, {
        ruleId,
        expectedCurrentVersion: 1,
        action: "activate",
      });
      expect(ruleActivated).toBeTruthy();
      return collectorId;
    });

    const job = { id: randomUUID(), payload: { collectorId: simulatedCollector } } as unknown as StoredJob;
    const first = await pollCollector(database, scope, job);
    const second = await pollCollector(database, scope, job);
    expect(first).toMatchObject({ status: "DONE", emitted: 5, read: 5, pages: 1 });
    expect(second).toMatchObject({ status: "DONE", emitted: 0, read: 5, pages: 1 });

    const stored = await database.transaction(scope, async (tx) => tx.query<{
      events: number;
      syntheticEvents: number;
      users: number;
      riskScores: number;
      evaluationJobs: number;
    }>(
      `SELECT count(*)::integer AS events,
              count(*) FILTER (WHERE payload->>'synthetic' = 'true')::integer AS "syntheticEvents",
              count(DISTINCT payload->>'userId')::integer AS users,
              count(*) FILTER (WHERE (payload->>'riskScore')::integer BETWEEN 0 AND 100)::integer AS "riskScores",
              (SELECT count(*)::integer FROM jobs
                WHERE organization_id = $1 AND project_id = $2 AND kind = 'source.event.evaluate'
                  AND payload->>'sourceId' = $3) AS "evaluationJobs"
         FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_id = $3`,
      [scope.organizationId, scope.projectId, simulatedCapabilityId],
    ));
    expect(stored.rows[0]).toEqual({ events: 5, syntheticEvents: 5, users: 1, riskScores: 5, evaluationJobs: 5 });

    const sourceRows = await database.transaction(scope, async (tx) => tx.query<{
      id: string;
      objectRef: string;
    }>(
      `SELECT id, object_ref AS "objectRef" FROM source_events
        WHERE organization_id = $1 AND project_id = $2 AND source_id = $3
        ORDER BY object_ref`,
      [scope.organizationId, scope.projectId, simulatedCapabilityId],
    ));
    const results = [];
    for (const source of sourceRows.rows) {
      results.push(await evaluateSourceEvent(database, scope, {
        id: randomUUID(),
        payload: { sourceEventId: source.id, objectType: "user_activity", objectRef: source.objectRef },
      } as unknown as StoredJob));
    }
    expect(results).toHaveLength(5);
    expect(results.every((result) => result.status === "DONE"
      && Array.isArray(result.results)
      && result.results.length === 1
      && result.results[0]?.outcome === "RISK")).toBe(true);

    const pendingNotifications = await database.transaction(scope, async (tx) => tx.query<{ id: string }>(
      `SELECT id FROM notifications
        WHERE organization_id = $1 AND project_id = $2 AND channel = 'in-app' AND status = 'PENDING'
        ORDER BY created_at`,
      [scope.organizationId, scope.projectId],
    ));
    expect(pendingNotifications.rows).toHaveLength(5);
    for (const notification of pendingNotifications.rows) {
      await expect(deliverNotification(database, scope, {
        id: randomUUID(), payload: { notificationId: notification.id },
      } as unknown as StoredJob)).resolves.toMatchObject({ status: "DELIVERED" });
    }
    // The two calls reused a job. Replaying it must not attribute the first five alerts to the empty poll.
    await database.transaction(scope,async tx=>{
      const read=(mode:"collector"|"poll"|"source",id:string)=>inspect(tx,{mode,id,limit:10,offset:0});
      const history=await read("collector",simulatedCollector);
      const polls=history.sections.polls!;
      expect(polls.map(p=>p.emitted)).toEqual([0,5]);
      expect(polls[0]!.job_id).toBe(job.id);
      expect(polls[0]!.poll_id).not.toBe(polls[1]!.poll_id);
      expect((await read("poll",String(polls[0]!.id))).sections.sources).toBeUndefined();
      const report=await read("poll",String(polls[1]!.poll_id));
      for (const key of ["sources","evaluation","events","tickets","notifications"]) expect(report.sections[key]).toHaveLength(5);
      expect(report.sections.notifications!.every(row=>row.status==="DELIVERED")).toBe(true);
      expect((await read("source",sourceRows.rows[0]!.id)).sections.notifications).toHaveLength(1);
      expect(JSON.stringify(report)).not.toContain("riskScore");
    });
    const workflow = await database.transaction(scope, async (tx) => tx.query<{
      events: number;
      verdicts: number;
      evidence: number;
      tickets: number;
      deliveredNotifications: number;
    }>(
      `SELECT
         (SELECT count(*)::integer FROM monitor_events
           WHERE organization_id = $1 AND project_id = $2 AND source_event_id IN
             (SELECT id FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_id = $3)) AS events,
         (SELECT count(*)::integer FROM verdicts
           WHERE organization_id = $1 AND project_id = $2 AND event_id IN
             (SELECT id FROM monitor_events WHERE organization_id = $1 AND project_id = $2 AND source_event_id IN
               (SELECT id FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_id = $3))) AS verdicts,
         (SELECT count(*)::integer FROM evidence
           WHERE organization_id = $1 AND project_id = $2 AND event_id IN
             (SELECT id FROM monitor_events WHERE organization_id = $1 AND project_id = $2 AND source_event_id IN
               (SELECT id FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_id = $3))) AS evidence,
         (SELECT count(*)::integer FROM tickets
           WHERE organization_id = $1 AND project_id = $2 AND event_id IN
             (SELECT id FROM monitor_events WHERE organization_id = $1 AND project_id = $2 AND source_event_id IN
               (SELECT id FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_id = $3))) AS tickets,
         (SELECT count(*)::integer FROM notifications
           WHERE organization_id = $1 AND project_id = $2 AND channel = 'in-app' AND status = 'DELIVERED'
             AND ticket_id IN (SELECT id FROM tickets WHERE organization_id = $1 AND project_id = $2 AND event_id IN
               (SELECT id FROM monitor_events WHERE organization_id = $1 AND project_id = $2 AND source_event_id IN
                 (SELECT id FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_id = $3)))) AS "deliveredNotifications"`,
      [scope.organizationId, scope.projectId, simulatedCapabilityId],
    ));
    expect(workflow.rows[0]).toEqual({ events: 5, verdicts: 5, evidence: 5, tickets: 5, deliveredNotifications: 5 });
  });
});
