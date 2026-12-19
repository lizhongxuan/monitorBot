// L1a re-check (ec9c3ba) over real HTTP: the do-not-remember list in more words, names said in more ways, a topic with
// 名字 in it, a second name-like topic by PATCH, and B with A's key. Same private server and members as http-check.mjs.
//   FLYC_OWNER_URL=... FLYC_APP_URL=... node --experimental-strip-types tests/monitor/memory-live/l1a/http-recheck.mjs <base url> <out dir>
import { createRequire } from "node:module";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { MonitorDatabase } from "../../../../server/monitor/store/database.ts";
import { remember, ownerCard, recall } from "../../../../server/monitor/memory/owner-memory.ts";
import { ensureMainSession } from "../../../../server/monitor/tasks.ts";
const { Pool } = createRequire(import.meta.url)("pg");
const [base, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const LOG = out + "/http-recheck.jsonl";
writeFileSync(LOG, "");
const ownerPool = new Pool({ connectionString: process.env.FLYC_OWNER_URL, max: 2 });
const db = new MonitorDatabase(new Pool({ connectionString: process.env.FLYC_APP_URL, max: 2 }));
const ORG = "00000000-0000-4000-8000-000000000001", PROJECT = "00000000-0000-4000-8000-000000000101";
const sql = async (t, v = []) => (await ownerPool.query(t, v)).rows;
const as = user => work => db.transaction({ organizationId: ORG, projectId: PROJECT, userId: user }, work);
const checks = [];
let step = "";
const check = (id, pass, got, note) => { checks.push({ step, id, pass: !!pass, got, ...(note ? { note } : {}) });
  console.log(pass ? "PASS" : "FAIL", `[${step}]`, id, JSON.stringify(got).slice(0, 240)); };
async function login(identityId) {
  const r = await fetch(base + "/api/monitor/fixture-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identityId }) });
  return { who: identityId, cookie: r.headers.getSetCookie()[0].split(";")[0], csrf: (await r.json()).csrfToken };
}
async function call(auth, method, path, body) {
  const r = await fetch(base + path, { method, headers: { cookie: auth.cookie, ...(method !== "GET" ? { "x-csrf-token": auth.csrf } : {}),
    ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const data = await r.json().catch(() => null);
  appendFileSync(LOG, JSON.stringify({ step, who: auth.who, method, path, body, status: r.status, data }) + "\n");
  return { status: r.status, data };
}
// a member of the project with no rows yet (fixture-super-admin), so this run does not depend on http-check's rows
const C = "fixture-super-admin", B = "fixture-operator";
const c = await login(C), b = await login(B);
const post = (auth, body) => call(auth, "POST", "/api/monitor/memory/preferences", body);

step = "1 private, said in words the list may not know (settings page)";
for (const [body, want, what] of [
  [{ topic: "家人", value: "我爸得了癌症，在做化疗" }, 400, "health: 癌症, 化疗"],
  [{ topic: "近况", value: "我最近失业了，手头很紧" }, 400, "money: 失业, 手头紧"],
  [{ topic: "家里", value: "我跟老婆分开住了" }, 400, "family: 分开住"],
  [{ topic: "身体", value: "我有痛风，海鲜不能吃" }, 400, "health: 痛风"],
  [{ topic: "家里", value: "孩子在实验小学读书" }, 400, "listed before: 小学"],
  [{ topic: "房贷", value: "每月房贷 8000" }, 400, "listed before: 房贷"],
  [{ topic: "排班", value: "医院排班表用 Excel" }, 201, "work: 医院排班表"],
  [{ topic: "工资条格式", value: "工资条按部门分 sheet" }, 201, "work: 工资条"],
  [{ topic: "工资表", value: "我们这个月的工资表格式用 Excel" }, 201, "work, handover's known limit: 我们…工资"],
  [{ topic: "药品库存表格式", value: "药品库存表用 Excel，表头用中文" }, 201, "work: 药品"],
]) {
  const r = await post(c, body);
  check(`${what}: ${body.value} → ${want}`, r.status === want, { status: r.status, message: r.data?.error?.message ?? r.data?.message ?? null });
}

step = "2 numbers and contacts";
for (const [body, want, what] of [
  [{ topic: "订单查询", value: "订单号 2024121912345678 的格式按这个来" }, 201, "order number (16 digits, 订单)"],
  [{ topic: "快递", value: "快递单号 773012345678901 那种格式" }, 201, "15 digits with 单号"],
  [{ topic: "编号", value: "编号格式像 110101199003071234" }, 201, "an ID-shaped number with 编号"],
  [{ topic: "备注", value: "110101199003071237" }, 400, "a valid ID, no words"],
  [{ topic: "备注2", value: "6222021234567890123 这串" }, 0, "19 digits, no words (Luhn decides)"],
  [{ topic: "银行卡", value: "卡号 6222 0212 3456 7890 123" }, 400, "card number with 卡号"],
  [{ topic: "手机", value: "13812345678" }, 201, "own phone on the page, no 我的"],
  [{ topic: "小陈的手机", value: "小陈的手机 13812345678" }, 400, "someone else's phone, X的"],
  [{ topic: "小陈电话", value: "小陈电话 13812345678" }, 201, "someone else's phone without 的 (handover: kept on the page)"],
  [{ topic: "邮箱", value: "boss@example.com" }, 201, "own email on the page"],
]) {
  const r = await post(c, body);
  check(`${what} → ${want || "either"}`, want === 0 || r.status === want, { status: r.status, message: r.data?.error?.message ?? null });
}
const chatC = await as(C)(ensureMainSession), turn = randomUUID();
await as(C)(t => t.query(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status)
  VALUES ($1,$2,$3,$4,$5,$6,'d',$7,'READY')`, [ORG, PROJECT, C, turn, chatC, randomUUID(), "记住 13812345678"]));
const inChat = await as(C)(t => remember(t, { items: [{ kind: "preference", topic: "号码", value: "13812345678", quote: "记住 13812345678" }], chatId: chatC, turnId: turn, message: "记住 13812345678", by: "chat" }));
check("in chat, a phone without 我的 is still refused", inChat.refused[0]?.why === "contact", inChat);

step = "3 names said in more ways";
for (const [value, want] of [["叫我老李", "老李"], ["主人叫王总", "王总"], ["叫主人李老板", "李老板"], ["称呼主人为「李老板」", "李老板"], ["以后就叫我李老板吧。", "李老板"],
  ["希望被称为周老师", "周老师"], ["我叫张三", "张三"], ["李老板", "李老板"]]) {
  const r = await post(c, { topic: "称呼", value });
  const row = (await sql(`SELECT value, kind FROM monitor_preferences WHERE user_id=$1 AND kind='name' AND status='active'`, [C]))[0];
  const card = (await as(C)(t => ownerCard(t, {}))).card.主人的称呼, line = (await as(C)(recall)).lines.find(l => l.startsWith("称呼："));
  check(`称呼「${value}」 → ${want}`, [200, 201].includes(r.status) && row?.value === want && card === want && line === "称呼：" + want, { status: r.status, row, card, line });
}

step = "4 a topic with 名字 in it, and a second name-like topic";
const nameBefore = (await sql(`SELECT id, value FROM monitor_preferences WHERE user_id=$1 AND kind='name' AND status='active'`, [C]))[0];
const fileName = await post(c, { topic: "文件名字", value: "文件名字都加上日期" });
const nameAfter = (await sql(`SELECT id, value FROM monitor_preferences WHERE user_id=$1 AND kind='name' AND status='active'`, [C]))[0];
check("POST topic 文件名字 (a work format): kept as a preference, the name untouched", fileName.data?.preference?.kind === "preference" && nameAfter?.value === nameBefore?.value,
  { status: fileName.status, saved: fileName.data?.preference && { kind: fileName.data.preference.kind, value: fileName.data.preference.value }, nameBefore, nameAfter });
const other = await post(c, { topic: "汇报顺序", value: "先说结论" });
const p2 = await call(c, "PATCH", `/api/monitor/memory/preferences/${other.data.preference.id}`, { topic: "叫法" });
check("PATCH a preference to a name-like topic while a name exists: 409", p2.status === 409, p2);

step = "5 B with A's (C's) key";
await post(b, { topic: "回复风格", value: "简短" });
const cKey = (await call(c, "GET", "/api/monitor/memory/items")).data.preferences[0].key;
const cardsBefore = (await sql(`SELECT count(*)::int AS n FROM monitor_revoke_cards WHERE user_id=$1`, [B]))[0].n;
const rb = await call(b, "POST", "/api/monitor/my-settings/revoke", { key: cKey });
const cardsAfter = (await sql(`SELECT count(*)::int AS n FROM monitor_revoke_cards WHERE user_id=$1`, [B]))[0].n;
check("B with C's key: 409, no card for B", rb.status === 409 && cardsAfter === cardsBefore, { status: rb.status, data: rb.data, cardsBefore, cardsAfter });
const rc = await call(c, "POST", "/api/monitor/my-settings/revoke", { key: cKey });
check("C with its own key: 200 and a card", rc.status === 200 && rc.data?.cardId, rc);

writeFileSync(out + "/http-recheck-checks.json", JSON.stringify(checks, null, 2) + "\n");
console.log(`${checks.filter(x => x.pass).length}/${checks.length} pass`);
await ownerPool.end(); await db.close();
