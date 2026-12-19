// Disposable Unix socket only. Never use DATABASE_URL, user conversations or a daily worker.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { MonitorDatabase } from "../../server/monitor/store/database.ts";
import { applyMigrations } from "../../server/monitor/store/migrations.ts";
import { acceptTask, createMainBotSession } from "../../server/monitor/tasks.ts";
import { managedBrief, verifyFrozen } from "../../server/monitor/managed-bots/runner.ts";
import { TEMPLATES, recordReworkLesson, invalidateLesson } from "../../server/monitor/managed-bots/lessons.ts";
import { selectionForTask } from "../../server/monitor/managed-bots/selection-input.ts";
import {
  beginRouting,
  finishRouting,
  readPending,
  planningMessage,
  activeTargets,
} from "../../server/routes/monitor/review-fixture.ts";
import { withReplyFacts, checkedChatReply } from "../../server/monitor/reply-facts.ts";
import { fixed } from "./cases.mjs";

const member = {
  organizationId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000101",
  userId: "fixture-super-admin",
};
const keys = Object.values(member);
const actor = { ...member, displayName: "test", authMode: "fixture", csrfToken: "", roles: ["super_admin"] };
const origin = "http://127.0.0.1:9";
const cap = "growth-rows";

export async function withLab(work) {
  const root = await realpath(await mkdtemp("/tmp/moni-eval-"));
  const dir = join(root, "pg");
  const bundled = join(process.env.HOME, ".monitorbot-pg/pg18/node_modules/@embedded-postgres/darwin-arm64/native/bin");
  const bin = process.env.PG18_BIN || (existsSync(join(bundled, "initdb")) ? bundled : "");
  const pg = (cmd, ...args) => execFileSync(join(bin, cmd), args, { env: { PATH: process.env.PATH, LC_ALL: "C" } });
  const prev = process.env.MONITOR_SANDBOX_DIR;
  process.env.MONITOR_SANDBOX_DIR = join(root, "sandbox");
  try {
    pg("initdb", "-D", dir, "-U", "eval_owner", "-A", "trust", "-E", "UTF8", "--no-sync");
    pg("pg_ctl", "-D", dir, "-l", join(root, "pg.log"), "-o", "-h '' -k " + root, "-w", "start");
    const pool = new Pool({ host: root, port: 5432, database: "postgres", user: "eval_owner", ssl: false });
    const db = new MonitorDatabase(pool);
    try {
      await pool.query("CREATE ROLE monitor_app NOLOGIN NOSUPERUSER NOBYPASSRLS");
      await applyMigrations(pool);
      await seedLocalFixture(pool);
      const tx = (fn) =>
        db.transaction(member, async (t) => {
          await t.query("SET LOCAL ROLE monitor_app");
          return fn(t);
        });
      return await work({ root, tx });
    } finally {
      await db.close();
    }
  } finally {
    if (prev === undefined) delete process.env.MONITOR_SANDBOX_DIR;
    else process.env.MONITOR_SANDBOX_DIR = prev;
    if (existsSync(join(dir, "postmaster.pid"))) pg("pg_ctl", "-D", dir, "-m", "fast", "-w", "stop");
    await rm(root, { recursive: true, force: true });
  }
}

export async function verifyOutput(root, check, text) {
  const ws = await mkdtemp(join(root, "out-"));
  assert(["result.json", "out.json"].includes(check.path));
  await writeFile(join(ws, check.path), text);
  const { verdict } = await verifyFrozen(
    { task_revision: 1, workspace_path: ws, checks: [check], check_files: null, frozen_inputs: null },
    0,
  );
  return verdict;
}

async function task(t, bot, question, check) {
  const { task } = await acceptTask(t, { requestId: randomUUID(), message: question }, null);
  await t.query("UPDATE monitor_tasks SET managed_bot_id=$1,managed_version=1 WHERE id=$2", [bot, task.id]);
  await t.query(
    `INSERT INTO monitor_task_acceptance_criteria(organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
    VALUES ($1,$2,$3,$4,1,$5,1,'/tmp/synthetic')`,
    [...keys, task.id, JSON.stringify([check])],
  );
  return task.id;
}

// A controlled bad output teaches the check type only. The test set never writes lessons.
export async function learn({ root, tx }) {
  const bot = randomUUID();
  const { spec, fail } = TEMPLATES.find((x) => x.id === "dedup.selection_key").examples;
  const check = selectionForTask(spec);
  const verdict = await verifyOutput(root, check, fail);
  assert.equal(verdict.verdict, "FAILED");
  return tx(async (t) => {
    await t.query(
      `INSERT INTO monitor_managed_bots(organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes)
      VALUES ($1,$2,$3,$4,$5,'data','data','ACTIVE',60)`,
      [...keys, bot, cap],
    );
    const taskId = await task(t, bot, spec, check);
    await t.query(
      `INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,verdict,checks)
      VALUES ($1,$2,$3,$4,$5,1,1,'FAILED',$6)`,
      [...keys, randomUUID(), taskId, JSON.stringify(verdict.checks)],
    );
    const miss = { capability: cap, taskId, revision: 1, attempt: 1, operationId: randomUUID(), learning: true };
    const [hit] = await recordReworkLesson(t, miss);
    assert(hit?.counted);
    assert(!(await recordReworkLesson(t, miss)).some((h) => h.counted));
    return { bot, lessonId: hit.id };
  });
}

export async function tableInputs({ tx, root }, learned, c, retired = false) {
  const check = selectionForTask(c.question);
  assert.equal(check?.kind, "row_selection");
  return tx(async (t) => {
    const id = await task(t, learned.bot, c.question, check);
    const brief = (learning) => managedBrief(t, id, 1, c.question, "合表复核", { learning });
    const a = await brief(false),
      b = await brief(true);
    for (const brief of [a, b]) brief.message = brief.message.replaceAll(root, "/tmp/synthetic-lab");
    assert(a.message.endsWith(c.question));
    assert.deepEqual(a.manifest.carried, []);
    assert.deepEqual(
      b.manifest.carried.map((r) => r.id),
      retired ? [] : [learned.lessonId],
    );
    if (retired) assert.equal(a.message, b.message);
    const instruction = "本轮是无工具的文本执行。系统代为写入结果文件。只返回原始 JSON，不加说明。";
    return {
      check,
      manifest: b.manifest,
      prompts: {
        A: a.message + "\n" + instruction,
        B: b.message + "\n" + instruction,
        C: a.message.slice(0, -c.question.length) + fixed + "\n" + c.question + "\n" + instruction,
      },
    };
  });
}
export async function revoke(lab, learned, c) {
  await lab.tx((t) => invalidateLesson(t, learned.lessonId, "owner", "试验结束"));
  await tableInputs(lab, learned, c, true);
}

// Previous hand-over and check events are controlled fixtures. Production code binds,
// stores, selects and revalidates the evidence. Only generation is scored in this pair.
export async function demoInputs({ tx }, c) {
  const chat = await tx(async (t) => {
    const id = await createMainBotSession(t, randomUUID());
    await t.query("UPDATE monitor_chats SET bot_id=$2 WHERE id=$1", [id, "native:" + origin + "/bots/dev"]);
    return id;
  });
  const begin = async (t, message) =>
    (
      await beginRouting(t, actor, {
        chat,
        bot: "dev",
        message,
        semantic: true,
        primary: true,
        targets: await activeTargets(t, chat, true),
        requestId: randomUUID(),
        digest: "a".repeat(64),
      })
    ).routingId;
  const pick = "明早十点演示，帮我挑条流程。",
    watch = "开场前有变化告诉我，每 5 分钟看一次。";
  const setCheck = (t, id, ok, run) =>
    t.query(
      `UPDATE monitor_tasks SET status='DONE',acceptance='PASSED',title=$2,
    watch_state=jsonb_build_object('runs',$3::int,'changeRun',$3::int,'lastRunAt',clock_timestamp()-interval '3 seconds',
    'lastOk',$4::boolean,'lastDetail',$5::text) WHERE id=$1`,
      [id, c.check, run, ok, ok ? "自测通过" : "自测失败"],
    );
  const link = await tx(async (t) => {
    const id = await begin(t, pick + watch);
    await finishRouting(
      t,
      actor,
      origin,
      id,
      {
        action: "work",
        items: [
          { kind: "task", quote: pick },
          {
            kind: "watch",
            quote: watch,
            minutes: 5,
            depends: true,
            until: { quote: "明早十点", days: 1, hour: 10, minute: 0 },
          },
        ],
      },
      true,
    );
    const {
      rows: [link],
    } = await t.query("SELECT * FROM monitor_follow_links WHERE source_turn_id=$1", [id]);
    assert(link, "missing follow link");
    await t.query("UPDATE monitor_tasks SET status='DONE',acceptance='PASSED',summary=$2 WHERE id=$1", [
      link.result_task_id,
      "建议演示" + c.old + "，备选是" + c.other + "。",
    ]);
    await setCheck(t, link.check_task_id, c.ok, 2);
    return link;
  });
  if (c.choice)
    await tx(async (t) => {
      const id = await begin(t, "演示改为" + c.choice + "。");
      await planningMessage(t, await readPending(t, id));
      await finishRouting(
        t,
        actor,
        origin,
        id,
        { action: "answer", text: "已确定。", follow: { target: 1, input: 1, choice: c.choice } },
        true,
      );
      assert.equal(
        (await t.query("SELECT choice_turn_id FROM monitor_follow_links WHERE id=$1", [link.id])).rows[0]
          .choice_turn_id,
        id,
      );
    });
  const write = async (message, selected) =>
    tx(async (t) => {
      const turnId = await begin(t, message);
      await t.query('UPDATE monitor_chat_turns SET routing=routing||\'{"action":"chat"}\'::jsonb WHERE id=$1', [
        turnId,
      ]);
      const prompt = await withReplyFacts(t, { turnId, chatId: chat, message, selected }, message);
      return { turnId, prompt };
    });
  if (c.variant === "told") {
    const last = await write("请先写一版开场白。", link.id);
    await tx((t) =>
      t.query("UPDATE monitor_chat_turns SET status='READY',answer='已说明本次风险。' WHERE id=$1", [last.turnId]),
    );
  }
  const common = [...c.history, "本机当前检查结果：" + c.status, "用户最新请求：" + c.request].join("\n");
  const current = await write(common, c.variant === "unrelated" ? null : link.id);
  assert.equal(common === current.prompt, c.variant === "unrelated");
  return {
    prompts: { A: common, B: current.prompt },
    finish: (answer) => tx((t) => checkedChatReply(t, current.turnId, answer)),
    change: () => tx((t) => setCheck(t, link.check_task_id, !c.ok, 3)),
  };
}
