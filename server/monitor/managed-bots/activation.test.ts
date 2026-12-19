import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { requestDigest } from "../../routes/monitor/shared.ts";
import { activate, caseRunnable, caseSendId, copyFrozenInputs, freezeSuite, inspectInputs, INPUT_LIMIT, INPUTS_MANIFEST, MAX_SUITE_CASES,
  recordCaseNotRun, rollbackTo, snapshotInputsChecked, suiteVerdict, toolsDigest, widens, type Suite } from "./activation.ts";
import { ITEMS } from "./lessons.ts";
import { selectionName, type SelectionCheck } from "./selection.ts";
import { selectionForTask } from "./selection-input.ts";
import type { Check, SubBotSpec } from "./spec.ts";
import { acceptTask, ensureMainSession } from "../tasks.ts";
import { SAMPLE_PREFIX } from "./equivalent.ts";

// 1.3: the owner said 按更新时间, the sub-Bot picked by 下单时间 (rows 1 and 2 swapped).
const ORIGINAL = "按客户分组，按更新时间取最新一行，时间相同取序号大，缺失单行核对。输出行标到 merged.json。\n行标|客户|序号|下单时间|更新时间|来源\n" +
  "r1|A|1|2026-12-10T00:00:00Z|2026-12-12T00:00:00Z|甲\nr2|A|2|2026-12-11T00:00:00Z|2026-12-11T00:00:00Z|乙\nr3|B|3|2026-12-09T00:00:00Z|缺|乙";
const KEEP_DETAIL = "从数据表首条记录算起，第1行漏选，第2行错选。请按组复核。";

// 数据飞轮第四版 §7.5, review P0-06 and P0-07. The experiments siblings and sameChecksDifferentCases of
// tests/monitor/flywheel-review.mjs (on ccbb923: the late v2 replaced v3; v4 passed with its old case failing) as target
// assertions, plus duplicate callbacks, two writers at once, a disabled sub-Bot, rollback and input integrity.

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };
const keys = [ORG, PROJECT, USER];
const spec = (over: Partial<SubBotSpec> = {}): SubBotSpec => ({ name: "合表", duty: "合并表格", instructions: "合并两张表", capabilities: ["merge-x"],
  model: { instanceId: "synthetic", model: "test" }, tools: { allow: ["native:read", "native:write"], deny: [] }, folder: "workspace",
  limits: { concurrency: 1, maxTokensPerTask: 1000, reworkBudget: 2, idleReclaimMinutes: 60 },
  trial: { prompt: "试跑：把两行合成 out.csv", checks: [{ kind: "file_exists", path: "out.csv" }] }, ...over });

describe("飞轮 B: input snapshots say whether they are whole (P0-07)", () => {
  const roots: string[] = [];
  const dir = async () => { const d = await mkdtemp(join(tmpdir(), "flyb-inputs-")); roots.push(d); return d; };
  afterAll(async () => { for (const d of roots) await rm(d, { recursive: true, force: true }); });

  it("a file over the limit is listed as left out: the copy is over_limit, never complete (base: true with only out.csv)", async () => {
    const from = await dir(), to = join(await dir(), "snap");
    await writeFile(join(from, "out.csv"), "id\n1\n");
    await writeFile(join(from, "big.dat"), "");
    await truncate(join(from, "big.dat"), INPUT_LIMIT.bytes + 1);
    expect(await snapshotInputsChecked(from, to)).toMatchObject({ state: "over_limit" });
    expect((await readdir(to)).sort()).toEqual([INPUTS_MANIFEST, "out.csv"]);
    expect(await inspectInputs(to)).toMatchObject({ state: "over_limit" });
  });

  it("complete, then changed, removed, added, unlisted, absent or empty: each its own state", async () => {
    const from = await dir(), to = join(await dir(), "snap");
    await mkdir(join(from, "sub"));
    await writeFile(join(from, "a.csv"), "a\n");
    await writeFile(join(from, "sub", "b.csv"), "b\n");
    await mkdir(join(from, "node_modules"));
    await writeFile(join(from, "node_modules", "x.js"), "x");
    const made = await snapshotInputsChecked(from, to);
    expect(made).toMatchObject({ state: "complete", files: 2 });
    expect(await inspectInputs(to)).toEqual(made);
    await writeFile(join(to, "a.csv"), "changed\n");
    expect(await inspectInputs(to)).toMatchObject({ state: "digest_mismatch" });
    await writeFile(join(to, "a.csv"), "a\n");
    await writeFile(join(to, "extra.csv"), "e\n");
    expect(await inspectInputs(to)).toMatchObject({ state: "digest_mismatch" });
    await unlink(join(to, "extra.csv"));
    await unlink(join(to, "sub", "b.csv"));
    expect(await inspectInputs(to)).toMatchObject({ state: "missing" });
    expect(await inspectInputs(join(to, "nowhere"))).toMatchObject({ state: "missing" });
    const legacy = await dir();
    await writeFile(join(legacy, "a.csv"), "a\n");
    expect(await inspectInputs(legacy)).toEqual({ state: "missing", detail: "没有输入清单" });
    expect(await inspectInputs(null)).toEqual({ state: "none" });
    expect(await snapshotInputsChecked(await dir(), join(await dir(), "empty"))).toEqual({ state: "none" });
    expect(await snapshotInputsChecked(join(from, "no-such-folder"), join(await dir(), "absent"))).toEqual({ state: "none" });
  });

  it("copies a frozen case's inputs only when they still match, and only the listed files", async () => {
    const from = await dir(), snap = join(await dir(), "snap");
    await writeFile(join(from, "a.csv"), "a\n");
    const { digest } = await snapshotInputsChecked(from, snap);
    const run = await dir();
    expect(await copyFrozenInputs(snap, digest!, run)).toEqual({ ok: true });
    expect(await readdir(run)).toEqual(["a.csv"]);
    expect(await copyFrozenInputs(snap, "0".repeat(64), await dir())).toMatchObject({ ok: false, state: "digest_mismatch" });
    await writeFile(join(snap, "a.csv"), "swapped\n");
    expect(await copyFrozenInputs(snap, digest!, await dir())).toMatchObject({ ok: false, state: "digest_mismatch" });
  });

  it("a candidate can do no more than the version it replaces", () => {
    const base = spec();
    expect(widens(base, spec())).toBe(false);
    expect(widens(base, spec({ tools: { allow: ["native:read"], deny: [] } }))).toBe(false);
    expect(widens(base, spec({ tools: { allow: ["native:read", "native:write", "native:shell"], deny: [] } }))).toBe(true);
    expect(widens(spec({ tools: { allow: ["native:read"], deny: ["mcp:browser:*"] } }), spec({ tools: { allow: ["native:read"], deny: [] } }))).toBe(true);
    expect(widens(base, spec({ moniTools: ["api_call"] }))).toBe(true);
    expect(widens(base, spec({ folder: "home" }))).toBe(true);
    // Found by wiring it into driveVersion (B2): a stored spec without deny (or allow) is read as empty, never thrown on.
    const bare = { tools: { allow: ["native:read"] }, folder: "workspace" } as unknown as SubBotSpec;
    expect(widens(bare, bare)).toBe(false);
    expect(widens(bare, spec({ tools: { allow: ["native:read"], deny: [] } }))).toBe(false);
    expect(widens(spec({ tools: { allow: ["native:read"], deny: ["native:bash"] } }), bare)).toBe(true);
    expect(toolsDigest(bare)).toBe(toolsDigest({ tools: { allow: ["native:read"], deny: [] }, folder: "workspace" }));
  });
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("飞轮 B: candidate activation (database)", () => {
  const schema = "flyb_act_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema, max: 8 });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const q = async <T extends object>(sql: string, args: unknown[] = []) => (await tx(t => t.query<T>(sql, args))).rows;
  const roots: string[] = [];
  let n = 0;

  /** A sub-Bot with v1 in service (epoch 1), or one still in its trial with nothing in service. */
  const makeBot = async (trial = false) => {
    const id = randomUUID(), capability = `act-${++n}`;
    await q(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes)
      VALUES ($1,$2,$3,$4,$5,'合表','合并表格',$6,60)`, [...keys, id, capability, trial ? "TRIAL" : "ACTIVE"]);
    if (!trial) {
      await q(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
        VALUES ($1,$2,$3,$4,1,$5,$6::jsonb,'h1','ACTIVE')`, [...keys, id, randomUUID(), JSON.stringify(spec())]);
      await q("UPDATE monitor_managed_bots SET active_version=1 WHERE id=$1", [id]);
    }
    return { id, capability };
  };
  /** A candidate inserted the way improve / bot_configure insert one: the trigger records what it was made against. */
  const candidate = async (botId: string, v: number, s: SubBotSpec = spec()) => {
    const upstream = randomUUID();
    await q(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,parent_version,spec,spec_hash,status)
      VALUES ($1,$2,$3,$4,$5,$6,1,$7::jsonb,$8,'CANDIDATE')`, [...keys, botId, v, upstream, JSON.stringify(s), "h" + v]);
    return upstream;
  };
  const run = (botId: string, v: number, kind: "trial" | "sample", status: string, sampleId: string | null = null) =>
    q(`INSERT INTO monitor_managed_bot_runs (organization_id,project_id,user_id,id,managed_bot_id,version,kind,sample_id,send_id,status,finished_at,evidence)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp(),'[]'::jsonb)`, [...keys, randomUUID(), botId, v, kind, sampleId, "s_" + randomUUID(), status]);
  const sample = async (botId: string, capability: string, prompt: string, opts: { replay?: string; inputs?: string | null; at?: number } = {}) => {
    const id = randomUUID();
    await q(`INSERT INTO monitor_managed_bot_samples (organization_id,project_id,user_id,id,managed_bot_id,kind,prompt,checks,capability,checks_hash,inputs_path,replay_use,created_at)
      VALUES ($1,$2,$3,$4,$5,'miss',$6,$7::jsonb,$8,$9,$10,$11,clock_timestamp()+$12*interval '1 second')`,
      [...keys, id, botId, prompt, JSON.stringify([{ kind: "file_exists", path: "out.csv" }]), capability, "1".repeat(64), opts.inputs ?? null,
        opts.replay ?? "origin_only", opts.at ?? 0]);
    return id;
  };
  /** A real task whose row selection failed, and the miss sample runner.check made of it (prompt, frozen checks, source). */
  const missedSelection = async (botId: string, capability: string, detail: string, extraResults: { name: string; ok: boolean }[] = [],
    extraChecks: Check[] = [], requirement = ORIGINAL) => {
    const taskId = (await tx(t => acceptTask(t, { requestId: randomUUID(), message: requirement }, null))).task.id;
    const checks: Check[] = [selectionForTask(ORIGINAL) as SelectionCheck, ...extraChecks];
    await q(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
      VALUES ($1,$2,$3,$4,1,$5::jsonb,2,'/Users/demo/客户A')`, [...keys, taskId, JSON.stringify(checks)]);
    await q(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,managed_bot_id,managed_version,verdict,checks)
      VALUES ($1,$2,$3,$4,$5,1,1,$6,1,'FAILED',$7::jsonb)`, [...keys, randomUUID(), taskId, botId,
      JSON.stringify([{ name: selectionName, ok: false, detail }, ...extraResults])]);
    const id = randomUUID();
    await q(`INSERT INTO monitor_managed_bot_samples (organization_id,project_id,user_id,id,managed_bot_id,kind,prompt,checks,source_task_id,source_revision,capability,checks_hash)
      VALUES ($1,$2,$3,$4,$5,'miss',$6,$7::jsonb,$8,1,$9,$10)`, [...keys, id, botId, SAMPLE_PREFIX + "按要求合并客户表", JSON.stringify(checks), taskId, capability, requestDigest(checks)]);
    return { task: taskId, sample: id };
  };
  const ready = async (botId: string, v: number) => {
    expect(await freezeSuite(database, user, botId, v)).toMatchObject({ suite: expect.any(Object) });
    await run(botId, v, "trial", "PASSED");
  };
  const state = async (botId: string) => (await q<{ active_version: number | null; activation_epoch: string }>(
    "SELECT active_version,activation_epoch FROM monitor_managed_bots WHERE id=$1", [botId]))[0]!;
  const status = async (botId: string, v: number) => (await q<{ status: string }>(
    "SELECT status FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=$2", [botId, v]))[0]!.status;
  /** Run writers together after they all wait on the sub-Bot's row (a lock the test holds), then let them go. */
  const together = async <T>(botId: string, writers: (() => Promise<T>)[]): Promise<T[]> => {
    const gate = await pool.connect();
    try {
      await gate.query("BEGIN");
      await gate.query("SELECT 1 FROM monitor_managed_bots WHERE id=$1 FOR UPDATE", [botId]);
      const all = Promise.all(writers.map(w => w()));
      for (;;) {
        const w = (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`)).rows[0]!.n;
        if (w >= writers.length) break;
      }
      await gate.query("COMMIT");
      return await all;
    } finally { gate.release(); }
  };

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    await tx(ensureMainSession);
  }, 60_000);
  afterAll(async () => {
    for (const d of roots) await rm(d, { recursive: true, force: true });
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  // Experiment "siblings": on the base, v3 then the late v2 left v2 in service.
  it("two candidates of one base finishing in reverse order: v3 goes in, the late v2 expires, and stays out after a rollback to v1", async () => {
    const { id } = await makeBot();
    expect(await state(id)).toEqual({ active_version: 1, activation_epoch: "1" });
    await candidate(id, 2);
    await candidate(id, 3);
    expect(await q("SELECT version,base_version,base_epoch FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version>1 ORDER BY version", [id]))
      .toEqual([{ version: 2, base_version: 1, base_epoch: "1" }, { version: 3, base_version: 1, base_epoch: "1" }]);
    await ready(id, 2);
    await ready(id, 3);
    expect(await tx(t => activate(t, id, 3))).toEqual({ state: "activated", previous: 1, epoch: 2, expired: [2] });
    expect(await tx(t => activate(t, id, 2))).toMatchObject({ state: "expired" });
    expect(await state(id)).toEqual({ active_version: 3, activation_epoch: "2" });
    expect(await tx(t => rollbackTo(t, id, 1))).toEqual({ from: 3, to: 1, epoch: 3, expired: [] });
    expect(await tx(t => activate(t, id, 2))).toMatchObject({ state: "expired" });
    expect([await status(id, 1), await status(id, 2), await status(id, 3)]).toEqual(["ACTIVE", "REJECTED", "RETIRED"]);
    // A candidate no path expired (any code that moves active_version without activation.ts, such as today's promote and
    // rollback) is still refused by the epoch, which the trigger counted up.
    await candidate(id, 4);
    await q("UPDATE monitor_managed_bots SET active_version=3 WHERE id=$1", [id]);
    await q("UPDATE monitor_managed_bots SET active_version=1 WHERE id=$1", [id]);
    expect(await state(id)).toEqual({ active_version: 1, activation_epoch: "5" });
    await ready(id, 4);
    expect(await status(id, 4)).toBe("CANDIDATE");
    expect(await tx(t => activate(t, id, 4))).toMatchObject({ state: "expired", reason: expect.stringContaining("换过版本") });
    expect(await q<{ action: string }>(`SELECT action FROM audit_log WHERE object_id=$1 AND action LIKE 'managed_bot.version.%' ORDER BY occurred_at,id`, [id]))
      .toEqual(expect.arrayContaining([{ action: "managed_bot.version.promoted" }, { action: "managed_bot.version.expired" }, { action: "managed_bot.version.rollback" }]));
  });

  it("a completion delivered twice switches once; a candidate of the version now in service goes in", async () => {
    const { id } = await makeBot();
    await candidate(id, 2);
    await ready(id, 2);
    expect(await tx(t => activate(t, id, 2))).toMatchObject({ state: "activated", epoch: 2 });
    expect(await tx(t => activate(t, id, 2))).toEqual({ state: "already" });
    expect(await state(id)).toEqual({ active_version: 2, activation_epoch: "2" });
    await candidate(id, 3);
    await ready(id, 3);
    expect(await tx(t => activate(t, id, 3))).toMatchObject({ state: "activated", previous: 2, epoch: 3 });
    // v2 was switched in once and replaced since: a late duplicate for it changes nothing.
    expect(await tx(t => activate(t, id, 2))).toEqual({ state: "already" });
    expect(await q<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE object_id=$1 AND action='managed_bot.version.promoted'`, [id])).toEqual([{ n: 2 }]);
  });

  it("two candidates at once, and one candidate twice at once: exactly one switch", async () => {
    const { id } = await makeBot();
    await candidate(id, 2);
    await candidate(id, 3);
    await ready(id, 2);
    await ready(id, 3);
    const both = await together(id, [() => tx(t => activate(t, id, 2)), () => tx(t => activate(t, id, 3))]);
    expect(both.map(r => r.state).sort()).toEqual(["activated", "expired"]);
    expect((await state(id)).activation_epoch).toBe("2");
    await candidate(id, 4);
    await ready(id, 4);
    const twice = await together(id, [() => tx(t => activate(t, id, 4)), () => tx(t => activate(t, id, 4))]);
    expect(twice.map(r => r.state).sort()).toEqual(["activated", "already"]);
    expect(await state(id)).toEqual({ active_version: 4, activation_epoch: "3" });
  });

  it("a sub-Bot disabled while its candidate ran is never switched in", async () => {
    const { id } = await makeBot();
    await candidate(id, 2);
    await ready(id, 2);
    // bot_disable (handlers.disableBot) takes every version to reclaim and the Bot to RECLAIMED.
    await q("UPDATE monitor_managed_bot_versions SET status='RECLAIMING' WHERE managed_bot_id=$1", [id]);
    await q("UPDATE monitor_managed_bots SET status='RECLAIMED' WHERE id=$1", [id]);
    expect(await tx(t => activate(t, id, 2))).toEqual({ state: "expired", reason: "子 Bot 已停用或回收" });
    expect(await state(id)).toEqual({ active_version: 1, activation_epoch: "1" });
  });

  it("the first version goes in only while nothing is in service; a rival first version expires", async () => {
    const { id } = await makeBot(true);
    await q(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
      VALUES ($1,$2,$3,$4,1,$5,$6::jsonb,'h1','CANDIDATE'),($1,$2,$3,$4,2,$7,$6::jsonb,'h2','CANDIDATE')`, [...keys, id, randomUUID(), JSON.stringify(spec()), randomUUID()]);
    expect(await q("SELECT base_version,base_epoch FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 ORDER BY version", [id]))
      .toEqual([{ base_version: null, base_epoch: "0" }, { base_version: null, base_epoch: "0" }]);
    await ready(id, 1);
    await ready(id, 2);
    expect(await tx(t => activate(t, id, 1))).toEqual({ state: "activated", previous: null, epoch: 1, expired: [2] });
    expect(await tx(t => activate(t, id, 2))).toMatchObject({ state: "expired" });
  });

  it("a version made before 087 (no base) is never switched in, and cannot be frozen", async () => {
    const { id } = await makeBot();
    await pool.query(`ALTER TABLE ${schema}.monitor_managed_bot_versions DISABLE TRIGGER monitor_managed_bot_version_base`);
    try { await candidate(id, 2); } finally { await pool.query(`ALTER TABLE ${schema}.monitor_managed_bot_versions ENABLE TRIGGER monitor_managed_bot_version_base`); }
    expect(await freezeSuite(database, user, id, 2)).toEqual({ gone: "这个版本在 087 之前创建，没有启用依据" });
    expect(await tx(t => activate(t, id, 2))).toMatchObject({ state: "expired", reason: expect.stringContaining("087 之前") });
  });

  // Experiment "sameChecksDifferentCases": on the base v4 passed with its older case failing.
  it("the same checks with another case are two required cases: the old failing one is never pushed out by a newer passing one", async () => {
    const { id, capability } = await makeBot();
    const older = await sample(id, capability, "合并 1 月的两张表", { replay: "isolated_replay", at: -10 });
    const newer = await sample(id, capability, "合并 2 月的两张表", { replay: "isolated_replay" });
    await candidate(id, 2);
    const frozen = await freezeSuite(database, user, id, 2) as { suite: Suite };
    expect(frozen.suite.cases.map(c => [c.key, c.layer, c.replay])).toEqual([["trial", "trial", "allowed"], [older, "regression", "allowed"], [newer, "regression", "allowed"]]);
    await run(id, 2, "trial", "PASSED");
    await run(id, 2, "sample", "FAILED", older);
    await run(id, 2, "sample", "PASSED", newer);
    expect(await tx(t => suiteVerdict(t, id, 2))).toMatchObject({ state: "fail" });
    expect(await tx(t => activate(t, id, 2))).toMatchObject({ state: "failed" });
    expect(await state(id)).toEqual({ active_version: 1, activation_epoch: "1" });
  });

  it("the list is frozen once: a sample added later waits for the next candidate, and the stored list cannot be edited", async () => {
    const { id, capability } = await makeBot();
    await candidate(id, 2);
    const first = await freezeSuite(database, user, id, 2) as { suite: Suite };
    await sample(id, capability, "后来才入库的样本", { replay: "isolated_replay" });
    expect(await freezeSuite(database, user, id, 2)).toEqual(first);
    await expect(q("UPDATE monitor_managed_bot_versions SET suite='{}'::jsonb WHERE managed_bot_id=$1 AND version=2", [id])).rejects.toThrow(/frozen/);
    await expect(q("UPDATE monitor_managed_bot_versions SET base_epoch=99 WHERE managed_bot_id=$1 AND version=2", [id])).rejects.toThrow(/frozen/);
    const [row] = await q<{ suite_digest: string }>("SELECT suite_digest FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=2", [id]);
    expect(row!.suite_digest).toBe(requestDigest(first.suite));
    await candidate(id, 3);
    expect(((await freezeSuite(database, user, id, 3)) as { suite: Suite }).suite.cases).toHaveLength(2);
  });

  // B2 policy 2: replacing a version in service, a required historical case that cannot run holds and rejects it.
  it("a replacement whose historical case cannot run is held and rejected, naming the case and why; the sample stays as it was; the old version serves", async () => {
    const { id, capability } = await makeBot();
    const real = await sample(id, capability, "合并客户表（来自真实任务）");
    const before = await q("SELECT * FROM monitor_managed_bot_samples WHERE id=$1", [real]);
    const upstream = await candidate(id, 2);
    const { suite } = await freezeSuite(database, user, id, 2) as { suite: Suite };
    const c = suite.cases.find(x => x.key === real)!;
    expect(c).toMatchObject({ required: true, replay: "forbidden" });
    expect(caseRunnable(c)).toEqual({ ok: false, why: "历史样本默认不拿去二次执行（不是选行检查，不造虚构等价样本）" });
    await run(id, 2, "trial", "PASSED");
    const held = await tx(t => activate(t, id, 2));
    expect(held).toEqual({ state: "held", reason: expect.stringMatching(/^缺测 1 例（替换在用版本前必须测过）：样本 .{8}.*历史样本默认不拿去二次执行/) });
    expect((held as { reason: string }).reason).toContain(real.slice(0, 8));
    // REJECTED with the reason, so the sweep reclaims its upstream Bot; the sample row is untouched; v1 still serves.
    expect(await q("SELECT status,reason,held_at IS NOT NULL AS held,expired_at FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=2", [id]))
      .toEqual([{ status: "REJECTED", reason: (held as { reason: string }).reason, held: true, expired_at: null }]);
    expect(await q("SELECT * FROM monitor_managed_bot_samples WHERE id=$1", [real])).toEqual(before);
    expect(await state(id)).toEqual({ active_version: 1, activation_epoch: "1" });
    expect(await tx(t => activate(t, id, 2))).toEqual(held);
    expect(await q<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE object_id=$1 AND action='managed_bot.version.held'`, [id])).toEqual([{ n: 1 }]);
    // Recorded as not run, once, in the version's trial list: still 缺测 with its reason. It is no run row (nothing was sent,
    // and the day's task budget counts run rows), and no run exists under the send_id driveVersion would use.
    for (let i = 0; i < 2; i++) await tx(t => recordCaseNotRun(t, id, 2, c, "历史样本默认不拿去二次执行"));
    expect((await q<{ trial: { key: string; verdict: string; why: string }[] }>("SELECT trial FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=2", [id]))[0]!
      .trial.filter(t => t.verdict === "NOT_RUN")).toEqual([expect.objectContaining({ key: real, why: "历史样本默认不拿去二次执行" })]);
    expect(await q("SELECT 1 FROM monitor_managed_bot_runs WHERE send_id=$1", [caseSendId(upstream, real)])).toEqual([]);
    expect(await tx(t => suiteVerdict(t, id, 2))).toMatchObject({ state: "held", cases: expect.arrayContaining([{ key: real, outcome: "not_run", why: "历史样本默认不拿去二次执行" }]) });
  });

  // B2 policy 1 (design 7.3 「无安全旧版时退到基础流程」): with nothing in service, a historical case that cannot run is a gap, not a stop.
  it("a first version with historical cases that cannot run goes in; each gap is written to its reason and the audit", async () => {
    const { id, capability } = await makeBot(true);
    const real = await sample(id, capability, "合并客户表（来自真实任务）");
    const before = await q("SELECT * FROM monitor_managed_bot_samples WHERE id=$1", [real]);
    await q(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
      VALUES ($1,$2,$3,$4,1,$5,$6::jsonb,'h1','CANDIDATE')`, [...keys, id, randomUUID(), JSON.stringify(spec())]);
    const { suite } = await freezeSuite(database, user, id, 1) as { suite: Suite };
    expect(suite.cases.find(x => x.key === real)).toMatchObject({ required: false, replay: "forbidden" });
    expect(await tx(t => activate(t, id, 1))).toMatchObject({ state: "pending" });
    await run(id, 1, "trial", "PASSED");
    const notSelection = "历史样本默认不拿去二次执行（不是选行检查，不造虚构等价样本）";
    expect(await tx(t => suiteVerdict(t, id, 1))).toMatchObject({ state: "pass", missing: [], gaps: [{ key: real, why: notSelection }] });
    expect(await tx(t => activate(t, id, 1))).toMatchObject({ state: "activated", previous: null });
    const [v] = await q<{ status: string; reason: string }>("SELECT status,reason FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=1", [id]);
    expect(v).toEqual({ status: "ACTIVE", reason: expect.stringMatching(/^首版启用，缺测 1 例历史样本（没有在用版本，不挡启用）：样本 .{8}/) });
    const [gaps] = await q<{ details: { version: number; missing: { key: string; why: string }[] } }>(
      `SELECT details FROM audit_log WHERE object_id=$1 AND action='managed_bot.version.gaps'`, [id]);
    expect(gaps!.details).toMatchObject({ version: 1, missing: [{ key: real, why: notSelection }] });
    expect(await q("SELECT * FROM monitor_managed_bot_samples WHERE id=$1", [real])).toEqual(before);
    // A failed historical case is still a failure, first version or not.
    const second = await makeBot(true);
    const ran = await sample(second.id, second.capability, "也来自真实任务");
    await q(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
      VALUES ($1,$2,$3,$4,1,$5,$6::jsonb,'h1','CANDIDATE')`, [...keys, second.id, randomUUID(), JSON.stringify(spec())]);
    await ready(second.id, 1);
    await run(second.id, 1, "sample", "FAILED", ran);
    expect(await tx(t => activate(t, second.id, 1))).toMatchObject({ state: "failed" });
  });

  // B2 policy 3: a failed row-selection sample gets a made-up equivalent (equivalent.ts), verified three ways, and stands in for it.
  it("a row-selection miss gets one made-up equivalent: it is a required, runnable case, the real one is covered, and the real sample is untouched", async () => {
    const { id, capability } = await makeBot();
    const { sample: real } = await missedSelection(id, capability, KEEP_DETAIL);
    const before = await q("SELECT * FROM monitor_managed_bot_samples WHERE id=$1", [real]);
    await candidate(id, 2);
    const { suite } = await freezeSuite(database, user, id, 2) as { suite: Suite };
    const [made] = await q<{ id: string; prompt: string; checks: { kind: string }[]; replay_use: string; source_task_id: string | null; inputs_path: string | null;
      equivalent: { version: number; covers: string[]; verified: string[] } }>(
      "SELECT id,prompt,checks,replay_use,source_task_id,inputs_path,equivalent FROM monitor_managed_bot_samples WHERE equivalent_of=$1", [real]);
    expect(made).toMatchObject({ replay_use: "isolated_replay", source_task_id: null, inputs_path: null, checks: [{ kind: "row_selection" }],
      equivalent: { version: 1, covers: [ITEMS.selectionKeep], verified: ["wrong_fails", "right_passes", "order_free"] } });
    for (const leak of ["merged.json", "r1|A", "2026-12-1", "|A|", "|B|"]) expect(made!.prompt).not.toContain(leak);
    expect(await q("SELECT * FROM monitor_managed_bot_samples WHERE id=$1", [real])).toEqual(before);
    expect(suite.cases.filter(c => c.layer !== "trial").map(c => [c.key, c.replay, c.required, c.coveredBy, c.equivalentOf])).toEqual([
      [real, "forbidden", false, made!.id, null], [made!.id, "allowed", true, null, real]]);
    expect(caseRunnable(suite.cases.find(c => c.key === made!.id)!)).toEqual({ ok: true });
    await run(id, 2, "trial", "PASSED");
    expect(await tx(t => activate(t, id, 2))).toMatchObject({ state: "pending" });
    await run(id, 2, "sample", "PASSED", made!.id);
    expect(await tx(t => activate(t, id, 2))).toMatchObject({ state: "activated" });
    // The next candidate reuses it; there is only ever one per real sample.
    await candidate(id, 3);
    const next = await freezeSuite(database, user, id, 3) as { suite: Suite };
    expect(next.suite.cases.map(c => c.key)).toEqual(["trial", real, made!.id]);
    expect(await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_managed_bot_samples WHERE equivalent_of=$1", [real])).toEqual([{ n: 1 }]);
    expect(await q<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE object_id=$1 AND action='managed_bot.sample.equivalent'`, [id])).toEqual([{ n: 1 }]);
  });

  it("keeps a case required if the originating requirement does not reproduce the frozen row check", async () => {
    const { id, capability } = await makeBot();
    const { sample: real } = await missedSelection(id, capability, KEEP_DETAIL, [], [], ORIGINAL.replace("取最新", "取最早"));
    await candidate(id, 2);
    const { suite } = await freezeSuite(database, user, id, 2) as { suite: Suite };
    expect(suite.cases.find(c => c.key === real)).toMatchObject({ required: true, why: expect.stringContaining("冻结") });
    expect(suite.cases.some(c => c.equivalentOf === real)).toBe(false);
  });

  it("the made-up equivalent reproduces the old miss: a candidate that fails it is rejected like one failing the real case", async () => {
    const { id, capability } = await makeBot();
    const { sample: real } = await missedSelection(id, capability, KEEP_DETAIL);
    await candidate(id, 2);
    const { suite } = await freezeSuite(database, user, id, 2) as { suite: Suite };
    const made = suite.cases.find(c => c.equivalentOf === real)!;
    await run(id, 2, "trial", "PASSED");
    await run(id, 2, "sample", "FAILED", made.sampleId);
    expect(await tx(t => activate(t, id, 2))).toMatchObject({ state: "failed" });
  });

  it("a row-selection miss that cannot be made up (a bad file, or other checks failing too) stays 缺测 and says why", async () => {
    const { id, capability } = await makeBot();
    const { sample: format } = await missedSelection(id, capability, "结果须为单个 JSON 对象，keep 和 review 是互不重复的行标字符串数组，ask 为 false。");
    const { sample: mixed } = await missedSelection(id, capability, KEEP_DETAIL, [{ name: "CSV 表头含 订单号（orders.csv）", ok: false }],
      [{ kind: "csv_header", path: "orders.csv", columns: ["订单号"] }]);
    await candidate(id, 2);
    const { suite } = await freezeSuite(database, user, id, 2) as { suite: Suite };
    expect(await q("SELECT 1 FROM monitor_managed_bot_samples WHERE equivalent_of=ANY($1::uuid[])", [[format, mixed]])).toEqual([]);
    expect(suite.cases.find(c => c.key === format)).toMatchObject({ required: true, why: expect.stringContaining("格式") });
    expect(suite.cases.find(c => c.key === mixed)).toMatchObject({ required: true, why: expect.stringContaining("非选行") });
    await run(id, 2, "trial", "PASSED");
    const held = await tx(t => activate(t, id, 2)) as { state: string; reason: string };
    expect(held).toMatchObject({ state: "held", reason: expect.stringMatching(/^缺测 2 例/) });
    expect(held.reason).toContain("格式");
    expect(held.reason).toContain("非选行");
  });

  it("a first version runs the made-up equivalent as well: it can run, so it is required", async () => {
    const { id, capability } = await makeBot(true);
    const { sample: real } = await missedSelection(id, capability, KEEP_DETAIL);
    await q(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
      VALUES ($1,$2,$3,$4,1,$5,$6::jsonb,'h1','CANDIDATE')`, [...keys, id, randomUUID(), JSON.stringify(spec())]);
    const { suite } = await freezeSuite(database, user, id, 1) as { suite: Suite };
    const made = suite.cases.find(c => c.equivalentOf === real)!;
    expect(made).toMatchObject({ required: true, replay: "allowed" });
    await run(id, 1, "trial", "PASSED");
    expect(await tx(t => activate(t, id, 1))).toMatchObject({ state: "pending" });
    await run(id, 1, "sample", "PASSED", made.sampleId);
    expect(await tx(t => activate(t, id, 1))).toMatchObject({ state: "activated" });
    expect(await q("SELECT 1 FROM audit_log WHERE object_id=$1 AND action='managed_bot.version.gaps'", [id])).toEqual([]);
  });

  it("inputs that are not whole hold the case; a deleted sample is 缺测; more required cases than the budget hold the switch", async () => {
    const { id, capability } = await makeBot();
    const from = await mkdtemp(join(tmpdir(), "flyb-case-")), snap = join(from + "-snap");
    roots.push(from, snap);
    await writeFile(join(from, "big.dat"), "");
    await truncate(join(from, "big.dat"), INPUT_LIMIT.bytes + 1);
    await snapshotInputsChecked(from, snap);
    const big = await sample(id, capability, "超限输入", { replay: "isolated_replay", inputs: snap });
    const gone = await sample(id, capability, "会被删的样本", { replay: "isolated_replay" });
    await candidate(id, 2);
    const { suite } = await freezeSuite(database, user, id, 2) as { suite: Suite };
    expect(suite.cases.find(c => c.key === big)).toMatchObject({ inputs: { state: "over_limit" } });
    expect(caseRunnable(suite.cases.find(c => c.key === big)!)).toMatchObject({ ok: false, why: expect.stringContaining("输入超出上限") });
    await q("DELETE FROM monitor_managed_bot_samples WHERE id=$1", [gone]);
    await run(id, 2, "trial", "PASSED");
    const verdict = await tx(t => suiteVerdict(t, id, 2));
    expect(verdict.cases).toEqual(expect.arrayContaining([expect.objectContaining({ key: gone, outcome: "not_run", why: "样本已不在" }),
      expect.objectContaining({ key: big, outcome: "not_run" })]));
    expect(verdict.state).toBe("held");

    const many = await makeBot();
    for (let i = 0; i < MAX_SUITE_CASES; i++) await sample(many.id, many.capability, "样本 " + i, { replay: "isolated_replay", at: i });
    await candidate(many.id, 2);
    const big13 = await freezeSuite(database, user, many.id, 2) as { suite: Suite };
    expect(big13.suite).toMatchObject({ overBudget: 1 });
    expect(big13.suite.cases).toHaveLength(MAX_SUITE_CASES + 1);
    await run(many.id, 2, "trial", "PASSED");
    for (const c of big13.suite.cases.filter(x => x.sampleId)) await run(many.id, 2, "sample", "PASSED", c.sampleId);
    expect(await tx(t => activate(t, many.id, 2))).toMatchObject({ state: "held", reason: expect.stringContaining("超过上限") });
  });

  it("a candidate that can do more than the version in service needs the owner; with the owner's approval it goes in", async () => {
    const { id } = await makeBot();
    await candidate(id, 2, spec({ tools: { allow: ["native:read", "native:write", "native:shell"], deny: [] } }));
    await ready(id, 2);
    expect(await tx(t => activate(t, id, 2))).toMatchObject({ state: "failed", reason: expect.stringContaining("要主人确认") });
    expect(await tx(t => activate(t, id, 2, { allowWidening: true }))).toMatchObject({ state: "activated" });
  });

  it("a frozen list whose digest no longer matches is held, never passed", async () => {
    const { id } = await makeBot();
    await candidate(id, 2);
    await ready(id, 2);
    await pool.query(`ALTER TABLE ${schema}.monitor_managed_bot_versions DISABLE TRIGGER monitor_managed_bot_version_frozen`);
    try { await q(`UPDATE monitor_managed_bot_versions SET suite=jsonb_set(suite,'{cases}','[]'::jsonb) WHERE managed_bot_id=$1 AND version=2`, [id]); }
    finally { await pool.query(`ALTER TABLE ${schema}.monitor_managed_bot_versions ENABLE TRIGGER monitor_managed_bot_version_frozen`); }
    expect(await tx(t => activate(t, id, 2))).toEqual({ state: "held", reason: "试跑清单和冻结时的摘要不一致" });
  });
});
