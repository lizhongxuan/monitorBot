import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sourceSteps } from "../routes/monitor/native-run.ts";
import { seedLocalFixture } from "./seed.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import { acceptTask, ensureMainSession, getTask, taskChanges } from "./tasks.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { planProblemLine, stepRecord, workFor } from "./work-items.ts";
import { PLAN_FAILED } from "./managed-bots/runner.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };

describe("work items: plain words for a refused plan", () => {
  it("says what was wrong without the validator's terms, at most two reasons", () => {
    expect(planProblemLine(["title 必填：给主人看的短标题，概括这件事"])).toBe("没给这件事起名");
    expect(planProblemLine(["回复里没有可解析的 JSON 对象"])).toBe("回复不是能读的安排");
    expect(planProblemLine(["acceptance.checks[0]: text 需要 1 到 200 字", "subBot.capabilities 的第一个必须等于 capability", "brief 最多 4000 字"]))
      .toBe("第 1 项验收条件要匹配的文字必须为 1 到 200 字；子 Bot 的首要能力与任务要求不一致");
    expect(planProblemLine([])).toBe("回复不能用");
    for (const p of ["capability 必须是小写连字符标签", "tools.allow 超出授权范围：native:shell"]) expect(planProblemLine([p])).not.toMatch(/capability|tools|JSON/);
  });
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("work items (database)", () => {
  const schema = "work_items_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const run = (sql: string, args: unknown[] = []) => tx(t => t.query(sql, args));
  const task = async (message: string) => (await tx(t => acceptTask(t, { requestId: randomUUID(), message }, null))).task.id;
  const plan = (taskId: string, seq: number, status: string, extra: { output?: unknown; error?: string } = {}) => run(
    `INSERT INTO monitor_task_plans (organization_id,project_id,user_id,id,task_id,task_revision,purpose,round,seq,send_id,status,output,error)
      VALUES ($1,$2,$3,$4,$5,1,'assign',0,$6,$7,$8,$9::jsonb,$10)`,
    [ORG, PROJECT, USER, randomUUID(), taskId, seq, "plan_" + randomUUID(), status, extra.output ? JSON.stringify(extra.output) : null, extra.error ?? null]);
  const step = (at: number, label: string, target?: string) => ({ at, label, ...(target ? { target } : {}) });

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    await tx(ensureMainSession);
  }, 60_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("分派前的规划单独更新时，增量列表也能区分等待、运行和断线", async () => {
    const id = await task("整理订单表");
    await plan(id, 1, "SENDING");
    const initial = await tx(t => taskChanges(t));
    const queued = initial.items.find(i => i.id === id)!;
    expect(queued.status).toBe("QUEUED");
    expect(queued.work?.latest).toMatchObject({ status: "waiting", title: "等待安排" });
    const poll = async (cursor: string) => {
      const delta = await tx(t => taskChanges(t, cursor));
      const rows = delta.items.filter(i => i.id === id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "QUEUED", updatedAt: queued.updatedAt });
      expect(rows[0]?.work?.latest).toEqual((await tx(t => workFor(t, [id], "moni"))).get(id)?.latest);
      return { cursor: delta.cursor, latest: rows[0]?.work?.latest };
    };
    await run("UPDATE monitor_task_plans SET status='SENT',updated_at=clock_timestamp() WHERE task_id=$1", [id]);
    const sent = await poll(initial.cursor);
    expect(sent.latest).toMatchObject({ status: "running", actor: "moni", title: "正在安排怎么做（第 1 次）" });
    await run("UPDATE monitor_task_plans SET offline_since=clock_timestamp() WHERE task_id=$1", [id]);
    const offline = await poll(sent.cursor);
    expect(offline.latest).toMatchObject({ status: "waiting", title: "等待助手重新连接" });
    await run("UPDATE monitor_task_plans SET offline_since=NULL,status='DONE',updated_at=clock_timestamp() WHERE task_id=$1", [id]);
    expect((await poll(offline.cursor)).latest?.status).toBe("done");
  });

  it("只把当前版本已经开始的试跑和返工算作正在进行", async () => {
    const id = await task("整理销售记录"), bot = randomUUID();
    await plan(id, 1, "DONE", { output: { value: { plan: { capability: "sales" } } } });
    await run(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes,creator_task_id)
      VALUES ($1,$2,$3,$4,'sales','销售助手','汇总销售记录','TRIAL',60,$5)`, [ORG, PROJECT, USER, bot, id]);
    await run(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
      VALUES ($1,$2,$3,$4,1,$5,'{}'::jsonb,'h','ACTIVE')`, [ORG, PROJECT, USER, bot, randomUUID()]);
    await run(`INSERT INTO monitor_managed_bot_runs (organization_id,project_id,user_id,id,managed_bot_id,version,kind,send_id,status)
      VALUES ($1,$2,$3,$4,$5,1,'trial',$6,'SENDING')`, [ORG, PROJECT, USER, randomUUID(), bot, randomUUID()]);
    const latest = async () => (await tx(t => getTask(t, id)))?.work?.latest;
    expect(await latest()).toMatchObject({ status: "waiting", title: "等待试跑" });
    await run("UPDATE monitor_managed_bot_runs SET status='RUNNING' WHERE managed_bot_id=$1", [bot]);
    expect(await latest()).toMatchObject({ status: "running", title: "正在试跑" });
    await run(`INSERT INTO monitor_task_plans (organization_id,project_id,user_id,id,task_id,task_revision,purpose,round,seq,send_id,status)
      VALUES ($1,$2,$3,$4,$5,1,'improve',1,1,$6,'SENT')`, [ORG, PROJECT, USER, randomUUID(), id, randomUUID()]);
    expect(await latest()).toMatchObject({ status: "running", title: "正在想怎么返工（第 1 次）" });
    await run("UPDATE monitor_tasks SET revision=2 WHERE id=$1", [id]);
    await run(`INSERT INTO monitor_task_revisions (organization_id,project_id,user_id,task_id,revision,spec,request_id)
      VALUES ($1,$2,$3,$4,2,'只整理本周记录',$5)`, [ORG, PROJECT, USER, id, randomUUID()]);
    expect(await latest()).toMatchObject({ status: "done", title: "按你改的要求重做（第 2 版）" });
  });

  it("resolves lookup steps only through the matching turn in the task's source chat", async () => {
    const chat = await tx(ensureMainSession), turn = randomUUID(), id = await task("查最近的新闻");
    const line = "b".repeat(32);
    await run("UPDATE monitor_chats SET thread_id='source-thread' WHERE id=$1", [chat]);
    await run(`INSERT INTO monitor_chat_turns
      (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'查最近的新闻','READY','已查到')`, [ORG, PROJECT, USER, chat, turn, randomUUID(), "x".repeat(64)]);
    await run(`UPDATE monitor_tasks SET attempt=1,parent_chat_id=$2,native_run=$3::jsonb WHERE id=$1`, [id, chat,
      JSON.stringify({mainTurn: turn, steps: [step(1, "收到请求"), { ...step(2, "搜索网页", "新闻"), tool: "web_search", id: line, result: "成功" },
        step(3, "回复进度"), step(4, "已返回结果")]})]);
    const work = (await tx(t => workFor(t, [id], "moni"))).get(id)!;
    const items = work.groups.flatMap(g => g.items).filter(i => i.kind === "step");
    expect(items.map(i => i.id)).toEqual(["step:1:1:2","step:1:1:3"]);
    const list = (await tx(t => workFor(t, [id], "moni", false))).get(id)!;
    expect(list.total).toBe(work.total);
    expect(list.latest).toEqual(work.latest);
    expect(items[0]?.detail).toMatchObject({hasCall: true, outcome: "成功"});
    expect(await tx(t => stepRecord(t, id, "step:1:1:2"))).toEqual({thread: "source-thread", line});
    await run(`UPDATE monitor_tasks SET native_run=jsonb_set(native_run,'{mainTurn}',to_jsonb($2::text)) WHERE id=$1`, [id,randomUUID()]);
    expect((await tx(t => stepRecord(t, id, "step:1:1:2")))?.thread).toBeNull();
  });

  it("keeps a stopped plan's actual cause even when a title arrives later", async () => {
    const id = await task("记录一次启动失败");
    await plan(id, 1, "FAILED", {error:"这一轮没能开始：模型服务没有登录，或者登录已过期。"});
    await run("UPDATE monitor_tasks SET status='FAILED',summary=$2 WHERE id=$1",[id,PLAN_FAILED]);
    await run(`INSERT INTO monitor_task_plans (organization_id,project_id,user_id,id,task_id,task_revision,purpose,round,seq,send_id,status,output)
      VALUES ($1,$2,$3,$4,$5,1,'title',0,1,$6,'DONE','{"value":"启动问题"}')`,
      [ORG, PROJECT, USER, randomUUID(), id, "plan_" + randomUUID()]);
    const work = (await tx(t => workFor(t, [id], "moni"))).get(id)!;
    expect(work.latest?.line).toContain("登录");
    expect(work.latest?.line).not.toContain("6 次");
    expect(work.groups[0]?.items.find(i => i.kind === "plan")?.line).toContain("登录");
    expect((await tx(t => getTask(t, id)))?.summary).toBe(work.latest?.line);
  });

  it("shows the rejected literal and the corrected plan's independent checks", async () => {
    const id = await task("生成一份随机 CSV");
    const reason = "acceptance.checks[2]: file_contains 的 text「id,city」在需求和输入文件里都没有原样出现。不要猜产物里的文字";
    await plan(id, 1, "INVALID", { error: JSON.stringify([reason]) });
    const first = async () => (await tx(t => workFor(t, [id], "moni"))).get(id)!.groups[0]!.items.find(i => i.kind === "plan")!;
    expect((await first()).title).toBe("第 1 次方案未通过检查");
    await plan(id, 2, "DONE", { output: { value: { plan: { capability: "csv", brief: "生成随机 CSV" } } } });
    const checks = [{ name: "文件存在 sample.csv", ok: true }, { name: "CSV 表头含 id、city（sample.csv）", ok: true }];
    await run(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
      VALUES ($1,$2,$3,$4,1,'[{"kind":"file_exists","path":"sample.csv"}]'::jsonb,1,'/tmp/x')`, [ORG, PROJECT, USER, id]);
    await run(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,verdict,checks)
      VALUES ($1,$2,$3,$4,$5,1,1,'PASSED',$6::jsonb)`, [ORG, PROJECT, USER, randomUUID(), id, JSON.stringify(checks)]);
    expect(await first()).toMatchObject({
      title: "第 1 次方案未通过检查（已修正）", line: "第 3 项验收条件要求逐字匹配「id,city」，但需求和输入文件中没有这段原文",
      detail: { text: "第 2 次方案通过了检查。", checks, raw: [reason] },
    });
  });

  it("a task moni could not plan shows each of the six tries and why, and the list row's line is the last item", async () => {
    const id = await task("你帮我写个五子棋的游戏");
    const problems = [["title 必填：给主人看的短标题，概括这件事"], ["回复里没有可解析的 JSON 对象"], ["brief 最多 4000 字"],
      ["acceptance.checks[0]: text 需要 1 到 200 字"], ["subBot.capabilities 的第一个必须等于 capability"], ["title 必填"]];
    for (const [i, p] of problems.entries()) await plan(id, i + 1, "INVALID", { error: JSON.stringify(p) });
    await run(`UPDATE monitor_tasks SET status='FAILED',summary=$2 WHERE id=$1`, [id, PLAN_FAILED]);
    const work = (await tx(t => workFor(t, [id], "moni"))).get(id)!;
    expect(work.groups).toHaveLength(1);
    const [moni] = work.groups;
    expect(moni!.actor).toEqual({ kind: "main", name: "moni", botId: null });
    expect(moni!.items.map(i => i.title)).toEqual(["接下这件事", ...[1, 2, 3, 4, 5, 6].map(n => `第 ${n} 次方案未通过检查`), "没做成，告诉你了"]);
    expect(moni!.items.slice(1, 7).map(i => i.line)).toEqual(["没给这件事起名", "回复不是能读的安排", "任务简报超过了 4000 字",
      "第 1 项验收条件要匹配的文字必须为 1 到 200 字", "子 Bot 的首要能力与任务要求不一致", "没给这件事起名"]);
    expect(moni!.items.slice(1, 7).every(i => i.status === "failed" && i.detail?.raw?.length === 1)).toBe(true);
    expect(moni!.items[0]!.line).toBe("你帮我写个五子棋的游戏");
    expect(work.total).toBe(8);
    expect(work.latest).toMatchObject({ actor: "moni", title: "没做成，告诉你了", status: "failed" });
    // One number: the list row and the task read carry the same total and newest item as the task page.
    const listed = (await tx(t => taskChanges(t))).items.find(t => t.id === id)!;
    expect(listed.work).toEqual({ total: 8, latest: work.latest });
    expect((await tx(t => getTask(t, id)))!.work).toEqual(listed.work);
  });

  it("groups moni and each sub-Bot, keeps an earlier attempt's steps and counts them as the sub-session does", async () => {
    const id = await task("在订单导出 CSV 里加客户名称列");
    const bot = randomUUID();
    await run(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes,creator_task_id)
      VALUES ($1,$2,$3,$4,'order-export','导出助手','改导出脚本','ACTIVE',60,$5)`, [ORG, PROJECT, USER, bot, id]);
    await plan(id, 1, "DONE", { output: { value: { plan: { capability: "order-export", title: "订单导出加客户名称列",
      brief: "要做什么：在订单导出里加客户名称列\n怎么算做完：导出测试通过", checks: [{ kind: "csv_header", path: "orders.csv" }] }, spec: { name: "导出助手" } } } });
    // Attempt 1: three steps, then a failed acceptance; attempt 2 (rework) has two so far.
    await run(`UPDATE monitor_tasks SET status='RUNNING',owner_kind='sub',managed_bot_id=$2,attempt=1,native_run=$3::jsonb WHERE id=$1`,
      [id, bot, JSON.stringify({ since: 1, steps: [step(1_000, "读取文件", "orders.ts"), step(2_000, "写入文件", "orders.ts"), step(3_000, "运行命令", "npm test")] })]);
    await run(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
      VALUES ($1,$2,$3,$4,1,'[{"kind":"file_exists","path":"orders.csv"}]'::jsonb,2,'/tmp/x')`, [ORG, PROJECT, USER, id]);
    await run(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,managed_bot_id,managed_version,verdict,checks)
      VALUES ($1,$2,$3,$4,$5,1,1,$6,1,'FAILED',$7::jsonb)`, [ORG, PROJECT, USER, randomUUID(), id, bot,
      JSON.stringify([{ name: "CSV 表头含 客户名称（orders.csv）", ok: false, detail: "缺少列" }, { name: "文件存在 orders.csv", ok: true }])]);
    await run(`UPDATE monitor_tasks SET attempt=2,native_run=$2::jsonb WHERE id=$1`,
      [id, JSON.stringify({ since: 4, steps: [step(4_000, "读取文件", "orders.ts"), step(5_000, "写入文件", "orders.ts")] })]);
    await run(`INSERT INTO monitor_task_reports (organization_id,project_id,user_id,task_id,task_revision,attempt,status,source,summary,artifacts)
      VALUES ($1,$2,$3,$4,1,1,'done','block','已加列',$5::jsonb)`, [ORG, PROJECT, USER, id, JSON.stringify({ file: "orders.csv" })]);
    await run(`INSERT INTO monitor_confirmations (organization_id,project_id,user_id,id,task_id,task_revision,action,action_digest,target_digest,expires_at,request)
      VALUES ($1,$2,$3,$4,$5,1,'code.merge','d','t',clock_timestamp()+interval '1 hour',$6::jsonb)`, [ORG, PROJECT, USER, randomUUID(), id, JSON.stringify({ target: "合并到 main" })]);
    const work = (await tx(t => workFor(t, [id], "moni"))).get(id)!;
    expect(work.groups.map(g => g.actor.name)).toEqual(["moni", "导出助手"]);
    const [moni, sub] = work.groups;
    expect(moni!.items.map(i => i.title)).toEqual(["接下这件事", "写好简报，交给「导出助手」（新建）", "还有 1 项未通过", "要你点头：合并代码"]);
    expect(moni!.items[1]!.line).toBe("在订单导出里加客户名称列");
    expect(moni!.items[2]!.line).toContain("客户名称（orders.csv），缺少列");
    expect(moni!.items[2]!.detail?.checks).toHaveLength(2);
    await run("UPDATE monitor_task_reports SET status='blocked',why='没有订单读取权限' WHERE task_id=$1 AND attempt=1", [id]);
    const blocked = (await tx(t => workFor(t, [id], "moni"))).get(id)!.groups[0]!.items[2]!;
    expect(blocked).toMatchObject({ title: "暂时无法完成", line: "没有订单读取权限", status: "failed" });
    expect(blocked.detail?.checks).toHaveLength(2);
    expect(moni!.items[3]).toMatchObject({ status: "ask", line: "合并到 main", detail: { card: { state: "open" } } });
    expect(sub!.attempts).toEqual([{ attempt: 1, steps: 3, hidden: 0 }, { attempt: 2, steps: 2, hidden: 0 }]);
    expect(sub!.items.filter(i => i.kind === "step").map(i => `${i.attempt}:${i.title}:${i.status}`))
      .toEqual(["1:读取文件:done", "1:写入文件:done", "1:运行命令:done", "2:读取文件:done", "2:写入文件:running"]);
    expect(sub!.items.find(i => i.kind === "report")).toMatchObject({ title: "汇报：做完了", attempt: 1, detail: { selfReported: true, files: [{ label: "file", path: "orders.csv" }] } });
    // The sub-session's "执行过程 · N 步" is the current attempt's stepCount: the same number as attempt 2 here.
    const view = (await tx(t => getTask(t, id)))!;
    expect(view.stepCount).toBe(sub!.attempts!.at(-1)!.steps);
    expect(work.total).toBe(moni!.items.length + sub!.items.length);
    // The list reads only the newest step of each attempt, and still counts them all.
    const light = (await tx(t => workFor(t, [id], "moni", false))).get(id)!;
    expect(light.total).toBe(work.total);
    expect(light.latest).toEqual(work.latest);
    // The list row's middle line is what runs now (or waits for you), not just the newest record.
    expect(work.latest).toMatchObject({ actor: "moni", title: "要你点头：合并代码", status: "ask" });
    await run(`DELETE FROM monitor_confirmations WHERE task_id=$1`, [id]);
    const after = (await tx(t => workFor(t, [id], "moni"))).get(id)!;
    expect(after.latest).toMatchObject({ actor: "导出助手", title: "写入文件", status: "running" });
    expect((await tx(t => workFor(t, [id], "moni", false))).get(id)!.latest).toEqual(after.latest);
  });

  it("keeps receipts, progress and settled calls distinct from the live executor", async () => {
    const id = await task("检查导出记录");
    const call = { id: "call", role: "bot", kind: "activity", at: 1000, tool: { name: "asset_search" } };
    const success = { ...call, tool: { ...call.tool, ok: true } };
    const receipt = { id: "card", role: "bot", kind: "options", at: 1100, card: { requestType: "permission", answered: "allow" } };
    const project = async (lines: Parameters<typeof sourceSteps>[0], status = "RUNNING") => {
      await run("UPDATE monitor_tasks SET status=$2,attempt=1,native_run=$3::jsonb WHERE id=$1",
        [id, status, JSON.stringify({ since: 1, steps: sourceSteps(lines) })]);
      const work = (await tx(t => workFor(t, [id], "moni"))).get(id)!;
      const light = (await tx(t => workFor(t, [id], "moni", false))).get(id)!;
      expect(light.latest).toEqual(work.latest);
      const group = work.groups[0]!;
      expect(work.total).toBe(group.items.length);
      return { current: group.current, latest: work.latest, steps: group.items.filter(i => i.kind === "step") };
    };
    const starting = await project([]);
    expect(starting.latest).toMatchObject({ title: "正在执行", status: "running" });
    expect(starting.steps).toHaveLength(0);
    const authorized = await project([success, receipt]);
    expect(authorized.steps.map(i => [i.title, i.status])).toEqual([["查找监控规则和采集器", "done"], ["已授权本次调用", "done"]]);
    expect(authorized.current).toBe("正在执行");
    expect(authorized.latest).toMatchObject({ actor: "moni", title: authorized.current, status: "running" });
    expect((await project([success])).steps[0]?.status).toBe("done");
    expect((await project([{ ...call, tool: { ...call.tool, ok: false } }])).steps[0]?.status).toBe("failed");
    expect((await project([{ ...receipt, kind: "text", text: "已读到记录" }])).steps[0]?.status).toBe("done");
    const next = await project([receipt, { ...call, at: 1200 }]);
    expect(next.current).toBeUndefined();
    expect(next.steps.map(i => i.status)).toEqual(["done", "running"]);
    expect(next.latest).toMatchObject({ title: "查找监控规则和采集器", status: "running" });
    for (const state of ["NEEDS_CONFIRM", "PAUSING", "PAUSED", "UNKNOWN", "DONE"]) {
      const idle = await project([call], state);
      expect(idle.current).toBeUndefined();
      expect(idle.steps.some(i => i.status === "running")).toBe(false);
    }
  });

  it("finds a step's stored line for its tool call, in the current or an earlier attempt", async () => {
    const id = await task("读一下 orders.ts");
    const line = (n: number) => String(n).repeat(32).slice(0, 32);
    await run(`UPDATE monitor_tasks SET status='RUNNING',attempt=2,thread_id='thread-1',native_run=$2::jsonb WHERE id=$1`,
      [id, JSON.stringify({ since: 1, steps: [{ ...step(4_000, "读取文件"), id: line(4) }, { ...step(5_000, "写入文件"), id: line(5) }] })]);
    await run(`INSERT INTO monitor_task_attempt_steps (organization_id,project_id,user_id,task_id,task_revision,attempt,steps)
      VALUES ($1,$2,$3,$4,1,1,$5::jsonb)`, [ORG, PROJECT, USER, id, JSON.stringify([{ ...step(1_000, "运行命令"), id: line(1) }])]);
    expect(await tx(t => stepRecord(t, id, "step:1:2:2"))).toEqual({ thread: "thread-1", line: line(5) });
    expect(await tx(t => stepRecord(t, id, "step:1:1:1"))).toEqual({ thread: "thread-1", line: line(1) });
    expect(await tx(t => stepRecord(t, id, "step:1:2:9"))).toBeUndefined();
    expect(await tx(t => stepRecord(t, id, "plan:x"))).toBeUndefined();
    expect(await tx(t => stepRecord(t, randomUUID(), "step:1:2:2"))).toBeNull();
    // The work view's step ids are the ones stepRecord reads.
    const ids = (await tx(t => workFor(t, [id], "moni"))).get(id)!.groups.flatMap(g => g.items).filter(i => i.kind === "step").map(i => i.id);
    expect(ids).toEqual(["step:1:1:1", "step:1:2:1", "step:1:2:2"]);
  });
});
