import { Pool } from "pg";

import { pollCollector } from "../../server/worker.ts";
import { FixtureSourceAdapter, type FixtureSourceAdapterOptions } from "../../server/monitor/adapters/source/fixture.ts";
import type { SourceAdapter } from "../../server/monitor/adapters/source/contract.ts";
import { MonitorDatabase } from "../../server/monitor/store/database.ts";
import type { StoreScope } from "../../server/monitor/store/types.ts";
import { claimJobs, completeJob } from "../../server/monitor/store/repositories.ts";

const [mode, jobId, serializedScope] = process.argv.slice(2);
const connectionString = process.env.MONITOR_POLL_CHILD_DATABASE_URL;

if (!connectionString || !jobId || !serializedScope
  || !["block-after-first-page", "resume"].includes(mode ?? "")) {
  throw new Error("Poll child requires a database URL, mode, job ID, and scope.");
}

const scope = JSON.parse(serializedScope) as StoreScope;
const pool = new Pool({ connectionString, max: 1, application_name: `monitorbot-poll-child-${process.pid}` });
const database = new MonitorDatabase(pool);

try {
  const [job] = await database.transaction(scope, (tx) => claimJobs(tx, {
    workerId: `monitorbot-poll-child:${process.pid}`,
    limit: 1,
    leaseMs: 30_000,
    kinds: ["collector.poll"],
  }));
  if (!job || job.id !== jobId || !job.lease_token) {
    throw new Error(`Poll child did not claim the expected collector job ${jobId}.`);
  }

  const result = await pollCollector(database, scope, job, {
    createAdapter: (options: FixtureSourceAdapterOptions): SourceAdapter => {
      const fixture = new FixtureSourceAdapter(options);
      return {
        verify: (input) => fixture.verify(input),
        readPage: async (input) => {
          if (mode === "block-after-first-page" && input.cursor !== null) {
            process.stdout.write("PAGE_BLOCKED\n");
            await new Promise<never>(() => {});
          }
          return fixture.readPage(input);
        },
      };
    },
  });
  const completed = await database.transaction(scope, (tx) => completeJob(tx, {
    jobId: job.id,
    leaseToken: job.lease_token!,
    result,
  }));
  if (!completed) throw new Error("Poll child lost the collector job lease before completion.");
  process.stdout.write(`RESULT ${JSON.stringify({ poll: result, completed, attempts: job.attempts })}\n`);
} finally {
  await database.close();
}
