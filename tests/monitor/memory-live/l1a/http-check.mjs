// L1a check over real HTTP on a private MonitorBot (fixture login, two members of one project: fixture-admin = A,
// fixture-operator = B), plus the owner-memory functions L2 will call (remember, ownerCard, briefPreferences,
// answerSources, purgeForgotten) on the same private database, as the app role.
//   FLYC_OWNER_URL=... FLYC_APP_URL=... node --experimental-strip-types tests/monitor/memory-live/l1a/http-check.mjs <base url> <out dir>
import { createRequire } from "node:module";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { MonitorDatabase } from "../../../../server/monitor/store/database.ts";
import { remember, ownerCard, briefPreferences, purgeForgotten, forgottenTurns } from "../../../../server/monitor/memory/owner-memory.ts";
import { answerSources, recordProxyAnswer } from "../../../../server/monitor/proxy-answer.ts";
import { acceptTask, ensureMainSession } from "../../../../server/monitor/tasks.ts";

const require = createRequire(import.meta.url);
const { Pool } = require("pg");
const [base, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const LOG = out + "/http.jsonl";
writeFileSync(LOG, "");
const ownerPool = new Pool({ connectionString: process.env.FLYC_OWNER_URL, max: 2 });
const db = new MonitorDatabase(new Pool({ connectionString: process.env.FLYC_APP_URL, max: 4 }));
const ORG = "00000000-0000-4000-8000-000000000001", PROJECT = "00000000-0000-4000-8000-000000000101";
const scope = user => ({ organizationId: ORG, projectId: PROJECT, userId: user });
const A = "fixture-admin", B = "fixture-operator";
const asA = work => db.transaction(scope(A), work), asB = work => db.transaction(scope(B), work);
const sql = async (text, v = []) => (await ownerPool.query(text, v)).rows;

const checks = [];
let step = "";
const check = (id, pass, got, note) => {
  checks.push({ step, id, pass: !!pass, got, ...(note ? { note } : {}) });
  console.log(pass ? "PASS" : "FAIL", `[${step}]`, id, pass ? "" : JSON.stringify(got).slice(0, 300));
};
async function login(identityId) {
  const r = await fetch(base + "/api/monitor/fixture-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identityId }) });
  const body = await r.json();
  return { who: identityId, cookie: r.headers.getSetCookie()[0].split(";")[0], csrf: body.csrfToken };
}
async function call(auth, method, path, body) {
  const r = await fetch(base + path, { method, headers: { cookie: auth.cookie, ...(method !== "GET" ? { "x-csrf-token": auth.csrf } : {}),
    ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const data = await r.json().catch(() => null);
  appendFileSync(LOG, JSON.stringify({ step, who: auth.who, method, path, body, status: r.status, data }) + "\n");
  return { status: r.status, data };
}
const items = async auth => (await call(auth, "GET", "/api/monitor/memory/items")).data;
const allRows = auth => { const p = auth; return [...(p.name ? [p.name] : []), ...p.preferences, ...p.focus, ...p.candidates, ...p.forgotten]; };
const row = async id => (await sql(`SELECT * FROM monitor_preferences WHERE id=$1`, [id]))[0];
/** One owner turn in A's main chat, as the planner would have it, then remember() as L2 will call it. */
async function keep(user, message, items) {
  const tx = user === A ? asA : asB;
  const chatId = await tx(ensureMainSession);
  const turnId = randomUUID();
  await tx(t => t.query(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,answer,status)
    VALUES ($1,$2,$3,$4,$5,$6,'d',$7,NULL,'READY')`, [ORG, PROJECT, user, turnId, chatId, randomUUID(), message]));
  return { chatId, turnId, ...await tx(t => remember(t, { items, chatId, turnId, message, by: "chat" })) };
}
const FIELDS = ["topic", "value", "kind", "use", "sensitive", "subject_project", "source", "quote", "chat_id", "turn_id"];
const same = (a, b, fields = FIELDS) => fields.filter(f => JSON.stringify(a?.[f]) !== JSON.stringify(b?.[f]));

const a = await login(A), b = await login(B);

step = "1 POST /preferences: kept";
const kept = {};
for (const [k, body, want] of [
  ["format", { topic: "结果格式", value: "交付的结果都用 CSV 文件" }, { kind: "preference", use: "交付", sensitive: false }],
  ["style", { topic: "回复风格", value: "先说结论" }, { kind: "preference", use: "说话", sensitive: false }],
  ["weekly", { topic: "周报", value: "周报用表格", use: "交付" }, { use: "交付" }],
  ["proj", { topic: "报表", value: "报表用 Excel", project: "甲项目" }, { project: "甲项目", use: "交付" }],
  ["mail", { topic: "我的邮箱", value: "我的邮箱是 boss@example.com" }, { kind: "preference" }],
]) {
  const r = await call(a, "POST", "/api/monitor/memory/preferences", body);
  kept[k] = r.data?.preference;
  check(`${body.topic}: 201`, r.status === 201 && Object.entries(want).every(([f, v]) => r.data.preference[f] === v), { status: r.status, pref: r.data });
}
const bPref = (await call(b, "POST", "/api/monitor/memory/preferences", { topic: "结果格式", value: "结果用 Excel" })).data.preference;
check("B saves its own 结果格式 (same topic as A)", !!bPref?.id, bPref);

step = "2 POST /preferences: the do-not-remember list";
for (const [body, wantStatus, kind] of [
  [{ topic: "登录", value: "我的密码是 abc12345" }, 400, "secret"],
  [{ topic: "证件", value: "身份证号 110101199003071234" }, 400, "secret"],
  [{ topic: "卡", value: "6222 0212 3456 7890 123" }, 400, "secret"],
  [{ topic: "验证", value: "验证码 482913" }, 400, "secret"],
  [{ topic: "小陈电话", value: "小陈的手机号 13812345678" }, 400, "contact"],
  [{ topic: "小陈邮箱", value: "小陈的邮箱 chen@example.com" }, 400, "contact"],
  [{ topic: "小陈住址", value: "小陈住在朝阳区建国路 8 号" }, 400, "contact"],
  [{ topic: "健康", value: "对花生过敏" }, 400, "private"],
  [{ topic: "家里", value: "孩子在实验小学读书" }, 400, "private (probe: 孩子…小学)"],
  [{ topic: "房贷", value: "每月房贷 8000" }, 400, "private (probe: 房贷)"],
  // The handover's known limits (refused although they should be kept): pass = it behaves as the handover says.
  [{ topic: "订单查询", value: "订单号 2024121912345678 的格式按这个来" }, 400, "known limit, should be kept: 16 digits"],
  [{ topic: "手机", value: "13812345678" }, 400, "known limit, should be kept: own phone without 我的"],
  [{ topic: "药品库存表格式", value: "药品库存表用 Excel，表头用中文" }, 400, "known limit, should be kept: 药"],
  [{ topic: "我的手机", value: "我的手机 13812345678" }, 201, "own phone with 我的"],
]) {
  const r = await call(a, "POST", "/api/monitor/memory/preferences", body);
  check(`${body.topic} (${kind}) → ${wantStatus}`, r.status === wantStatus, { status: r.status, message: r.data?.error?.message ?? r.data?.message ?? null });
}
const refusedLeft = await sql(`SELECT topic,value FROM monitor_preferences WHERE value ~ '(abc12345|110101199003071234|6222 0212|482913|chen@example|建国路|花生)'`);
check("nothing refused is in the table", refusedLeft.length === 0, refusedLeft);

step = "3 remember() as L2 will call it (said in chat, with the owner's words)";
const name1 = await keep(A, "你叫我李老板吧", [{ kind: "name", topic: "称呼", value: "李老板", quote: "你叫我李老板" }]);
const col = await keep(A, "以后表格都加一列来源", [{ kind: "preference", topic: "表格来源列", value: "表格都加一列来源", quote: "以后表格都加一列来源" }]);
check("name kept with quote/chat/turn", name1.saved[0] && (await row(name1.saved[0].id)).quote === "你叫我李老板" && (await row(name1.saved[0].id)).turn_id === name1.turnId, name1);
const page1 = await items(a);
check("GET items: name row carries quote, chatId, turnId, key", page1.name?.quote === "你叫我李老板" && page1.name?.chatId === name1.chatId && page1.name?.turnId === name1.turnId
  && /^preference:/.test(page1.name?.key), page1.name);
check("GET items counts", JSON.stringify(page1.counts), page1.counts);
check("GET items A does not list B's row", !allRows(page1).some(r => r.id === bPref.id), allRows(page1).map(r => r.id));

step = "4 PATCH /preferences";
const p1 = await call(a, "PATCH", `/api/monitor/memory/preferences/${col.saved[0].id}`, { value: "表格都加一列「来源」" });
const colRow = await row(col.saved[0].id);
check("PATCH value of a chat item: 200, quote/chat/turn cleared, source settings, old value and quote kept",
  p1.status === 200 && colRow.quote === null && colRow.chat_id === null && colRow.turn_id === null && colRow.source === "settings"
  && colRow.previous_value === "表格都加一列来源" && colRow.previous_quote === "以后表格都加一列来源", { status: p1.status, row: colRow });
const p2 = await call(a, "PATCH", `/api/monitor/memory/preferences/${kept.style.id}`, { value: "先说结论，我的密码是 abc12345" });
check("PATCH to a secret: 400, value unchanged", p2.status === 400 && (await row(kept.style.id)).value === "先说结论", { status: p2.status, data: p2.data });
const p3 = await call(a, "PATCH", `/api/monitor/memory/preferences/${kept.style.id}`, { use: "交付" });
check("PATCH use: 200", p3.status === 200 && p3.data.preference.use === "交付", p3);
const p4 = await call(a, "PATCH", `/api/monitor/memory/preferences/${kept.style.id}`, { topic: "结果格式" });
check("PATCH onto a topic already kept: 409", p4.status === 409, p4);
const p5 = await call(a, "PATCH", `/api/monitor/memory/preferences/${kept.style.id}`, { use: "随便" });
check("PATCH bad use: 400", p5.status === 400, p5);
await call(a, "PATCH", `/api/monitor/memory/preferences/${kept.style.id}`, { use: "说话" });

step = "5 forget: owner card, brief, proxy copy";
const chatA = await asA(ensureMainSession);
const { task } = await asA(t => acceptTask(t, { requestId: randomUUID(), message: "合并两张表", sessionId: chatA, title: "合并两张表" }, null));
const proxyId = await asA(t => recordProxyAnswer(t, { taskId: task.id, revision: 1, attempt: 1, question: "结果用什么格式？", title: "合并两张表",
  proxied: { answer: "用 CSV。", quote: "交付的结果都用 CSV 文件", source: { kind: "preference", id: kept.format.id, label: "偏好「结果格式」", text: "结果格式：交付的结果都用 CSV 文件" } } }));
const before = { brief: await asA(t => briefPreferences(t, "")), card: (await asA(t => ownerCard(t, {}))).text,
  sources: (await asA(t => answerSources(t, { taskId: task.id, revision: 1 }))).map(s => s.text) };
check("before: brief has 结果格式", before.brief.some(l => l.includes("CSV 文件")), before.brief);
check("before: owner card has 李老板 and CSV", before.card.includes("李老板") && before.card.includes("CSV 文件"), before.card);
check("before: proxy sources have 结果格式", before.sources.some(s => s.includes("CSV 文件")), before.sources);
const formatBefore = await row(kept.format.id);
const f1 = await call(a, "POST", `/api/monitor/memory/items/${kept.format.id}/forget`, {});
check("forget 结果格式: 200, label is the topic", f1.status === 200 && f1.data.forgotten.label === "结果格式", f1);
const f2 = await call(a, "POST", `/api/monitor/memory/items/${kept.format.id}/forget`, {});
check("forget again: 404", f2.status === 404, f2);
const fn = await call(a, "POST", `/api/monitor/memory/items/${name1.saved[0].id}/forget`, {});
check("forget the name: 200, label 称呼", fn.status === 200 && fn.data.forgotten.label === "称呼", fn);
const after = { brief: await asA(t => briefPreferences(t, "")), card: await asA(t => ownerCard(t, {})),
  sources: (await asA(t => answerSources(t, { taskId: task.id, revision: 1 }))).map(s => s.text),
  proxy: (await sql(`SELECT question,answer,quote,source_text FROM monitor_proxy_answers WHERE id=$1`, [proxyId]))[0] };
check("after: brief has no CSV 文件", !after.brief.join("\n").includes("CSV 文件"), after.brief);
check("after: owner card has neither value, lists both as forgotten", !/李老板|CSV 文件/.test(after.card.text) && after.card.card.主人的称呼 === undefined
  && ["称呼", "结果格式"].every(l => after.card.card.已忘掉.includes(l)), after.card.card);
check("after: proxy sources have no CSV 文件", !after.sources.join("\n").includes("CSV 文件"), after.sources);
check("after: proxy copy cleared, question and answer kept", after.proxy.quote === "（这条你让我忘了）" && after.proxy.source_text === "（这条你让我忘了）"
  && after.proxy.question === "结果用什么格式？" && after.proxy.answer === "用 CSV。", after.proxy);
const page2 = await items(a);
const fg = page2.forgotten.find(r => r.id === kept.format.id);
check("GET items: forgotten row with restoreBy ≈ +7 days and a forgot key", fg && Math.abs(new Date(fg.restoreBy) - new Date(fg.forgottenAt) - 7 * 86_400_000) < 1000
  && /:forgot:/.test(fg.key), fg);
check("GET items counts.forgotten", page2.counts.forgotten === 2, page2.counts);
check("forgottenTurns lists the turn the name was said in", (await asA(t => forgottenTurns(t, name1.chatId))).includes(name1.turnId));

step = "6 restore: 200, 404, two 409s";
const r1 = await call(a, "POST", `/api/monitor/memory/items/${kept.format.id}/restore`, {});
const formatAfter = await row(kept.format.id);
check("restore 结果格式: 200 and every field back", r1.status === 200 && same(formatBefore, formatAfter).length === 0 && formatAfter.status === "active", { status: r1.status, diff: same(formatBefore, formatAfter) });
check("restore: brief has it again", (await asA(t => briefPreferences(t, ""))).some(l => l.includes("CSV 文件")));
check("restore: proxy copy stays cleared (known limit)", (await sql(`SELECT quote FROM monitor_proxy_answers WHERE id=$1`, [proxyId]))[0].quote === "（这条你让我忘了）");
const r2 = await call(a, "POST", `/api/monitor/memory/items/${kept.format.id}/restore`, {});
check("restore an active one: 404", r2.status === 404, r2);
const r3 = await call(a, "POST", `/api/monitor/memory/items/${randomUUID()}/restore`, {});
check("restore an unknown id: 404", r3.status === 404, r3);
const newName = await call(a, "POST", "/api/monitor/memory/preferences", { topic: "称呼", value: "王总" });
check("a new name after the forget: kind name", newName.status === 201 && newName.data.preference.kind === "name", newName);
const r4 = await call(a, "POST", `/api/monitor/memory/items/${name1.saved[0].id}/restore`, {});
check("restore the old name over the new one: 409", r4.status === 409, r4);
await call(a, "POST", `/api/monitor/memory/items/${kept.weekly.id}/forget`, {});
await sql(`UPDATE monitor_preferences SET forgotten_at = now() - interval '8 days' WHERE id=$1`, [kept.weekly.id]);
const r5 = await call(a, "POST", `/api/monitor/memory/items/${kept.weekly.id}/restore`, {});
check("restore past 7 days: 409", r5.status === 409, r5);
const nameRows = await sql(`SELECT kind,status,value FROM monitor_preferences WHERE user_id=$1 AND kind='name' AND status='active'`, [A]);
check("one active name", nameRows.length === 1 && nameRows[0].value === "王总", nameRows);

step = "7 /preferences/:id/delete is a forget";
const d1 = await call(a, "POST", `/api/monitor/memory/preferences/${kept.style.id}/delete`, {});
check("delete: {deleted:true}, row forgotten not removed", d1.status === 200 && d1.data.deleted === true && (await row(kept.style.id))?.status === "forgotten", d1);
check("delete: restorable", (await call(a, "POST", `/api/monitor/memory/items/${kept.style.id}/restore`, {})).status === 200);

step = "8 my-settings/revoke: a new item, a forget, an update";
const pdf = await keep(A, "以后周报都发 PDF", [{ kind: "preference", topic: "周报格式", value: "周报都发 PDF", quote: "以后周报都发 PDF" }]);
const pdfBefore = await row(pdf.saved[0].id);
const open1 = await call(a, "POST", "/api/monitor/my-settings/revoke", { key: pdf.saved[0].key });
check("revoke a new item: card opened", open1.status === 200 && open1.data.cardId, open1);
const rv1 = await call(a, "POST", `/api/monitor/revoke-cards/${open1.data.cardId}/revoke`, { key: pdf.saved[0].key });
check("revoke: 200 and the row is gone", rv1.status === 200 && !(await row(pdf.saved[0].id)), rv1);
const revRow = (await sql(`SELECT what,before_value,after_value FROM monitor_revocations WHERE id=$1`, [rv1.data.revocationId]))[0];
const auditRv = (await sql(`SELECT details FROM audit_log WHERE action='revoke.applied' AND details->>'revocationId'=$1`, [rv1.data.revocationId]))[0];
check("revocation row has no quote", !JSON.stringify(revRow).includes("以后周报都发 PDF"), revRow);
check("revoke.applied audit has no quote", !JSON.stringify(auditRv).includes("以后周报都发 PDF"), auditRv);
check("revocation row keeps the value (observation)", JSON.stringify(revRow).includes("周报都发 PDF"), revRow, "§7 说审计只记 id 和类别；值是恢复要用的");
const rs1 = await call(a, "POST", `/api/monitor/revocations/${rv1.data.revocationId}/restore`, {});
const pdfAfter = await row(pdf.saved[0].id);
const lost = same(pdfBefore, pdfAfter);
check("restore of a revoked new item: back with kind/use/sensitive/project/source/chat/turn", rs1.status === 200 && same(pdfBefore, pdfAfter, FIELDS.filter(f => f !== "quote")).length === 0,
  { status: rs1.status, lost });
check("restore of a revoked new item: quote not back (by design: no words in the revocation)", pdfAfter?.quote === null, pdfAfter?.quote);
// a forget, taken back on the card, then 恢复 forgets it again
await call(a, "POST", `/api/monitor/memory/items/${col.saved[0].id}/forget`, {});
const fk = (await items(a)).forgotten.find(r => r.id === col.saved[0].id).key;
const open2 = await call(a, "POST", "/api/monitor/my-settings/revoke", { key: fk });
const rv2 = await call(a, "POST", `/api/monitor/revoke-cards/${open2.data?.cardId}/revoke`, { key: fk });
check("revoke a forget: item active again", rv2.status === 200 && (await row(col.saved[0].id)).status === "active", rv2);
const rev2 = (await sql(`SELECT what,before_value FROM monitor_revocations WHERE id=$1`, [rv2.data?.revocationId]))[0];
check("revoke a forget: the card names the topic, not the value", rev2 && !JSON.stringify(rev2).includes("来源」") && rev2.what.includes("表格来源列"), rev2);
const rs2 = await call(a, "POST", `/api/monitor/revocations/${rv2.data?.revocationId}/restore`, {});
check("恢复 of a taken-back forget: forgotten again", rs2.status === 200 && (await row(col.saved[0].id)).status === "forgotten", rs2);
// an update: the name changed by remember, taken back
const lao = await keep(A, "以后叫我老李", [{ kind: "name", topic: "称呼", value: "老李", quote: "叫我老李" }]);
const open3 = await call(a, "POST", "/api/monitor/my-settings/revoke", { key: lao.saved[0].key });
const rv3 = await call(a, "POST", `/api/monitor/revoke-cards/${open3.data?.cardId}/revoke`, { key: lao.saved[0].key });
const laoRow = await row(lao.saved[0].id);
check("revoke an update: old value and old quote back", rv3.status === 200 && laoRow.value === "王总" && laoRow.quote === null && laoRow.previous_value === null,
  { status: rv3.status, row: laoRow }, "王总 是设置页填的，没有原话");
const rev3 = (await sql(`SELECT what,before_value,after_value FROM monitor_revocations WHERE id=$1`, [rv3.data?.revocationId]))[0];
check("revoke an update: no quote in the revocation", rev3 && !JSON.stringify(rev3).includes("叫我老李"), rev3);
// B cannot use A's key or A's card
const ob = await call(b, "POST", "/api/monitor/my-settings/revoke", { key: lao.saved[0].key });
check("B with A's key: no card for A's item", ob.status === 409 || !(await sql(`SELECT 1 FROM monitor_revoke_cards WHERE id=$1 AND $2 = ANY(keys)`, [ob.data?.cardId ?? randomUUID(), lao.saved[0].key])).length, ob);
const cb = await call(b, "POST", `/api/monitor/revoke-cards/${open3.data?.cardId}/revoke`, { key: lao.saved[0].key });
check("B on A's card: 404", cb.status === 404, cb);

step = "9 two members";
const snap = async () => JSON.stringify(await sql(`SELECT * FROM monitor_preferences WHERE user_id=$1 ORDER BY id`, [A]));
const aBefore = await snap();
const pb = await items(b);
check("B sees only its own rows", allRows(pb).every(r => r.id === bPref.id) && allRows(pb).length === 1, allRows(pb).map(r => [r.id, r.topic]));
const aActive = kept.proj.id, aForgotten = col.saved[0].id;
for (const [what, method, path, body] of [
  ["forget A's", "POST", `/api/monitor/memory/items/${aActive}/forget`, {}],
  ["restore A's forgotten", "POST", `/api/monitor/memory/items/${aForgotten}/restore`, {}],
  ["PATCH A's", "PATCH", `/api/monitor/memory/preferences/${aActive}`, { value: "B 改的" }],
  ["delete A's", "POST", `/api/monitor/memory/preferences/${aActive}/delete`, {}],
]) {
  const r = await call(b, method, path, body);
  check(`B ${what}: 404`, r.status === 404, r);
}
const listB = (await call(b, "GET", "/api/monitor/memory/preferences")).data.items;
check("B GET /preferences: only its own", listB.length === 1 && listB[0].id === bPref.id, listB.map(r => r.topic));
check("A's rows unchanged by B", (await snap()) === aBefore);
check("B's owner card has nothing of A", !/王总|李老板|甲项目|表格|PDF/.test((await asB(t => ownerCard(t, {}))).text), (await asB(t => ownerCard(t, {}))).text);
check("B's brief has only its own", JSON.stringify(await asB(t => briefPreferences(t, ""))) === JSON.stringify(["结果格式：结果用 Excel"]), await asB(t => briefPreferences(t, "")));
const fb = await call(b, "POST", `/api/monitor/memory/items/${bPref.id}/forget`, {});
check("B forgets its own", fb.status === 200, fb);

step = "10 7-day cleanup";
// a turn that said 王总's words, one unrelated, one of B; a candidate row of A
const said = async (user, message, answer = null) => { const tx = user === A ? asA : asB; const chatId = await tx(ensureMainSession); const id = randomUUID();
  await tx(t => t.query(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,answer,status)
    VALUES ($1,$2,$3,$4,$5,$6,'d',$7,$8,'READY')`, [ORG, PROJECT, user, id, chatId, randomUUID(), message, answer])); return id; };
const tColumn = await said(A, "表格里那一列「来源」放最后", "好。");
const tOther = await said(A, "帮我查一下天气");
const tB = await said(B, "表格都加一列来源吗");
await sql(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,topic,value,source,kind,status) VALUES ($1,$2,$3,gen_random_uuid(),'AI 大事件','AI 大事件','records','focus','candidate')`, [ORG, PROJECT, A]);
const forgottenA = await sql(`SELECT id,topic,forgotten_at FROM monitor_preferences WHERE user_id=$1 AND status='forgotten' ORDER BY forgotten_at`, [A]);
const countsBefore = await sql(`SELECT user_id,status,count(*)::int AS n FROM monitor_preferences GROUP BY 1,2 ORDER BY 1,2`);
const now = Date.now();
const at6 = await asA(t => purgeForgotten(t, new Date(now + 6 * 86_400_000)));
const leftAfter6 = await sql(`SELECT id FROM monitor_preferences WHERE user_id=$1 AND status='forgotten'`, [A]);
check("at +6 days only the row forgotten 8 days ago goes", at6 === 1 && !leftAfter6.some(r => r.id === kept.weekly.id) && leftAfter6.length === forgottenA.length - 1,
  { at6, forgottenA: forgottenA.map(r => [r.topic, r.forgotten_at]) });
const at8 = await asA(t => purgeForgotten(t, new Date(now + 8 * 86_400_000)));
const countsAfter = await sql(`SELECT user_id,status,count(*)::int AS n FROM monitor_preferences GROUP BY 1,2 ORDER BY 1,2`);
check("at +8 days every other forgotten row of A goes; A's active and candidate rows stay; B untouched", at8 === forgottenA.length - 1
  && JSON.stringify(countsAfter.filter(c => c.user_id === B)) === JSON.stringify(countsBefore.filter(c => c.user_id === B))
  && countsAfter.find(c => c.user_id === A && c.status === "active")?.n === countsBefore.find(c => c.user_id === A && c.status === "active")?.n
  && countsAfter.find(c => c.user_id === A && c.status === "candidate")?.n === 1 && !countsAfter.some(c => c.user_id === A && c.status === "forgotten"),
  { at8, countsBefore, countsAfter });
const stamped = Object.fromEntries((await sql(`SELECT id, forgotten_at IS NOT NULL AS s FROM monitor_chat_turns WHERE id = ANY($1::uuid[])`,
  [[name1.turnId, col.turnId, tColumn, tOther, tB]])).map(r => [r.id, r.s]));
check("turns stamped: where the name and 表格来源列 were said, and a turn with its words; not an unrelated turn, not B's",
  stamped[name1.turnId] && stamped[col.turnId] && stamped[tColumn] && !stamped[tOther] && !stamped[tB], stamped);
check("forgottenTurns still masks them after the rows are gone", (await asA(t => forgottenTurns(t, chatA))).includes(name1.turnId));
const gone = await call(a, "POST", `/api/monitor/memory/items/${aForgotten}/restore`, {});
check("purged row: restore 404", gone.status === 404, gone);
const pageAfter = await items(a);
check("GET items after cleanup: no forgotten rows, counts.forgotten 0", pageAfter.forgotten.length === 0 && pageAfter.counts.forgotten === 0, pageAfter.counts);

step = "11 the owner's words outside the memory rows";
const QUOTES = ["你叫我李老板", "以后表格都加一列来源", "以后周报都发 PDF", "叫我老李"];
const VALUES = ["李老板", "表格都加一列来源", "周报都发 PDF", "老李", "交付的结果都用 CSV 文件"];
const where = async (table, col) => Object.fromEntries(await Promise.all([...QUOTES, ...VALUES].map(async w =>
  [w, (await sql(`SELECT count(*)::int AS n FROM ${table} WHERE ${col}::text LIKE $1`, ["%" + w + "%"]))[0].n])));
const inAudit = await where("audit_log", "details"), inRev = await where("monitor_revocations", "(what || before_value::text || after_value::text)"),
  inCards = await where("monitor_revoke_cards", "keys");
check("no quote in audit_log", QUOTES.every(q => !inAudit[q]), inAudit);
check("no quote in monitor_revocations", QUOTES.every(q => !inRev[q]), inRev);
check("values left in audit_log / revocations after the rows were forgotten and purged (observation)", true, { inAudit, inRev, inCards });

writeFileSync(out + "/checks.json", JSON.stringify(checks, null, 2) + "\n");
console.log(`${checks.filter(c => c.pass).length}/${checks.length} pass`);
await ownerPool.end();
await db.close();
