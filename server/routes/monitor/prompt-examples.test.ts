import { advisorPrompt, advisorExample } from "../../monitor/advisor-session.ts";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../monitor/domain.ts";
import {
  clearConstraintStorageUnverified,
  isBlockedByConstraint,
  listActiveConstraints,
  memberConstraintKey,
} from "../../monitor/owner-constraints.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { ensureMainSession } from "../../monitor/tasks.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { isOff, turnOff } from "../../monitor/tool-prefs.ts";
import { applyOwnerConstraintChoice } from "./chat.ts";
import { ROUTE_CONSTRAIN, ROUTE_READ_ONLY, ROUTE_REMEMBER } from "./concurrent-messages.ts";
import { localGuide, parseLocal } from "./local-intent.ts";
import { activeTargets, beginRouting, finishRouting } from "./review-fixture.ts";
import { readChoice, type Choice } from "./turn-decision.ts";

/** Extract every literal JSON object starting with `{"action":` from a prompt string. */
function extractActionExamples(instructions: string): string[] {
  const raw: string[] = [];
  for (const part of instructions.split('{"action":').slice(1)) {
    const start = '{"action":' + part;
    let end = start.indexOf("}");
    while (end >= 0) {
      const candidate = start.slice(0, end + 1);
      try {
        JSON.parse(candidate);
        raw.push(candidate);
        break;
      } catch {
        end = start.indexOf("}", end + 1);
      }
    }
    if (end < 0) throw new Error("Malformed JSON example in prompt: " + start.slice(0, 140));
  }
  return raw;
}

describe("Prompt examples parity with real protocol parsers", () => {
  it("accepts both advisor examples and rejects conflicting budgets", () => {
    expect(extractActionExamples(ROUTE_READ_ONLY).map(raw=>readChoice(raw)?.action)).toEqual(["attention","dev_advice"]);
    expect(extractActionExamples(advisorPrompt("只读")).map(raw=>readChoice(raw)?.action)).toEqual(["answer","ask"]);
    const conflict=structuredClone(advisorExample);
    Object.assign(conflict.report.alternatives[1]!,{timeBudget:"3天"});
    expect(readChoice(JSON.stringify(conflict))).toBeUndefined();
  });

  it("ROUTE_REMEMBER examples all pass readChoice() and cover explicitKeep: true", () => {
    const examples = extractActionExamples(ROUTE_REMEMBER);
    expect(examples.length).toBeGreaterThanOrEqual(2);
    const parsed = examples.map((raw) => {
      const choice = readChoice(raw);
      expect(choice, raw).toBeDefined();
      expect(choice?.action, raw).toBe("remember");
      return choice as Extract<Choice, { action: "remember" }>;
    });
    expect(parsed.some((c) => c.items.some((item) => item.explicitKeep === true))).toBe(true);
  });

  it("ROUTE_CONSTRAIN examples all pass readChoice() and cover both constrain and allow_once", () => {
    const examples = extractActionExamples(ROUTE_CONSTRAIN);
    expect(examples.length).toBeGreaterThanOrEqual(2);
    const parsed = examples.map((raw) => {
      const choice = readChoice(raw);
      expect(choice, raw).toBeDefined();
      return choice!;
    });
    const actions = new Set(parsed.map((c) => c.action));
    expect(actions.has("constrain")).toBe(true);
    expect(actions.has("allow_once")).toBe(true);
  });

  it("localGuide examples all pass readChoice() and parseLocal(), including collect_merge", () => {
    const examples = extractActionExamples(localGuide);
    expect(examples.length).toBeGreaterThanOrEqual(5);
    let sawCollectMerge = false;
    for (const raw of examples) {
      const choice = readChoice(raw);
      expect(choice, raw).toBeDefined();
      const record = JSON.parse(raw) as Record<string, unknown>;
      if (record.action === "local_files") {
        const local = parseLocal(record);
        expect(local, raw).toBeDefined();
        if (local?.method === "collect_merge") {
          sawCollectMerge = true;
          expect(local.options).toBeDefined();
          expect(local.track).toBeDefined();
          expect(local.roster.members.length).toBeGreaterThanOrEqual(2);
          expect(typeof local.noRemind).toBe("boolean");
        }
      }
    }
    expect(sawCollectMerge).toBe(true);
  });

  it("收表记录只允许选择本轮的材料编号与名单序号，不接受路径或任务号",()=>{
    const raw=extractActionExamples(localGuide).find(s=>JSON.parse(s).action==="collection_history")!;
    const request=JSON.parse(raw);
    expect(readChoice(raw)).toEqual({action:"collection_history",target:1,member:1});
    for (const invalid of [{target:0},{target:5},{member:0},{member:33},{member:"1"},{caseId:"other"},{folder:"/"}])
      expect(readChoice(JSON.stringify({...request,...invalid}))).toBeUndefined();
  });

  it("applyOwnerConstraintChoice never claims '已记住' when DB persistence fails", async () => {
    const raw = extractActionExamples(ROUTE_CONSTRAIN).find((s) => s.includes('"constrain"'))!;
    const choice = readChoice(raw);
    expect(choice?.action).toBe("constrain");
    const failScope = {
      organizationId: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000101",
      userId: "failing-tx-test-user",
    };
    const failingTx: StoreTransaction = {
      scope: failScope,
      client: {} as StoreTransaction["client"],
      query: async () => {
        throw new Error("simulated database write failure");
      },
    };
    try {
      const result = await applyOwnerConstraintChoice(
        failingTx,
        choice as Extract<Choice, { action: "constrain" }>,
        { chatId: randomUUID(), turnId: randomUUID() },
      );
      expect(result.action).toBe("constrain");
      if (result.action === "constrain") {
        expect(result.saved).toBe(false);
        expect(result.errors.length).toBeGreaterThan(0);
      }
      expect(result.answer).not.toContain("已记住");
      expect(result.answer).toContain("未核实");
    } finally {
      clearConstraintStorageUnverified(memberConstraintKey(failScope));
    }
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const user = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const actor: Actor = { ...user, displayName: "测试", roles: ["super_admin"], authMode: "fixture", csrfToken: "" };
const origin = "http://127.0.0.1:9";

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("OPT-01 live routing dispatch for constrain & allow_once", () => {
  const schema = "opt01_route_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  let chat = "";

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chat = await tx(ensureMainSession);
  }, 30_000);

  afterAll(async () => {
    try {
      await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    } finally {
      await database.close();
    }
  });

  const say = (message: string) =>
    tx(async (t) =>
      (
        await beginRouting(t, actor, {
          chat,
          bot: "dev",
          message,
          requestId: randomUUID(),
          digest: "b".repeat(64),
          semantic: true,
          primary: false,
          targets: await activeTargets(t, chat, true),
        })
      ).routingId,
    );

  const turn = (id: string) =>
    tx(async (t) =>
      (
        await t.query<{ answer: string | null; routing: { state: string; action?: string } }>(
          "SELECT answer,routing FROM monitor_chat_turns WHERE id=$1",
          [id],
        )
      ).rows[0]!,
    );

  it("retries a malformed read-only report on the same expert version, then requires review",async()=>{
    const id=await say("请开发专家比较三种方案，只给建议。");
    await tx(t=>finishRouting(t,actor,origin,id,{action:"dev_advice"},false));
    expect((await turn(id)).routing).toMatchObject({state:"start",advisor:{version:1}});
    const thread=randomUUID();
    await tx(async t=>{
      await t.query("UPDATE monitor_chat_turns SET routing=routing||$2::jsonb WHERE id=$1",
        [id,{state:"watch",thread}]);
      await finishRouting(t,actor,origin,id,undefined,false,undefined,JSON.stringify(advisorExample)+"}",thread);
    });
    expect((await turn(id)).routing).toMatchObject({state:"start",advisor:{version:1},formatRetry:expect.any(String)});
    const answer=readChoice(JSON.stringify(advisorExample));
    await tx(t=>finishRouting(t,actor,origin,id,answer,false));
    expect((await turn(id)).routing).toMatchObject({action:"answer",advisorVersion:1,report:expect.any(Object)});
  });

  it("persists constrain and grants allow_once end-to-end even when user_profile_write is OFF", async () => {
    // Turn off ordinary preference learning (user_profile_write).
    await tx((t) => turnOff(t, "user_profile_write", "owner", "关闭普通学习"));
    expect(await tx((t) => isOff(t, "user_profile_write"))).toBe(true);

    // 1. Constrain via readChoice + live routing dispatch.
    const constrainMsg = "以后不要再提醒我写日报，烦死了";
    const constrainChoice = readChoice(
      JSON.stringify({
        action: "constrain",
        constraints: [
          {
            kind: "no_remind",
            scopeType: "topic",
            scopeRef: "日报",
            subject: "日报催促提醒",
            quote: "以后不要再提醒我写日报",
          },
        ],
      }),
    );
    expect(constrainChoice?.action).toBe("constrain");

    const turnId1 = await say(constrainMsg);
    await tx((t) => finishRouting(t, actor, origin, turnId1, constrainChoice, true));
    const t1 = await turn(turnId1);
    expect(t1.routing.state).toBe("done");
    expect(t1.routing.action).toBe("constrain");
    expect(t1.answer).toContain("已记住你的限制：日报催促提醒");

    // Verify persisted in DB and actively blocking.
    const active = await tx((t) => listActiveConstraints(t, t.scope));
    expect(active.some((c) => c.subject === "日报催促提醒" && c.kind === "no_remind")).toBe(true);
    const blockedBefore = await tx((t) =>
      isBlockedByConstraint(t, t.scope, { kind: "no_remind", topic: "日报", subject: "日报催促提醒" }),
    );
    expect(blockedBefore.blocked).toBe(true);

    // 2. Grant allow_once via readChoice + live routing dispatch (still with user_profile_write OFF).
    const allowOnceChoice = readChoice(
      JSON.stringify({
        action: "allow_once",
        subject: "日报催促提醒",
        scopeRef: "日报",
        exceptionRef: "once-ref-1",
      }),
    );
    expect(allowOnceChoice?.action).toBe("allow_once");

    const turnId2 = await say("这次破例提醒我一次写日报");
    await tx((t) => finishRouting(t, actor, origin, turnId2, allowOnceChoice, true));
    const t2 = await turn(turnId2);
    expect(t2.routing.state).toBe("done");
    expect(t2.routing.action).toBe("allow_once");
    expect(t2.answer).toContain("放行这一次");

    // One-off exception passes once, then long-term prohibition still blocks.
    const allowedOnce = await tx((t) =>
      isBlockedByConstraint(t, t.scope, {
        kind: "no_remind",
        topic: "日报",
        subject: "日报催促提醒",
        exceptionRef: "once-ref-1",
      }),
    );
    expect(allowedOnce.blocked).toBe(false);
    const blockedAfter = await tx((t) =>
      isBlockedByConstraint(t, t.scope, { kind: "no_remind", topic: "日报", subject: "日报催促提醒" }),
    );
    expect(blockedAfter.blocked).toBe(true);
  });

  it("rejects hallucinated constrain quote that does not appear in the owner's message", async () => {
    const turnId = await say("今天天气不错");
    const badChoice = readChoice(
      JSON.stringify({
        action: "constrain",
        constraints: [
          {
            kind: "no_suggest",
            scopeType: "global",
            subject: "幻觉限制",
            quote: "以后永远别给我提建议",
          },
        ],
      }),
    );
    expect(badChoice?.action).toBe("constrain");
    await tx((t) => finishRouting(t, actor, origin, turnId, badChoice, true));
    const active = await tx((t) => listActiveConstraints(t, t.scope));
    expect(active.some((c) => c.subject === "幻觉限制")).toBe(false);
  });
});
