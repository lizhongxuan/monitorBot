// Memory line L1a re-check (reports/memory-v1/L1a-check.md §1, §3): an old database with two name-like topics, how a
// name is read from its value, what is left after the 7-day cleanup, private items the word list missed, and the
// audit rows migration 101 leaves.
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { nameOf, preferencesFor, savePreference } from "./preferences.ts";
import { briefPreferences, forget, ownerCard, purgeForgotten, recall, remember, type MemoryItem } from "./owner-memory.ts";
import { openRevokeCard, restoreRevocation, revokeChange } from "../revoke.ts";
import { ensureMainSession } from "../tasks.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
// The planner sends contact on every item (fifth round); 无 unless a case says whose.
type Said = Omit<MemoryItem, "contact"> & Partial<Pick<MemoryItem, "contact">>;
const planned = (i: Said): MemoryItem => ({ ...i, contact: i.contact ?? "无" });
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const A = { organizationId: ORG, projectId: PROJECT, userId: "fixture-admin" };
const B = { organizationId: ORG, projectId: PROJECT, userId: "fixture-operator" };
const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), "../../../migrations");

// Rows as release 547274f wrote them (no kind/status/quote yet), from the re-check's
// tests/monitor/memory-live/l1a/old-rows.sql on feat/memory-live (abridged: the rows these fixes touch).
const pref = (user: string, id: string, project: string, topic: string, value: string, source: string, previous: string | null, days: number) =>
  [ORG, PROJECT, user, id, project, topic, value, source, previous, days];
const OLD_PREFERENCES = [
  pref("fixture-admin", "a0000000-0000-4000-8000-000000000001", "", "称呼", "称呼主人为「李老板」", "chat", null, 3),
  pref("fixture-admin", "a0000000-0000-4000-8000-000000000002", "", "名字", "主人叫王总", "chat", null, 1),
  pref("fixture-admin", "a0000000-0000-4000-8000-000000000003", "", "饮食偏好-香菜", "不吃香菜", "chat", null, 4),
  pref("fixture-admin", "a0000000-0000-4000-8000-000000000004", "", "结果格式", "交付的结果都用 CSV 文件", "settings", "结果都用 Excel", 2),
  pref("fixture-admin", "a0000000-0000-4000-8000-000000000005", "", "健康", "对花生过敏", "chat", null, 4),
  pref("fixture-admin", "a0000000-0000-4000-8000-000000000007", "", "药品库存表格式", "药品库存表用 Excel，表头用中文", "settings", null, 4),
  pref("fixture-operator", "b0000000-0000-4000-8000-000000000001", "", "称呼", "叫我小张", "chat", null, 4),
  // More ways a name was said (the migration reads them with nameOf's patterns in SQL).
  pref("fixture-super-admin", "e0000000-0000-4000-8000-000000000001", "", "称呼", "叫主人李老板", "chat", null, 3),
  pref("fixture-super-admin", "e0000000-0000-4000-8000-000000000002", "", "叫法", "用户称呼：老王吧", "chat", "我叫王总", 1),
];
const audit = (n: number, user: string, action: string, type: string, object: string, details: object) =>
  [`c0000000-0000-4000-8000-00000000000${n}`, ORG, PROJECT, user, action, type, object, JSON.stringify(details)];
const OLD_AUDIT = [
  audit(3, "fixture-admin", "notice.silent", "task", "d0000000-0000-4000-8000-000000000001",
    { event: "MONI_ANSWERED", version: "v1", detail: "问：要不要用 CSV？\n答：用 CSV。\n出处：偏好「结果格式」「结果格式：交付的结果都用 CSV 文件」" }),
  audit(4, "fixture-admin", "notice.silent", "task", "d0000000-0000-4000-8000-000000000002",
    { event: "MONI_ANSWERED", version: "v2", detail: "问：重复的留哪条？\n答：留最新的。\n出处：你交代任务时的原话「重复的客户只留最新一条」" }),
  audit(5, "fixture-admin", "notice.silent", "task", "d0000000-0000-4000-8000-000000000003",
    { event: "MONI_ANSWERED", version: "v3", detail: "问：表头？\n答：中文。\n出处：偏好「表头」「第一行说表头\n第二行说中文」" }),
  audit(6, "fixture-admin", "notice.silent", "task", "d0000000-0000-4000-8000-000000000004", { event: "TASK_DONE", version: "v4", detail: "做完了\n出处：别的「不该动」" }),
  audit(7, "fixture-admin", "memory.preference.created", "preference", "a0000000-0000-4000-8000-000000000003", { topic: "饮食偏好-香菜", project: "" }),
  audit(8, "fixture-admin", "revoke.applied", "preference", "a0000000-0000-4000-8000-000000000004",
    { key: "preference:x:1", before: { topic: "结果格式", value: "交付的结果都用 CSV 文件", previousValue: "结果都用 Excel" }, after: { topic: "结果格式", value: "结果都用 Excel" } }),
];

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L1a re-check: an old database upgraded by migration 101", () => {
  const schema = "meml1u_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const as = <T>(who: typeof A, work: (t: StoreTransaction) => Promise<T>) => database.transaction(who, work);
  let before = "";

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    // The migrations of release 547274f: every file before 101.
    before = await mkdtemp(join(tmpdir(), "meml1u-"));
    for (const f of await readdir(MIGRATIONS)) if (/^\d{3,}_.*\.sql$/.test(f) && f < "101") await symlink(join(MIGRATIONS, f), join(before, f));
    await applyMigrations(pool, before);
    await seedLocalFixture(pool);
    for (const row of OLD_PREFERENCES) await pool.query(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,subject_project,topic,value,source,
      previous_value,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now()-interval '5 days',now()-make_interval(days=>$10))`, row);
    for (const row of OLD_AUDIT) await pool.query(`INSERT INTO audit_log (id,organization_id,project_id,user_id,action,object_type,object_id,outcome,details,occurred_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'SUCCEEDED',$8::jsonb,now()-interval '2 days')`, row);
    expect((await applyMigrations(pool)).applied[0]).toBe("101_owner_memory.sql");
  }, 60_000);
  afterAll(async () => {
    await rm(before, { recursive: true, force: true });
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("fix 1: one active name per member; the older name is kept forgotten (7 days) and in previous_value, never a second active one", async () => {
    const rows = (await pool.query<{ id: string; topic: string; kind: string; status: string; value: string; previous_value: string | null; forgotten: boolean }>(
      `SELECT id,topic,kind,status,value,previous_value,forgotten_at IS NOT NULL AS forgotten FROM monitor_preferences
        WHERE topic ~ '(称呼|叫法|名字)' ORDER BY id`)).rows;
    expect(rows).toEqual([
      { id: "a0000000-0000-4000-8000-000000000001", topic: "称呼", kind: "name", status: "forgotten", value: "李老板", previous_value: null, forgotten: true },
      { id: "a0000000-0000-4000-8000-000000000002", topic: "名字", kind: "name", status: "active", value: "王总", previous_value: "李老板", forgotten: false },
      { id: "b0000000-0000-4000-8000-000000000001", topic: "称呼", kind: "name", status: "active", value: "小张", previous_value: null, forgotten: false },
      { id: "e0000000-0000-4000-8000-000000000001", topic: "称呼", kind: "name", status: "forgotten", value: "李老板", previous_value: null, forgotten: true },
      // Its own previous value stays (normalised); the older name is still there to put back.
      { id: "e0000000-0000-4000-8000-000000000002", topic: "叫法", kind: "name", status: "active", value: "老王", previous_value: "王总", forgotten: false },
    ]);
    const card = (await as(A, t => ownerCard(t, {}))).card;
    expect(card.主人的称呼).toBe("王总");
    expect(card.偏好.map(([topic]) => topic)).not.toContain("称呼");
    expect((await as(A, recall)).lines.filter(l => l.startsWith("称呼"))).toEqual(["称呼：王总"]);
    // What a proxy answer may cite (proxy-answer.ts answerSources filters these): no name.
    expect((await as(A, t => preferencesFor(t, ""))).filter(p => p.kind === "preference").map(p => p.topic)).not.toContain("称呼");
    expect(await as(A, t => forget(t, { topic: "名字", quote: "忘掉我的称呼" }))).toMatchObject({ forgotten: [{ id: "a0000000-0000-4000-8000-000000000002" }] });
  });

  it("fix 4 and the known limits: the upgrade marks private items by the same list as a save; 药品库存表格式 is a work format", async () => {
    const flags = Object.fromEntries((await pool.query<{ topic: string; sensitive: boolean; use: string }>(
      "SELECT topic,sensitive,use FROM monitor_preferences WHERE user_id='fixture-admin'")).rows.map(r => [r.topic, [r.sensitive, r.use]]));
    expect(flags["健康"]).toEqual([true, "说话"]);
    expect(flags["药品库存表格式"]).toEqual([false, "交付"]);
  });

  it("fix 5: the old audit rows keep ids and kinds, not topics or values; a cleaned notice keeps its source label as new ones write it", async () => {
    const details = Object.fromEntries((await pool.query<{ id: string; details: Record<string, unknown> }>("SELECT id,details FROM audit_log WHERE id::text LIKE 'c0000000%'"))
      .rows.map(r => [r.id.slice(-1), r.details]));
    expect(details["3"]!.detail).toBe("问：要不要用 CSV？\n答：用 CSV。\n出处：偏好「结果格式」");
    expect(details["4"]!.detail).toBe("问：重复的留哪条？\n答：留最新的。\n出处：你交代任务时的原话");
    expect(details["5"]!.detail).toBe("问：表头？\n答：中文。\n出处：偏好「表头」");
    expect(details["6"]!.detail).toBe("做完了\n出处：别的「不该动」");
    expect(details["7"]).toEqual({ project: "" });
    expect(details["8"]).toEqual({ key: "preference:x:1" });
  });
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L1a re-check: names, private items, the 7-day cleanup", () => {
  const schema = "meml1r_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(A, work);
  let chat = "";
  const keep = (message: string, items: Said[], turnId = randomUUID()) =>
    tx(t => remember(t, { items: items.map(planned), chatId: chat, turnId, message, by: "chat" }));

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chat = await tx(ensureMainSession);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("fix 2: a name is read from how it was said, the same way on write and in the migration", async () => {
    // Fifth round: in chat the planner takes the name out (value is the name only).
    const said = await keep("以后叫主人李老板", [{ kind: "name", topic: "称呼", value: "李老板", quote: "以后叫主人李老板" }]);
    expect(said.saved).toMatchObject([{ value: "李老板", reply: "好，以后叫你李老板。", receipt: "记住了 · 称呼：李老板 · 撤回" }]);
    await tx(t => savePreference(t, { topic: "称呼", value: "主人叫王总" }));
    expect((await tx(t => ownerCard(t, {}))).card.主人的称呼).toBe("王总");
    for (const [raw, name] of [["称呼主人为「李老板」", "李老板"], ["我叫王总", "王总"], ["用户称呼：老王", "老王"], ["王总吧", "王总"], ["小张", "小张"]]) {
      await tx(t => savePreference(t, { topic: "称呼", value: raw! }));
      expect((await tx(recall)).lines[0], raw).toBe("称呼：" + name);
    }
  });

  it("fix 4: private items the list missed are kept marked private (D6 A), out of the brief; work formats with the same words are not private", async () => {
    for (const [i, said] of ["孩子在实验小学读书", "每月房贷 8000", "我女儿上三年级", "我老公在住院", "我在吃降压药", "我有高血压", "我月薪两万", "我们在办离婚"].entries()) {
      const r = await keep(said, [{ kind: "preference", topic: "备注" + i, value: said, quote: said }]);
      expect(r.saved.map(x => x.topic), said).toHaveLength(1);
      expect((await pool.query("SELECT sensitive FROM monitor_preferences WHERE id=$1", [r.saved[0]!.id])).rows[0], said).toEqual({ sensitive: true });
    }
    await tx(t => t.query("UPDATE monitor_preferences SET use='交付' WHERE topic LIKE '备注%'"));
    expect((await tx(t => briefPreferences(t, ""))).join("\n")).not.toMatch(/备注/);
    for (const [topic, value] of [["药品库存表格式", "药品库存表用 Excel"], ["医药报表", "医药行业的报表用 Excel"], ["表格行数", "每月报表 8000 行"]]) {
      expect((await tx(t => savePreference(t, { topic: topic!, value: value! }))).preference.sensitive, topic).toBe(false);
    }
  });

  it("fix 5, the known limits: an order number and the owner's own phone on the page are kept; a card, an ID and someone else's phone are not", async () => {
    expect((await tx(t => savePreference(t, { topic: "订单号格式", value: "订单号像 2026121900012345 这样" }))).created).toBe(true);
    // Third re-check: a contact is kept only when clearly the owner's; a bare 手机 is not (it was kept after ec9c3ba).
    await expect(tx(t => savePreference(t, { topic: "手机", value: "13812345678" }))).rejects.toMatchObject({ statusCode: 400 });
    expect((await tx(t => savePreference(t, { topic: "我的手机", value: "13812345678" }))).created).toBe(true);
    for (const [topic, value] of [["备注", "6222021234567890128"], ["银行卡", "6222021234567890123"], ["证件", "身份证 110101199003071234"], ["小陈的手机", "13812345678"]] as const)
      await expect(tx(t => savePreference(t, { topic, value })), topic + value).rejects.toMatchObject({ statusCode: 400 });
    // Said in chat, a phone still needs 「我的」 (别人的数据 by default).
    expect((await keep("记住 13812345678", [{ kind: "preference", topic: "号码", value: "13812345678", quote: "13812345678" }])).refused.map(r => r.why)).toEqual(["contact"]);
  });

  it("fix 3: after the 7-day cleanup a value revoked, put back and then forgotten is not left in the revocations or the audit", async () => {
    const turn = randomUUID();
    const item = (await keep("表格列宽都调到 20", [{ kind: "preference", topic: "列宽", value: "表格列宽都调到 20", quote: "表格列宽都调到 20" }], turn)).saved[0]!;
    const card = (await tx(t => openRevokeCard(t, { chatId: chat, turnId: turn, pin: item.key })))!;
    const taken = await tx(t => revokeChange(t, card, item.key, false));
    await tx(t => restoreRevocation(t, taken.revocationId, false));
    await tx(t => forget(t, { topic: "列宽", quote: "忘掉列宽" }));
    await tx(t => t.query("UPDATE monitor_preferences SET forgotten_at=clock_timestamp()-interval '8 days' WHERE id=$1", [item.id]));
    expect(await tx(t => purgeForgotten(t))).toBe(1);
    const left = (await pool.query<{ t: string }>(`SELECT what || before_value::text || after_value::text AS t FROM monitor_revocations WHERE object_id=$1
      UNION ALL SELECT details::text FROM audit_log WHERE object_id=$1 OR details::text LIKE '%' || $1 || '%'`, [item.id])).rows.map(r => r.t).join("\n");
    expect(left).not.toContain("列宽都调到");
  });
});

const RECHECK3_NAMES: Array<[said: string, name: string]> = [
  ["主人的称呼是陈总", "陈总"], ["用户要求称他为刘工", "刘工"], ["我老板让大家喊他峰哥", "峰哥"], ["叫我小王就行了", "小王"], ["以后叫我王总好了", "王总"],
  ["叫我老张哈", "老张"], ["喊我阿杰呗", "阿杰"], ["称我为陈老师【不要叫陈总】", "陈老师"], ["刘总〔原来叫小刘〕", "刘总"], ["以后叫我王总，别叫我老王了", "王总"],
  ["王总，之前说的李老板不算了", "王总"], ["别叫我老李了，叫我李总", "李总"],
];
const loadUser = (i: number) => `fixture-load-${String(4 + i).padStart(4, "0")}`;
// Second re-check (reports/memory-v1/L1a-recheck.md §2.2): the re-check's old-rows-variants.sql (feat/memory-live e8fba8a), as is.
const v = (user: string, id: string, topic: string, value: string, source: string, previous: string | null, updatedHoursAgo: number) =>
  [ORG, PROJECT, user, id, "", topic, value, source, previous, updatedHoursAgo];
const VARIANT_PREFERENCES = [
  v("fixture-admin", "a1000000-0000-4000-8000-000000000001", "称呼", "称呼主人为「李老板」", "chat", null, 120),
  v("fixture-admin", "a1000000-0000-4000-8000-000000000002", "叫法", "叫我老李", "chat", null, 72),
  v("fixture-admin", "a1000000-0000-4000-8000-000000000003", "名字", "主人叫王总", "chat", null, 24),
  v("fixture-admin", "a1000000-0000-4000-8000-000000000004", "家里", "孩子在实验小学读书", "chat", null, 96),
  v("fixture-admin", "a1000000-0000-4000-8000-000000000005", "房贷", "每月房贷 8000", "chat", null, 96),
  v("fixture-admin", "a1000000-0000-4000-8000-000000000006", "家人", "我爸得了癌症，在做化疗", "chat", null, 96),
  v("fixture-admin", "a1000000-0000-4000-8000-000000000007", "医药报表", "医药行业的报表用 Excel", "settings", null, 96),
  v("fixture-admin", "a1000000-0000-4000-8000-000000000008", "药品库存表格式", "药品库存表用 Excel，表头用中文", "settings", null, 96),
  v("fixture-super-admin", "c1000000-0000-4000-8000-000000000001", "称呼", "叫主人李老板", "chat", null, 96),
  v("fixture-operator", "d1000000-0000-4000-8000-000000000001", "称呼", "称呼我为“老陈”", "chat", "叫我小陈", 96),
  v("fixture-load-0001", "e1000000-0000-4000-8000-000000000001", "称呼", "称呼主人为「赵总」", "chat", null, 48),
  v("fixture-load-0001", "e1000000-0000-4000-8000-000000000002", "文件名字", "文件名字都加上日期", "chat", null, 1),
  v("fixture-load-0002", "f1000000-0000-4000-8000-000000000001", "称呼", "希望被称为周老师", "chat", null, 96),
  v("fixture-load-0003", "f1000000-0000-4000-8000-000000000002", "称呼", "以后就叫我李老板吧。", "chat", null, 96),
  // Fourth re-check (L1a-recheck3.md §2): the names the upgrade read wrong, one member each (fixture-load-0004…0015).
  ...RECHECK3_NAMES.map(([said], i) => v(loadUser(i), `a3000000-0000-4000-8000-0000000000${String(10 + i)}`, "称呼", said, "chat", null, 10)),
];
const va = (n: number, action: string, type: string, object: string, details: object) =>
  [`c1000000-0000-4000-8000-00000000000${n}`, ORG, PROJECT, "fixture-admin", action, type, object, JSON.stringify(details)];
const VARIANT_AUDIT = [
  va(1, "memory.preference.updated", "preference", "a1000000-0000-4000-8000-000000000003", { topic: "名字", project: "" }),
  va(2, "memory.preference.deleted", "preference", "a1000000-0000-4000-8000-000000000099", { topic: "饮食偏好-香菜" }),
  va(3, "revoke.applied", "preference", "a1000000-0000-4000-8000-000000000003", { key: "preference:a1:1", before: { topic: "名字", value: "主人叫王总" }, after: { deleted: true } }),
  va(4, "revoke.applied", "combination", "c1000000-0000-4000-8000-0000000000aa", { key: "combination:x:1", before: { enabled: true }, after: { enabled: false } }),
  va(5, "notice.silent", "task", "d1000000-0000-4000-8000-0000000000a1",
    { event: "MONI_ANSWERED", version: "v1", detail: "问：文件名？\n答：加日期。\n出处：偏好「文件名字」「文件名字：文件名字都加上日期」" }),
  va(6, "notice.silent", "task", "d1000000-0000-4000-8000-0000000000a2",
    { event: "MONI_ANSWERED", version: "v2", detail: "问：再返工吗？\n答：按现状结束。\n出处：以前的决定「返工用完」「按现状结束」" }),
];

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L1a second re-check: the variant old rows upgraded by migration 101", () => {
  const schema = "meml1v_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const as = <T>(userId: string, work: (t: StoreTransaction) => Promise<T>) => database.transaction({ organizationId: ORG, projectId: PROJECT, userId }, work);
  const row = async (id: string) => (await pool.query<{ kind: string; status: string; value: string; previous_value: string | null; sensitive: boolean; use: string }>(
    "SELECT kind,status,value,previous_value,sensitive,use FROM monitor_preferences WHERE id=$1", [id])).rows[0]!;
  let before = "";

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    before = await mkdtemp(join(tmpdir(), "meml1v-"));
    for (const f of await readdir(MIGRATIONS)) if (/^\d{3,}_.*\.sql$/.test(f) && f < "101") await symlink(join(MIGRATIONS, f), join(before, f));
    await applyMigrations(pool, before);
    await seedLocalFixture(pool);
    for (const r of VARIANT_PREFERENCES) await pool.query(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,subject_project,topic,value,source,
      previous_value,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now()-interval '6 days',now()-make_interval(hours=>$10))`, r);
    for (const r of VARIANT_AUDIT) await pool.query(`INSERT INTO audit_log (id,organization_id,project_id,user_id,action,object_type,object_id,outcome,details,occurred_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'SUCCEEDED',$8::jsonb,now()-interval '1 day')`, r);
    await applyMigrations(pool);
  }, 60_000);
  afterAll(async () => {
    await rm(before, { recursive: true, force: true });
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("a work format with 名字 in its topic stays a preference (and reaches the brief); the real name 赵总 stays the active name", async () => {
    expect(await row("e1000000-0000-4000-8000-000000000002")).toMatchObject({ kind: "preference", status: "active", use: "交付" });
    expect(await row("e1000000-0000-4000-8000-000000000001")).toMatchObject({ kind: "name", status: "active", value: "赵总" });
    expect((await as("fixture-load-0001", t => ownerCard(t, {}))).card).toMatchObject({ 主人的称呼: "赵总", 已忘掉: [] });
    expect(await as("fixture-load-0001", t => briefPreferences(t, ""))).toEqual(["文件名字：文件名字都加上日期"]);
  });

  it("three name-like topics: the newest is the name, the older two are names forgotten; names read as said", async () => {
    expect(await row("a1000000-0000-4000-8000-000000000003")).toMatchObject({ kind: "name", status: "active", value: "王总", previous_value: "老李" });
    expect(await row("a1000000-0000-4000-8000-000000000002")).toMatchObject({ kind: "name", status: "forgotten", value: "老李" });
    expect(await row("a1000000-0000-4000-8000-000000000001")).toMatchObject({ kind: "name", status: "forgotten", value: "李老板" });
    expect(await row("c1000000-0000-4000-8000-000000000001")).toMatchObject({ kind: "name", status: "active", value: "李老板" });
    expect(await row("d1000000-0000-4000-8000-000000000001")).toMatchObject({ value: "老陈", previous_value: "小陈" });
    expect(await row("f1000000-0000-4000-8000-000000000001")).toMatchObject({ kind: "name", value: "周老师" });
    expect(await row("f1000000-0000-4000-8000-000000000002")).toMatchObject({ kind: "name", value: "李老板" });
  });

  it("fourth re-check §2: the upgrade reads each name as the settings page does (nameOf's patterns in SQL)", async () => {
    const got = await Promise.all(RECHECK3_NAMES.map(async (_, i) => (await row(`a3000000-0000-4000-8000-0000000000${String(10 + i)}`)).value));
    expect(got).toEqual(RECHECK3_NAMES.map(([, name]) => name));
    expect(got).toEqual(RECHECK3_NAMES.map(([said]) => nameOf(said)));
    for (const [i, [, name]] of RECHECK3_NAMES.entries()) expect((await as(loadUser(i), t => ownerCard(t, {}))).card.主人的称呼).toBe(name);
  });

  it("private rows are marked by the same rule as a save; work formats are not", async () => {
    for (const id of ["a1000000-0000-4000-8000-000000000004", "a1000000-0000-4000-8000-000000000005", "a1000000-0000-4000-8000-000000000006"])
      expect((await row(id)).sensitive, id).toBe(true);
    for (const id of ["a1000000-0000-4000-8000-000000000007", "a1000000-0000-4000-8000-000000000008"]) expect(await row(id), id).toMatchObject({ sensitive: false, use: "交付" });
  });

  it("old audit rows: preference topics and values go, other kinds stay; a decision's notice keeps its label as written", async () => {
    const d = Object.fromEntries((await pool.query<{ id: string; details: Record<string, unknown> }>("SELECT id,details FROM audit_log WHERE id::text LIKE 'c1000000%'"))
      .rows.map(r => [r.id.slice(-1), r.details]));
    expect([d["1"], d["2"], d["3"]]).toEqual([{ project: "" }, {}, { key: "preference:a1:1" }]);
    expect(d["4"]).toEqual({ key: "combination:x:1", before: { enabled: true }, after: { enabled: false } });
    expect(d["5"]!.detail).toBe("问：文件名？\n答：加日期。\n出处：偏好「文件名字」");
    expect(d["6"]!.detail).toBe("问：再返工吗？\n答：按现状结束。\n出处：以前的决定「返工用完」");
  });
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L1a second re-check: explicit kinds, the planner's private tag, the never-restored revoke", () => {
  const schema = "meml1k_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(A, work);
  let chat = "";
  const keep = (message: string, items: Said[], turnId = randomUUID()) =>
    tx(t => remember(t, { items: items.map(planned), chatId: chat, turnId, message, by: "chat" }));

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chat = await tx(ensureMainSession);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("a saved 文件名字 never replaces the name; the page's name field (kind name) does", async () => {
    await tx(t => savePreference(t, { topic: "称呼", value: "李老板" }));
    expect((await tx(t => savePreference(t, { topic: "文件名字", value: "文件名字都加上日期" }))).preference.kind).toBe("preference");
    expect((await keep("文件名字都加日期", [{ kind: "preference", topic: "文件名字", value: "文件名字都加日期", quote: "文件名字都加日期" }])).saved[0]!.kind).toBe("preference");
    expect((await tx(t => ownerCard(t, {}))).card.主人的称呼).toBe("李老板");
    await tx(t => savePreference(t, { topic: "怎么叫我", value: "叫我王总", kind: "name" }));
    expect((await tx(t => ownerCard(t, {}))).card.主人的称呼).toBe("王总");
  });

  it("D6 A: the planner's private tag is kept only when the owner asks in that turn, as a private item; a bad tag is invalid", async () => {
    const said = "最近不太方便，周末别约我";
    const unasked = await keep(said, [{ kind: "preference", topic: "近况", value: said, quote: said, sensitive: "健康" }]);
    expect([unasked.saved, unasked.refused]).toMatchObject([[], [{ why: "private", line: "这件私事我没记下；要我记着，就直接说「记住」。" }]]);
    expect(unasked.refused[0]!.line).not.toMatch(/记住了|记下了/);
    expect((await keep(said, [{ kind: "preference", topic: "近况", value: said, quote: said, sensitive: "别的" as "钱" }])).refused.map(r => r.why)).toEqual(["invalid"]);
    for (const [n, ask] of ["记住", "记一下", "记着", "别忘了", "以后都"].entries()) {
      const words = `${ask}：我周末要陪家人`;
      const kept = await keep(words, [{ kind: "preference", topic: "周末" + n, value: "周末要陪家人", quote: "我周末要陪家人", sensitive: "家庭", explicitKeep: true }]);
      expect(kept.saved, ask).toHaveLength(1);
      expect((await pool.query("SELECT sensitive FROM monitor_preferences WHERE id=$1", [kept.saved[0]!.id])).rows[0], ask).toEqual({ sensitive: true });
    }
    // No tag (an old call): the word list decides, and nothing in it here.
    expect((await keep(said, [{ kind: "preference", topic: "近况", value: said, quote: said }])).saved).toHaveLength(1);
  });

  it("third re-check under D6 A: 无 with the list's words is kept marked private, and the audit hears of it (ids only)", async () => {
    const said = "手术室排班表周一发";
    const untagged = (await keep(said, [{ kind: "preference", topic: "排班", value: said, quote: said }])).saved[0]!;
    expect((await pool.query("SELECT sensitive FROM monitor_preferences WHERE id=$1", [untagged.id])).rows[0]).toEqual({ sensitive: true });
    const kept = (await keep(said, [{ kind: "preference", topic: "排班", value: said, quote: said, sensitive: "无" }])).saved[0]!;
    expect((await pool.query("SELECT sensitive FROM monitor_preferences WHERE id=$1", [kept.id])).rows[0]).toEqual({ sensitive: true });
    const hit = (await pool.query<{ details: object }>("SELECT details FROM audit_log WHERE action='memory.private.word_hit' AND object_id=$1", [kept.id])).rows;
    expect(hit.map(r => r.details)).toEqual([{ kind: "preference", tag: "无" }]);
    const quiet = "周一的会挪到下午";
    expect((await keep(quiet, [{ kind: "preference", topic: "周一", value: quiet, quote: quiet, sensitive: "钱" }])).refused.map(r => r.why)).toEqual(["private"]);
  });

  it("fifth round (L1a-recheck3.md §1, §2): a name is the planner's, in the owner's words; a contact is kept only as the owner's own", async () => {
    // §2: the planner gives the name only; the server trims it and checks it is in this turn's words.
    for (const [message, given, name] of [["主人的称呼是陈总", "陈总", "陈总"], ["叫我小王就行了", "小王就行了", "小王"], ["喊我阿杰呗", "阿杰", "阿杰"],
      ["称我为陈老师【不要叫陈总】", "陈老师【不要叫陈总】", "陈老师"], ["以后叫我王总，别叫我老王了", "王总", "王总"]] as const) {
      const r = await keep(message, [{ kind: "name", topic: "称呼", value: given, quote: message }]);
      expect(r.saved, message).toMatchObject([{ value: name, reply: `好，以后叫你${name}。` }]);
    }
    expect((await tx(t => ownerCard(t, {}))).card.主人的称呼).toBe("王总");
    const made = await keep("以后叫我王总", [{ kind: "name", topic: "称呼", value: "王老板", quote: "以后叫我王总" }]);
    expect([made.saved, made.refused.map(r => r.why)]).toEqual([[], ["quote"]]);
    // §1: someone else's contact is refused whatever its shape; the owner's own is kept; no reading counts as not 自己.
    for (const message of ["记住物业电话 (010) 64321234", "老同学阿峰座机 0571 8888 6666，记住", "记住前台小李 021-6666 7777", "张阿姨家住建国门外大街甲 1 号，记一下"]) {
      const r = await keep(message, [{ kind: "preference", topic: "联系方式", value: message, quote: message, contact: "别人" }]);
      expect(r.refused.map(x => [x.why, x.line]), message).toEqual([["contact", "这个我不记：密码、证件号、卡号和别人的联系方式都不存。"]]);
    }
    const bare = "记住 0571 8888 6666";
    expect((await tx(t => remember(t, { items: [{ kind: "preference", topic: "座机", value: "0571 8888 6666", quote: bare } as MemoryItem], chatId: chat,
      turnId: randomUUID(), message: bare, by: "chat" }))).refused.map(r => r.why)).toEqual(["contact"]);
    for (const [i, message] of ["记住我的手机号 13512349876", "以后发票都发到我的邮箱 piao@me.cn", "收货地址记成我家：江宁区双龙大道 1 号"].entries()) {
      const r = await keep(message, [{ kind: "preference", topic: "我的联系方式" + i, value: message, quote: message, contact: "自己" }]);
      expect(r.saved, message).toHaveLength(1);
    }
    expect((await keep("记住这个", [{ kind: "preference", topic: "备注", value: "x", quote: "记住这个", contact: "谁的" as "无" }])).refused.map(r => r.why)).toEqual(["invalid"]);
    const values = (await pool.query<{ value: string }>("SELECT value FROM monitor_preferences")).rows.map(r => r.value).join("\n");
    for (const gone of ["64321234", "8888 6666", "6666 7777", "甲 1 号"]) expect(values).not.toContain(gone);
  });

  it("a 记住 revoked and never put back loses its value from the revocations after 7 days", async () => {
    const turn = randomUUID();
    const item = (await keep("周报都用蓝色标题", [{ kind: "preference", topic: "周报标题", value: "周报都用蓝色标题", quote: "周报都用蓝色标题" }], turn)).saved[0]!;
    const card = (await tx(t => openRevokeCard(t, { chatId: chat, turnId: turn, pin: item.key })))!;
    const taken = await tx(t => revokeChange(t, card, item.key, false));
    await tx(t => purgeForgotten(t));
    expect(JSON.stringify((await pool.query("SELECT what,before_value FROM monitor_revocations WHERE id=$1", [taken.revocationId])).rows)).toContain("蓝色标题");
    await tx(t => t.query("UPDATE monitor_revocations SET created_at=clock_timestamp()-interval '8 days' WHERE id=$1", [taken.revocationId]));
    await tx(t => purgeForgotten(t));
    const left = (await pool.query<{ what: string; before_value: object; after_value: object }>("SELECT what,before_value,after_value FROM monitor_revocations WHERE id=$1",
      [taken.revocationId])).rows[0]!;
    expect(left).toEqual({ what: "已清掉的「周报标题」", before_value: {}, after_value: { purged: true } });
    await expect(tx(t => restoreRevocation(t, taken.revocationId, false))).rejects.toMatchObject({ statusCode: 409 });
  });
});
