// L1a re-check probes on the private server: an 18-digit ID with a right check digit and no words; a 记住 taken back
// and never put back, after the 7-day cleanup (handover: its value stays in the revocation); the purged revocation's 恢复.
//   FLYC_OWNER_URL=... FLYC_APP_URL=... node --experimental-strip-types tests/monitor/memory-live/l1a/recheck-probes.mjs <base url> <out.json>
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { MonitorDatabase } from "../../../../server/monitor/store/database.ts";
import { remember, purgeForgotten } from "../../../../server/monitor/memory/owner-memory.ts";
import { ensureMainSession } from "../../../../server/monitor/tasks.ts";
const { Pool } = createRequire(import.meta.url)("pg");
const [base, outFile] = process.argv.slice(2);
const owner = new Pool({ connectionString: process.env.FLYC_OWNER_URL, max: 1 });
const db = new MonitorDatabase(new Pool({ connectionString: process.env.FLYC_APP_URL, max: 2 }));
const ORG = "00000000-0000-4000-8000-000000000001", PROJECT = "00000000-0000-4000-8000-000000000101", U = "fixture-super-admin";
const asU = work => db.transaction({ organizationId: ORG, projectId: PROJECT, userId: U }, work);
const q = async (s, v) => (await owner.query(s, v)).rows;
const log = [];
const r0 = await fetch(base + "/api/monitor/fixture-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identityId: U }) });
const auth = { cookie: r0.headers.getSetCookie()[0].split(";")[0], csrf: (await r0.json()).csrfToken };
const call = async (path, body) => { const x = await fetch(base + path, { method: "POST", headers: { cookie: auth.cookie, "x-csrf-token": auth.csrf, "content-type": "application/json" },
  body: JSON.stringify(body ?? {}) }); const data = await x.json().catch(() => null); log.push({ path, body, status: x.status, data }); return { status: x.status, data }; };
const out = {};
// 110101199003071233: check digit 3 is right for the first 17 digits (weights 7,9,10,5,8,4,2,1,6,3,7,9,10,5,8,4,2; sum 174, 174 % 11 = 9 → '3')
out.validIdNoWords = (await call("/api/monitor/memory/preferences", { topic: "备注3", value: "110101199003071233" })).status;
out.validIdInOrder = (await call("/api/monitor/memory/preferences", { topic: "备注4", value: "订单 110101199003071233" })).status;
// 记住 → 撤回 (never put back) → +8 days cleanup
const VALUE = "周报都用蓝色标题", QUOTE = "以后周报都用蓝色标题";
const chatId = await asU(ensureMainSession), turnId = randomUUID();
await asU(t => t.query(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status)
  VALUES ($1,$2,$3,$4,$5,$6,'d',$7,'READY')`, [ORG, PROJECT, U, turnId, chatId, randomUUID(), QUOTE]));
const saved = (await asU(t => remember(t, { items: [{ kind: "preference", topic: "周报标题", value: VALUE, quote: QUOTE }], chatId, turnId, message: QUOTE, by: "chat" }))).saved[0];
const card = await call("/api/monitor/my-settings/revoke", { key: saved.key });
const rv = await call(`/api/monitor/revoke-cards/${card.data.cardId}/revoke`, { key: saved.key });
out.purged = await asU(t => purgeForgotten(t, new Date(Date.now() + 8 * 86_400_000)));
out.revokedNeverRestored = {
  row: (await q(`SELECT id FROM monitor_preferences WHERE id=$1`, [saved.id])).length,
  revocation: await q(`SELECT what, before_value, after_value, status FROM monitor_revocations WHERE id=$1`, [rv.data.revocationId]),
  auditWithValue: (await q(`SELECT count(*)::int AS n FROM audit_log WHERE details::text LIKE $1`, ["%" + VALUE + "%"]))[0].n,
};
// the earlier run's purged revocation (revoked-then-forgotten.mjs): 恢复 is 409
const purgedRev = (await q(`SELECT id::text, what, before_value, after_value FROM monitor_revocations WHERE after_value ? 'purged' LIMIT 1`))[0];
out.purgedRevocation = purgedRev;
out.restorePurged = purgedRev ? (await call(`/api/monitor/revocations/${purgedRev.id}/restore`, {})) : null;
out.http = log;
writeFileSync(outFile, JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify({ ...out, http: undefined }, null, 1));
await owner.end(); await db.close();
