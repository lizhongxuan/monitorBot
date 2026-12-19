// L1a second re-check: a planner item tagged sensitive (MemoryItem.sensitive) is refused even when no word in it is on
// the private list; an unknown tag is invalid; untagged, the same words are kept. Calls remember() on the real database.
//   FLYC_OWNER_URL=... FLYC_APP_URL=... node --experimental-strip-types tests/monitor/memory-live/l1a/sensitive-tag.mjs <out.json>
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { MonitorDatabase } from "../../../../server/monitor/store/database.ts";
import { remember } from "../../../../server/monitor/memory/owner-memory.ts";
import { ensureMainSession } from "../../../../server/monitor/tasks.ts";
const { Pool } = createRequire(import.meta.url)("pg");
const [outFile] = process.argv.slice(2);
const owner = new Pool({ connectionString: process.env.FLYC_OWNER_URL, max: 1 });
const db = new MonitorDatabase(new Pool({ connectionString: process.env.FLYC_APP_URL, max: 2 }));
const ORG = "00000000-0000-4000-8000-000000000001", PROJECT = "00000000-0000-4000-8000-000000000101", U = "fixture-viewer";
const asU = work => db.transaction({ organizationId: ORG, projectId: PROJECT, userId: U }, work);
const chatId = await asU(ensureMainSession);
const cases = [
  // [topic, value, quote, sensitive, want]
  ["周三安排", "周三下午不排会", "以后周三下午不排会", "健康", "private"],
  ["接送", "每天五点前结束", "以后每天五点前结束", "家庭", "private"],
  ["年底", "年底前不买大件", "记住年底前不买大件", "钱", "private"],
  ["周四安排", "周四下午不排会", "以后周四下午不排会", "其他", "invalid"],
  ["周五安排", "周五下午不排会", "以后周五下午不排会", undefined, "saved"],
];
const rows = [];
for (const [topic, value, quote, sensitive, want] of cases) {
  const turnId = randomUUID();
  await asU(t => t.query(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status)
    VALUES ($1,$2,$3,$4,$5,$6,'d',$7,'READY')`, [ORG, PROJECT, U, turnId, chatId, randomUUID(), quote]));
  const item = { kind: "preference", topic, value, quote, ...(sensitive ? { sensitive } : {}) };
  const r = await asU(t => remember(t, { items: [item], chatId, turnId, message: quote, by: "chat" }));
  const got = r.saved.length ? "saved" : r.refused[0]?.why;
  const inDb = (await owner.query(`SELECT count(*)::int AS n FROM monitor_preferences WHERE user_id=$1 AND topic=$2`, [U, topic])).rows[0].n;
  const pass = got === want && inDb === (want === "saved" ? 1 : 0);
  rows.push({ item, want, got, line: r.refused[0]?.line, inDb, pass });
  console.log(pass ? "PASS" : "FAIL", JSON.stringify(item), "want", want, "got", got, "line", r.refused[0]?.line ?? "", "rows", inDb);
}
writeFileSync(outFile, JSON.stringify(rows, null, 2) + "\n");
await owner.end();
process.exit(0);
