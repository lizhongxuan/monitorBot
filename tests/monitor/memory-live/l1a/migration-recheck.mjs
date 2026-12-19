// L1a re-check of migration 101 (ec9c3ba), read as the owner. mode orig: old-rows.sql; mode variants: old-rows-variants.sql.
//   FLYC_OWNER_URL=... node tests/monitor/memory-live/l1a/migration-recheck.mjs <orig|variants> <out.json>
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const { Pool } = createRequire(import.meta.url)("pg");
const [mode, outFile] = process.argv.slice(2);
const pool = new Pool({ connectionString: process.env.FLYC_OWNER_URL, max: 1 });
const q = async (sql, v = []) => (await pool.query(sql, v)).rows;
const checks = [];
// jsonb keeps its own key order: compare with keys sorted.
const norm = v => Array.isArray(v) ? v.map(norm) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, norm(v[k])])) : v;
const check = (id, got, want, note) => { const pass = JSON.stringify(norm(got)) === JSON.stringify(norm(want)); checks.push({ id, pass, got, want, ...(note ? { note } : {}) });
  console.log(pass ? "PASS" : "FAIL", id, pass ? JSON.stringify(got) : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); };
const rows = await q(`SELECT id::text, user_id, topic, value, previous_value, kind, status, use, sensitive, forgotten_at IS NOT NULL AS forgotten
  FROM monitor_preferences ORDER BY user_id, updated_at DESC`);
const r = id => rows.find(x => x.id.startsWith(id));
const f = (id, ...keys) => keys.map(k => r(id)?.[k]);
const audit = id => q(`SELECT details FROM audit_log WHERE id::text=$1`, [id]).then(x => x[0]?.details);
const activeNames = await q(`SELECT user_id, count(*) FILTER (WHERE kind='name')::int AS name_rows,
  count(*) FILTER (WHERE topic ~ '(称呼|叫法|名字)')::int AS name_like FROM monitor_preferences WHERE status='active' GROUP BY 1 ORDER BY 1`);

if (mode === "orig") {
  check("A 名字 (newest): active name, value read as said, previous = the older 称呼", f("a0000000-0000-4000-8000-000000000002", "kind", "status", "value", "previous_value"),
    ["name", "active", "王总", "李老板"]);
  check("A 称呼 (older): a name, forgotten now", f("a0000000-0000-4000-8000-000000000001", "kind", "status", "forgotten"), ["name", "forgotten", true]);
  check("B 称呼: active name 小张", f("b0000000-0000-4000-8000-000000000001", "kind", "status", "value"), ["name", "active", "小张"]);
  check("A 健康 still private", f("a0000000-0000-4000-8000-000000000005", "sensitive"), [true]);
  check("A 药品库存表格式 no longer private", f("a0000000-0000-4000-8000-000000000007", "sensitive", "use"), [false, "交付"]);
  check("A 饮食偏好-香菜 / 结果格式 / 回复风格 / 报表 unchanged", ["a0000000-0000-4000-8000-000000000003", "a0000000-0000-4000-8000-000000000004",
    "a0000000-0000-4000-8000-000000000006", "a0000000-0000-4000-8000-000000000008"].map(id => f(id, "kind", "use", "sensitive").join("/")),
    ["preference/生活/false", "preference/交付/false", "preference/说话/false", "preference/交付/false"]);
  check("one active name per member, by kind and by topic", activeNames.map(n => [n.user_id, n.name_rows, n.name_like]), [["fixture-admin", 1, 1], ["fixture-operator", 1, 1]]);
  check("by_moni A/B: source gone", [await audit("c0000000-0000-4000-8000-000000000001"), await audit("c0000000-0000-4000-8000-000000000002")], [{}, {}]);
  check("silent notice, preference: label kept, excerpt gone", (await audit("c0000000-0000-4000-8000-000000000003")).detail, "问：要不要用 CSV？\n答：用 CSV。\n出处：偏好「结果格式」");
  check("silent notice, spec", (await audit("c0000000-0000-4000-8000-000000000004")).detail, "问：重复的留哪条？\n答：留最新的。\n出处：你交代任务时的原话");
  check("silent notice, two-line quote", (await audit("c0000000-0000-4000-8000-000000000005")).detail, "问：表头？\n答：中文。\n出处：偏好「表头」");
  check("silent notice of TASK_DONE untouched", (await audit("c0000000-0000-4000-8000-000000000006")).detail, "做完了\n出处：别的「不该动」");
  check("old memory.preference.created: topic gone", await audit("c0000000-0000-4000-8000-000000000007"), { project: "" });
  check("old preference revoke.applied: before/after gone", await audit("c0000000-0000-4000-8000-000000000008"), { key: "preference:x:1" });
} else {
  check("A three name-like topics: 名字 active 王总, previous 老李", f("a1000000-0000-4000-8000-000000000003", "kind", "status", "value", "previous_value"),
    ["name", "active", "王总", "老李"]);
  check("A 叫法 (叫我老李): name, forgotten, value 老李", f("a1000000-0000-4000-8000-000000000002", "kind", "status", "value"), ["name", "forgotten", "老李"]);
  check("A 称呼 (称呼主人为「李老板」): name, forgotten, value 李老板", f("a1000000-0000-4000-8000-000000000001", "kind", "status", "value"), ["name", "forgotten", "李老板"]);
  check("C 叫主人李老板 → 李老板", f("c1000000-0000-4000-8000-000000000001", "kind", "status", "value"), ["name", "active", "李老板"]);
  check("D 称呼我为“老陈” / previous 叫我小陈 → 老陈 / 小陈", f("d1000000-0000-4000-8000-000000000001", "value", "previous_value"), ["老陈", "小陈"]);
  check("E 文件名字 (a work format) is not taken as the name", f("e1000000-0000-4000-8000-000000000002", "kind", "status"), ["preference", "active"],
    "topic 里有「名字」的交付格式");
  check("E 称呼主人为「赵总」 stays the active name", f("e1000000-0000-4000-8000-000000000001", "kind", "status", "value"), ["name", "active", "赵总"]);
  check("F 希望被称为周老师 → 周老师", f("f1000000-0000-4000-8000-000000000001", "value"), ["周老师"], "probe: a way of saying it the patterns do not list");
  check("F 以后就叫我李老板吧。 → 李老板", f("f1000000-0000-4000-8000-000000000002", "value"), ["李老板"]);
  check("A 孩子在实验小学读书 private", f("a1000000-0000-4000-8000-000000000004", "sensitive"), [true]);
  check("A 每月房贷 8000 private", f("a1000000-0000-4000-8000-000000000005", "sensitive"), [true]);
  check("A 我爸得了癌症，在做化疗 private", f("a1000000-0000-4000-8000-000000000006", "sensitive"), [true], "probe: 癌症、化疗 not in the list");
  check("A 医药行业的报表用 Excel not private", f("a1000000-0000-4000-8000-000000000007", "sensitive", "use"), [false, "交付"]);
  check("A 药品库存表格式 not private", f("a1000000-0000-4000-8000-000000000008", "sensitive", "use"), [false, "交付"]);
  check("one active name per member (A, C, D, E, F×2)", activeNames.filter(n => n.name_rows !== 1).map(n => [n.user_id, n.name_rows]), []);
  check("old memory.preference.updated / deleted: topic gone", [await audit("c1000000-0000-4000-8000-000000000001"), await audit("c1000000-0000-4000-8000-000000000002")],
    [{ project: "" }, {}]);
  check("old preference revoke.applied: before/after gone", await audit("c1000000-0000-4000-8000-000000000003"), { key: "preference:a1:1" });
  check("old combination revoke.applied: untouched", await audit("c1000000-0000-4000-8000-000000000004"), { key: "combination:x:1", before: { enabled: true }, after: { enabled: false } });
  check("silent notice, preference label kept", (await audit("c1000000-0000-4000-8000-000000000005")).detail, "问：文件名？\n答：加日期。\n出处：偏好「文件名字」");
  check("silent notice, decision: excerpt gone", (await audit("c1000000-0000-4000-8000-000000000006")).detail, "问：再返工吗？\n答：按现状结束。\n出处：以前的决定",
    "label 里的主题「返工用完」也一起去掉了（只有偏好保留了主题）");
}
writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), mode, rows, activeNames, checks }, null, 2) + "\n");
console.log(`${checks.filter(c => c.pass).length}/${checks.length} pass`);
await pool.end();
