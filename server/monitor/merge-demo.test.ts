import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeAll, afterAll, beforeEach, describe, it, expect } from "vitest";
import { MonitorDatabase } from "./store/database.ts";
import type { StoreTransaction } from "./store/types.ts";
import { applyMigrations } from "./store/migrations.ts";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { ensureMainSession } from "./tasks.ts";
import { acceptLocalInputs, handleLocalChoice } from "./local-deliveries.ts";
import { decideMergeDemo, mergeDemo } from "./merge-demo.ts";
import { listFiles, readSelection } from "./conversation-files.ts";
import { turnOff, turnOn } from "./tool-prefs.ts";
import type { DemoDecision, MergeDemo } from "../../web/monitor/src/merge-demo-contract.ts";

const options = { groupBy: "客户编号", latestBy: "更新时间", sourceFirst: true };
const pair = (n: number, key = options.groupBy) =>
  ["甲", "乙"].map((name, i) => ({
    name: name + ".csv",
    mime: "text/csv",
    data: Buffer.from(key + ",更新时间,备注\n" + n + "," + (10 + i) + ":00,PRIVATE_CELL_" + n).toString("base64"),
  }));
const url = process.env.MONITOR_TEST_DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(url))("本机合表示范与复用", () => {
  const schema = "demo_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: url, options: "-c search_path=" + schema });
  const db = new MonitorDatabase(pool);
  const owner = {
    organizationId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000101",
    userId: "fixture-super-admin",
  };
  const run = <T>(cb: (tx: StoreTransaction) => Promise<T>) => db.transaction(owner, cb);
  let chat: string;
  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chat = await run((tx) => ensureMainSession(tx));
  }, 30000);
  beforeEach(async () => {
    await pool.query("DELETE FROM monitor_merge_demo; DELETE FROM monitor_local_cases");
  });
  afterAll(async () => {
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await db.close();
  });
  const get = () => run((tx) => mergeDemo(tx, chat));
  const decide = (view: MergeDemo, action: DemoDecision["action"], extra: Partial<DemoDecision> = {}) =>
    run((tx) =>
      decideMergeDemo(tx, chat, {
        revision: view.revision,
        ...(view.session ? { session: view.session } : {}),
        action,
        ...extra,
      }),
    );
  const files = () =>
    pool.query("SELECT id FROM monitor_chat_files WHERE request_id LIKE 'merge-demo:%'").then((r) => r.rows.length);
  async function create(n: number, key = options.groupBy) {
    return run(async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO monitor_chat_turns(organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status)
      VALUES($1,$2,$3,$4,$5,$6,'test','PRIVATE_MESSAGE','READY')`,
        [owner.organizationId, owner.projectId, owner.userId, chat, id, randomUUID()],
      );
      await acceptLocalInputs(tx, chat, id, pair(n, key));
      return id;
    });
  }
  async function publish(id: string, key = options.groupBy) {
    expect(
      await run((tx) =>
        handleLocalChoice(
          tx,
          { id, generation: 0 },
          chat,
          id,
          { action: "local_files", target: 1, ack: "合表", method: "merge", options: { ...options, groupBy: key } },
          new Date(),
          new Date(),
        ),
      ),
    ).toEqual({});
  }
  const merge = async (n: number, key = options.groupBy) => publish(await create(n, key), key);
  it("独立交付才建议，重复提交同一组表不算，拒绝后不再提示", async () => {
    await merge(1);
    await merge(1);
    expect((await get()).state).toBe("off");
    await merge(2);
    const suggestion = await get();
    expect(suggestion.state).toBe("suggestion");
    expect(suggestion.evidence).toHaveLength(2);
    await expect(decide(suggestion, "adopt", { evidence: [randomUUID(), randomUUID()] })).rejects.toMatchObject({
      statusCode: 409,
    });
    await decide(suggestion, "stop");
    await merge(3);
    expect((await get()).state).toBe("off");
  });
  it("通过建议复用也不能免试跑。拒绝、过期、换一组表都不会把旧决定带到新输入", async () => {
    await merge(1);
    await merge(2);
    const s = await get();
    const count = await files();
    const d = await decide(s, "adopt", { evidence: s.evidence!.map((e) => e.id) });
    await expect(decide(d, "confirm", { files: pair(3) })).rejects.toMatchObject({ statusCode: 409 });
    await expect(decide(d, "try", { options, files: pair(1) })).rejects.toMatchObject({ statusCode: 400 });
    const t = await decide(d, "try", { options, files: pair(3) });
    await expect(decide(t, "confirm", { files: pair(4) })).rejects.toMatchObject({ statusCode: 409 });
    await pool.query(`UPDATE monitor_merge_demo SET trial=trial||'{"until":"2000-01-01T00:00:00Z"}'::jsonb`);
    await expect(decide(t, "confirm", { files: pair(3) })).rejects.toMatchObject({ statusCode: 409 });
    const again = await decide(t, "try", { options, files: pair(3) });
    await decide(again, "stop");
    await expect(decide(again, "confirm", { files: pair(3) })).rejects.toMatchObject({ statusCode: 409 });
    expect(await files()).toBe(count);
  });
  it("只观察授权后的新事项。停止和过期不能捕获，疑似敏感列立即丢弃", async () => {
    const old = await create(1);
    const active = await decide(await get(), "observe");
    await publish(old);
    expect(await get()).toEqual(active);
    await decide(active, "stop");
    await merge(2);
    expect((await get()).state).toBe("off");
    await decide(await get(), "observe");
    await pool.query("UPDATE monitor_merge_demo SET observe_until=clock_timestamp()-interval '1 minute'");
    await merge(3);
    expect((await get()).state).toBe("expired");
    await decide(await get(), "observe");
    await merge(4, "密码");
    expect((await get()).state).toBe("unsafe");
    await merge(5);
    expect((await get()).state).toBe("unsafe");
    expect(JSON.stringify((await pool.query("SELECT * FROM monitor_merge_demo")).rows)).not.toMatch(/密码|PRIVATE/);
  });
  it("先隔离试跑再独立验收。更正参数、停用工具、并发重复确认、撤回均检查实际副本数量", async () => {
    const a = await decide(await get(), "observe");
    await merge(1);
    const d = await get();
    expect(d.state).toBe("draft");
    const count = await files();
    await expect(
      decide(d, "try", { options: { ...options, latestBy: "不存在" }, files: pair(2) }),
    ).rejects.toMatchObject({ statusCode: 400 });
    const t = await decide(d, "try", { options: { ...options, sourceFirst: false }, files: pair(2) });
    expect(t.trial).toMatchObject({ keptRows: 1, droppedRows: 1, reviewRows: 0 });
    expect(await files()).toBe(count);
    expect(JSON.stringify((await pool.query("SELECT * FROM monitor_merge_demo")).rows)).not.toMatch(
      /PRIVATE|甲.csv|乙.csv/,
    );
    await run((tx) => turnOff(tx, "code_write", "owner", null));
    await expect(decide(t, "confirm", { files: pair(2) })).rejects.toMatchObject({ statusCode: 403 });
    await run((tx) => turnOn(tx, "code_write"));
    await expect(decide(t, "confirm", { files: pair(2) })).rejects.toMatchObject({ statusCode: 409 });
    const edit = await decide(t, "edit");
    const updated = await decide(edit, "try", { options: edit.options!, files: pair(2) });
    const attempts = await Promise.allSettled([1, 2].map(() => decide(updated, "confirm", { files: pair(2) })));
    expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await files()).toBe(count + 1);
    const done = await get();
    expect(done.file).toBeDefined();
    expect(done.trial).toBeUndefined();
    expect(
      (
        await pool.query("SELECT content FROM monitor_chat_files WHERE id=$1", [done.file!.id.slice(2)])
      ).rows[0]!.content.toString(),
    ).toContain("客户编号,更新时间,备注,来源");
    await decide(a, "stop");
    expect((await get()).state).toBe("off");
    const next = await decide(await get(), "observe");
    await expect(decide(a, "stop")).rejects.toMatchObject({ statusCode: 409 });
    expect(await get()).toEqual(next);
    expect(await files()).toBe(count + 1);
    const id = done.file!.id;
    const results = await run((tx) => listFiles(tx, { chat, source: "delivery" }));
    expect(results.items.find((item) => item.id === id)).toMatchObject({ id, source: "delivery" });
    expect((await run((tx) => listFiles(tx, { chat, source: "mine" }))).items.some((item) => item.id === id)).toBe(
      false,
    );
    await db.transaction({ ...owner, userId: "unrelated" }, async (tx) => {
      await tx.query("SET LOCAL ROLE monitor_app");
      expect((await tx.query("SELECT * FROM monitor_merge_demo")).rowCount).toBe(0);
      expect((await tx.query("SELECT * FROM monitor_merge_results")).rowCount).toBe(0);
      await expect(mergeDemo(tx, chat)).rejects.toMatchObject({ statusCode: 404 });
    });
    await pool.query("UPDATE monitor_chat_files SET content=$2 WHERE id=$1", [id.slice(2), Buffer.from("changed")]);
    await expect(run((tx) => readSelection(tx, undefined, { id, chat }))).rejects.toMatchObject({ statusCode: 409 });
  });
  it("遗忘示范来源后不能沿用旧草稿", async () => {
    await decide(await get(), "observe");
    await merge(1);
    const d = await get();
    await pool.query("UPDATE monitor_chat_turns SET forgotten_at=clock_timestamp() WHERE id=$1", [
      d.evidence![0]!.caseId,
    ]);
    expect((await get()).state).toBe("stale");
    await expect(decide(d, "try", { options, files: pair(2) })).rejects.toMatchObject({ statusCode: 409 });
  });
  it("即便交付字节没有变化，用户更正依据后也不能继续旧规则", async () => {
    await decide(await get(), "observe");
    await merge(1);
    const d = await get();
    const t = await decide(d, "try", { options, files: pair(2) });
    const n = await files();
    // Identical output is deduplicated. The plan can advance without a new file revision.
    await pool.query(
      "UPDATE monitor_local_cases SET plan=jsonb_set(plan,'{options,latestBy}',to_jsonb($2::text)) WHERE id=$1",
      [d.evidence![0]!.caseId, "下单时间"],
    );
    expect((await get()).state).toBe("stale");
    await expect(decide(t, "confirm", { files: pair(2) })).rejects.toMatchObject({ statusCode: 409 });
    expect(await files()).toBe(n);
  });
});
