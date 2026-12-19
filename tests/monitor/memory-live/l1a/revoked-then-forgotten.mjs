// L1a check: an item that was once taken back and put back, then forgotten and cleaned up after 7 days. Where is its value?
//   FLYC_OWNER_URL=... FLYC_APP_URL=... node --experimental-strip-types tests/monitor/memory-live/l1a/revoked-then-forgotten.mjs <base url> <out.json>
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
const ORG = "00000000-0000-4000-8000-000000000001", PROJECT = "00000000-0000-4000-8000-000000000101", A = "fixture-admin";
const asA = work => db.transaction({ organizationId: ORG, projectId: PROJECT, userId: A }, work);
const log = [];
const r = await fetch(base + "/api/monitor/fixture-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identityId: A }) });
const auth = { cookie: r.headers.getSetCookie()[0].split(";")[0], csrf: (await r.json()).csrfToken };
const call = async (path, body) => { const x = await fetch(base + path, { method: "POST", headers: { cookie: auth.cookie, "x-csrf-token": auth.csrf, "content-type": "application/json" },
  body: JSON.stringify(body ?? {}) }); const data = await x.json().catch(() => null); log.push({ path, body, status: x.status, data }); return data; };
const VALUE = "表格列宽都调到 20", QUOTE = "以后表格列宽都调到 20";
const chatId = await asA(ensureMainSession), turnId = randomUUID();
await asA(t => t.query(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status)
  VALUES ($1,$2,$3,$4,$5,$6,'d',$7,'READY')`, [ORG, PROJECT, A, turnId, chatId, randomUUID(), QUOTE]));
const saved = (await asA(t => remember(t, { items: [{ kind: "preference", topic: "列宽", value: VALUE, quote: QUOTE }], chatId, turnId, message: QUOTE, by: "chat" }))).saved[0];
const card = await call("/api/monitor/my-settings/revoke", { key: saved.key });
const rv = await call(`/api/monitor/revoke-cards/${card.cardId}/revoke`, { key: saved.key });
await call(`/api/monitor/revocations/${rv.revocationId}/restore`, {});
await call(`/api/monitor/memory/items/${saved.id}/forget`, {});
const purged = await asA(t => purgeForgotten(t, new Date(Date.now() + 8 * 86_400_000)));
const q = async (s, v) => (await owner.query(s, v)).rows;
const out = {
  purged,
  row: await q(`SELECT id FROM monitor_preferences WHERE id=$1`, [saved.id]),
  valueIn: {
    audit_log: await q(`SELECT action, details FROM audit_log WHERE details::text LIKE $1`, ["%" + VALUE + "%"]),
    monitor_revocations: await q(`SELECT what, before_value, status FROM monitor_revocations WHERE (what||before_value::text||after_value::text) LIKE $1`, ["%" + VALUE + "%"]),
  },
  quoteIn: {
    audit_log: (await q(`SELECT count(*)::int AS n FROM audit_log WHERE details::text LIKE $1`, ["%" + QUOTE + "%"]))[0].n,
    monitor_revocations: (await q(`SELECT count(*)::int AS n FROM monitor_revocations WHERE (what||before_value::text||after_value::text) LIKE $1`, ["%" + QUOTE + "%"]))[0].n,
  },
  http: log,
};
writeFileSync(outFile, JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify({ purged: out.purged, rowLeft: out.row.length, valueInAudit: out.valueIn.audit_log.length, valueInRevocations: out.valueIn.monitor_revocations.length, quoteIn: out.quoteIn }));
await owner.end(); await db.close();
