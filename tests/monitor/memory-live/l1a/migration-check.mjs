// L1a check, migration 101 on a database that had release 547274f's rows (old-rows.sql), read as the owner.
//   FLYC_OWNER_URL=... node tests/monitor/memory-live/l1a/migration-check.mjs <out.json>
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { Pool } = require("pg");
const pool = new Pool({ connectionString: process.env.FLYC_OWNER_URL, max: 1 });
const q = async (sql, v = []) => (await pool.query(sql, v)).rows;
const checks = [];
const check = (id, got, want, note) => { const pass = JSON.stringify(got) === JSON.stringify(want); checks.push({ id, pass, got, want, ...(note ? { note } : {}) }); };

const rows = await q(`SELECT id, user_id, topic, value, kind, status, use, sensitive, quote, previous_value, previous_quote, forgotten_at
  FROM monitor_preferences ORDER BY id`);
const by = Object.fromEntries(rows.map(r => [r.id.slice(0, 1) + r.id.slice(-1), r]));
const pick = (k, f) => f.map(x => by[k]?.[x]);
check("101 applied", (await q(`SELECT count(*)::int AS n FROM schema_migrations WHERE version LIKE '101%'`))[0].n, 1);
check("rows kept", rows.length, 10);
check("all active, none forgotten", rows.every(r => r.status === "active" && r.forgotten_at === null), true);
check("no quote invented for old rows", rows.every(r => r.quote === null && r.previous_quote === null), true);
// A: 称呼 (older name-like) / 名字 (newer)
check("A 名字 (newest name-like) is the name", pick("a2", ["kind", "use", "sensitive"]), ["name", "说话", false]);
check("A 称呼 (older name-like) is not left as an active preference", pick("a1", ["kind", "status"]).join("/") === "preference/active" ? "active preference" : "ok", "ok",
  "设计 §2.1：称呼一人 1 条。迁移只把最新的标成 name；旧的若留成 active 偏好，档案和代答里会多一个称呼");
check("A 饮食偏好-香菜", pick("a3", ["kind", "use", "sensitive"]), ["preference", "生活", false]);
check("A 结果格式", pick("a4", ["kind", "use", "sensitive", "previous_value"]), ["preference", "交付", false, "结果都用 Excel"]);
check("A 健康 private", pick("a5", ["kind", "use", "sensitive"]), ["preference", "说话", true]);
check("A 回复风格", pick("a6", ["kind", "use", "sensitive"]), ["preference", "说话", false]);
check("A 药品库存表格式 (known limit: 药 → sensitive)", pick("a7", ["kind", "use", "sensitive"]), ["preference", "交付", false],
  "交接「已知限制」：私事词表的「药」会挡住这类工作偏好");
check("A 甲项目 报表", pick("a8", ["kind", "use", "sensitive"]), ["preference", "交付", false]);
check("B 称呼", pick("b1", ["kind", "use"]), ["name", "说话"]);
check("B 结果格式", pick("b2", ["kind", "use"]), ["preference", "交付"]);
const names = await q(`SELECT user_id, count(*) FILTER (WHERE kind='name')::int AS name_rows,
    count(*) FILTER (WHERE topic ~ '(称呼|叫法|名字)')::int AS name_like_active FROM monitor_preferences WHERE status='active' GROUP BY user_id ORDER BY user_id`);
check("one active kind=name per member", names.map(n => [n.user_id, n.name_rows]), [["fixture-admin", 1], ["fixture-operator", 1]]);
check("active name-like topics per member", names.map(n => [n.user_id, n.name_like_active]), [["fixture-admin", 1], ["fixture-operator", 1]],
  "每人一个 active 称呼：按内容数（topic 像称呼的 active 行）");

const audit = Object.fromEntries((await q(`SELECT id::text, action, details FROM audit_log WHERE id::text LIKE 'c0000000%' ORDER BY id`)).map(r => [r.id.slice(-1), r]));
check("by_moni A: source gone", audit["1"]?.details, {});
check("by_moni B: source gone", audit["2"]?.details, {});
check("silent notice, preference: excerpt gone", audit["3"]?.details.detail, "问：要不要用 CSV？\n答：用 CSV。\n出处：偏好");
check("silent notice, spec: excerpt gone", audit["4"]?.details.detail, "问：重复的留哪条？\n答：留最新的。\n出处：你交代任务时的原话");
check("silent notice, two-line quote: excerpt gone", audit["5"]?.details.detail, "问：表头？\n答：中文。\n出处：偏好");
check("silent notice of another event: untouched", audit["6"]?.details.detail, "做完了\n出处：别的「不该动」");
check("old memory.preference.created: topic still there (not in 101's list)", audit["7"]?.details, { topic: "饮食偏好-香菜", project: "" });
check("old revoke.applied: value still there (not in 101's list)", audit["8"]?.details.before?.value, "交付的结果都用 CSV 文件");

const force = await q(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('monitor_preferences','audit_log') ORDER BY relname`);
check("RLS forced again on both tables", force.map(r => [r.relname, r.relrowsecurity, r.relforcerowsecurity]), [["audit_log", true, true], ["monitor_preferences", true, true]]);
const turnCol = await q(`SELECT data_type FROM information_schema.columns WHERE table_name='monitor_chat_turns' AND column_name='forgotten_at'`);
check("monitor_chat_turns.forgotten_at", turnCol.map(r => r.data_type), ["timestamp with time zone"]);
const idx = await q(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename='monitor_preferences' ORDER BY indexname`);
check("indexes", idx.map(i => i.indexname), ["monitor_preferences_forgotten", "monitor_preferences_one_name", "monitor_preferences_pkey", "monitor_preferences_topic"]);
// The constraints hold on the upgraded table (as the owner, RLS bypassed).
const tryIns = async (sql, v) => pool.query(sql, v).then(() => "inserted", e => e.code);
const org = "00000000-0000-4000-8000-000000000001", proj = "00000000-0000-4000-8000-000000000101";
check("second active name refused", await tryIns(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,topic,value,source,kind)
  VALUES ($1,$2,'fixture-admin',gen_random_uuid(),'叫法','叫我老李','chat','name')`, [org, proj]), "23505");
check("forgotten without forgotten_at refused", await tryIns(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,topic,value,source,status)
  VALUES ($1,$2,'fixture-admin',gen_random_uuid(),'x','y','chat','forgotten')`, [org, proj]), "23514");
check("source records accepted", await tryIns(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,topic,value,source,kind)
  VALUES ($1,$2,'fixture-operator',gen_random_uuid(),'AI 大事件','AI 大事件','records','focus')`, [org, proj]), "inserted");
check("forgotten row beside active of same topic accepted", await tryIns(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,topic,value,source,status,forgotten_at)
  VALUES ($1,$2,'fixture-admin',gen_random_uuid(),'结果格式','旧的','chat','forgotten',now())`, [org, proj]), "inserted");
await pool.query(`DELETE FROM monitor_preferences WHERE value IN ('AI 大事件','旧的')`);

writeFileSync(process.argv[2], JSON.stringify({ at: new Date().toISOString(), rows, checks }, null, 2) + "\n");
for (const c of checks) console.log(c.pass ? "PASS" : "FAIL", c.id, c.pass ? "" : `got ${JSON.stringify(c.got)} want ${JSON.stringify(c.want)}`);
await pool.end();
