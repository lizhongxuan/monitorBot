// L1a check: what member A's upgraded rows (old-rows.sql + migration 101) give the readers L2/L3 use, as the app role.
//   FLYC_APP_URL=... node --experimental-strip-types tests/monitor/memory-live/l1a/upgrade-effects.mjs <out.json>
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { MonitorDatabase } from "../../../../server/monitor/store/database.ts";
import { ownerCard, briefPreferences, recall, forget } from "../../../../server/monitor/memory/owner-memory.ts";
import { answerSources } from "../../../../server/monitor/proxy-answer.ts";
import { acceptTask, ensureMainSession } from "../../../../server/monitor/tasks.ts";
const { Pool } = createRequire(import.meta.url)("pg");
const db = new MonitorDatabase(new Pool({ connectionString: process.env.FLYC_APP_URL, max: 2 }));
// argv[3]: the member to read (default fixture-admin).
const asA = work => db.transaction({ organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101",
  userId: process.argv[3] || "fixture-admin" }, work);
const chat = await asA(ensureMainSession);
const { task } = await asA(t => acceptTask(t, { requestId: randomUUID(), message: "合并两张表", sessionId: chat, title: "合并两张表" }, null));
const out = {
  ownerCard: (await asA(t => ownerCard(t, {}))).card,
  ownerCardProject: (await asA(t => ownerCard(t, { project: "甲项目" }))).card,
  brief: await asA(t => briefPreferences(t, "")),
  briefProject: await asA(t => briefPreferences(t, "甲项目")),
  recall: await asA(recall),
  proxySources: (await asA(t => answerSources(t, { taskId: task.id, revision: 1 }))).map(s => ({ kind: s.kind, label: s.label, text: s.text })),
  // forget() only reads when it finds several (ambiguous): nothing changes
  forgetName: await asA(t => forget(t, { topic: "称呼", quote: "忘掉我的称呼" })),
};
writeFileSync(process.argv[2], JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out, null, 1));
await db.close();
