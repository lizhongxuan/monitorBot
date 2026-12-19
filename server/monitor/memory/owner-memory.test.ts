// Memory line L1 (docs/个人助理/MonitorBot记忆与学习设计方案.md §2, §3, §5, §7, §11.1): the owner's memory in MonitorBot's
// own table. Migration 101 adds kind / status / quote / where said / use / sensitive / forgotten_at to monitor_preferences.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { listPreferences, preferencesFor, savePreference } from "./preferences.ts";
import { knownProjects } from "../provenance.ts";
import { liveChanges } from "../revoke.ts";
import { mySettings } from "../my-settings.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const user = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L1 memory store (local database)", () => {
  const schema = "meml1_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const owner = [ORG, PROJECT, user.userId];

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("migration 101: a forgotten item sits beside the active one of the same topic, and no reader sees it", async () => {
    // A forgotten 结果格式 of project 乙 (its row stays 7 days so it can be put back), and the active one.
    await tx(t => t.query(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,subject_project,topic,value,source,kind,status,forgotten_at,quote)
      VALUES ($1,$2,$3,$4,'乙','结果格式','乙的结果用 Excel','chat','preference','forgotten',clock_timestamp(),'乙项目的结果用 Excel')`, [...owner, randomUUID()]));
    await tx(t => savePreference(t, { topic: "结果格式", value: "乙的结果用 CSV", project: "乙" }, "chat"));
    // One more forgotten row of a project nobody else names.
    await tx(t => t.query(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,subject_project,topic,value,source,kind,status,forgotten_at)
      VALUES ($1,$2,$3,$4,'丙','饮食','不吃香菜','chat','preference','forgotten',clock_timestamp())`, [...owner, randomUUID()]));
    expect((await tx(listPreferences)).items.map(p => p.value)).toEqual(["乙的结果用 CSV"]);
    expect((await tx(t => preferencesFor(t, "乙"))).map(p => p.value)).toEqual(["乙的结果用 CSV"]);
    expect(await tx(knownProjects)).toEqual(["乙"]);
    expect((await tx(liveChanges)).filter(c => c.type === "preference").map(c => c.before.value)).toEqual(["乙的结果用 CSV"]);
    expect((await tx(t => mySettings(t))).preferences.map(p => p.value)).toEqual(["乙的结果用 CSV"]);
  });

  it("migration 101: one name per member, the columns and their checks", async () => {
    const cols = (await pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='monitor_preferences'`, [schema])).rows.map(r => r.column_name);
    for (const c of ["kind", "status", "quote", "chat_id", "turn_id", "previous_quote", "use", "sensitive", "forgotten_at", "used_at"]) expect(cols).toContain(c);
    const insert = (extra: string, values: unknown[]) => tx(t => t.query(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,topic,value,source${extra})
      VALUES ($1,$2,$3,$4,${values.map((_, i) => "$" + (i + 5)).join(",")})`, [...owner, randomUUID(), ...values]));
    await insert(",kind", ["称呼", "称呼主人为「李老板」", "chat", "name"]);
    await expect(insert(",kind", ["叫法", "称呼主人为「王总」", "chat", "name"])).rejects.toThrow();
    // A forgotten one needs its time; the source may now be records (D4 B's 〔记下〕).
    await expect(insert(",status", ["饮食2", "x", "chat", "forgotten"])).rejects.toThrow();
    await insert(",kind", ["关注", "AI 大事件", "records", "focus"]);
  });
});
