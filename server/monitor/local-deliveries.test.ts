import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile, symlink, unlink, rename, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Pool } from "pg";
import { beforeAll, afterAll, afterEach, describe, it, expect } from "vitest";
import { MonitorDatabase } from "./store/database.ts";
import type { StoreTransaction } from "./store/types.ts";
import { applyMigrations } from "./store/migrations.ts";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { listFiles, findFiles } from "./conversation-files.ts";
import { ensureMainSession } from "./tasks.ts";
import { readChoice } from "../routes/monitor/turn-decision.ts";
import {
  acceptLocalInputs,
  handleLocalChoice,
  controlLocalCase,
  localCards,
  sweepLocalCases,
} from "./local-deliveries.ts";

const options = { people: 20, budget: 5000, date: "2026-12-11", preferFreeCancellation: true };
const first = {
  vendor: "甲",
  scope: "场地、茶歇",
  date: options.date,
  people: 20,
  currency: "CNY",
  price: 4800,
  taxIncluded: true,
  mandatoryFees: 0,
  freeCancellationUntil: "2026-12-10T18:00:00+08:00",
  version: "1",
};
const second = { ...first, vendor: "乙", price: 4500, taxIncluded: null };
const replacement = { ...first, vendor: "乙", price: 4650, version: "2", replaces: "1" };
const proposal = { action: "local_files", target: 1, method: "compare", options, ack: "按条件核对报价。" } as const;
const schedule = { minutes: 15, deadline: "15:00", end: "16:00", update: true };
const at = (minutes: number) => new Date(2026, 11, 9, 14, 30 + minutes);
it("模型只可提议本机处理，不可选择读取路径、越权或放大检查范围", () => {
  const read = (track: unknown, extra = {}) => readChoice(JSON.stringify({ ...proposal, track, ...extra }));
  expect(read(schedule)).toEqual({ ...proposal, track: schedule });
  for (const extra of [{ folder: "/" }, { target: 0 }, { allow: true }, { target: "1" }])
    expect(read(schedule, extra)).toBeUndefined();
  for (const extra of [
    { update: undefined },
    { path: "/tmp" },
    { minutes: 0 },
    { deadline: "16:00" },
    { end: "24:00" },
  ])
    expect(read({ ...schedule, ...extra })).toBeUndefined();
});
const url = process.env.MONITOR_TEST_DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(url))("独立目录跟进与本机交付事务", () => {
  const schema = "localcase_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: url, options: "-c search_path=" + schema });
  const db = new MonitorDatabase(pool);
  const owner = {
    organizationId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000101",
    userId: "fixture-super-admin",
  };
  const run = <T>(cb: (tx: StoreTransaction) => Promise<T>) => db.transaction(owner, cb);
  const tick = (t: number) => run((tx) => sweepLocalCases(tx, at(t)));
  let base: string, chat: string;
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "assistant-local-"));
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chat = await run((tx) => ensureMainSession(tx));
  }, 30000);
  afterEach(async () => {
    await tick(110);
  });
  afterAll(async () => {
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await db.close();
    await rm(base, { recursive: true, force: true });
  });
  async function turn(tx: StoreTransaction) {
    const id = randomUUID();
    await tx.query(
      `INSERT INTO monitor_chat_turns(organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status)
     VALUES($1,$2,$3,$4,$5,$6,'test','报价','READY')`,
      [owner.organizationId, owner.projectId, owner.userId, chat, id, randomUUID()],
    );
    return id;
  }
  async function fixture(approve = true, update = true) {
    const dir = await mkdtemp(join(base, "quotes-"));
    const files = [first, second].map((q) => ({
      name: q.vendor + ".json",
      mime: "application/json",
      data: Buffer.from(JSON.stringify(q)).toString("base64"),
    }));
    for (const file of files) await writeFile(join(dir, file.name), Buffer.from(file.data, "base64"));
    const id = await run(async (tx) => {
      const id = await turn(tx);
      await acceptLocalInputs(tx, chat, id, files);
      expect(
        await handleLocalChoice(
          tx,
          { id, generation: 0 },
          chat,
          id,
          { ...proposal, track: { ...schedule, update } },
          at(0),
          at(0),
        ),
      ).toEqual({});
      return id;
    });
    const state = () =>
      run(
        async (tx) =>
          (
            await tx.query<{
              state: string;
              revision: number;
              generation: number;
              next_at: Date | null;
              checked_at: Date | null;
              problem: string | null;
            }>("SELECT * FROM monitor_local_cases WHERE id=$1", [id])
          ).rows[0]!,
      );
    const events = () =>
      run(
        async (tx) =>
          (
            await tx.query<{
              kind: string;
              notice: string | null;
              file_id: string | null;
              evidence: { receipt?: { recommended: string[]; otherIssues: string[] } };
            }>("SELECT * FROM monitor_local_events WHERE case_id=$1 ORDER BY at,kind", [id])
          ).rows,
      );
    const control = async (action: "allow" | "stop" | "decline", minutes = 0) => {
      const prev = await state();
      await run((tx) => controlLocalCase(tx, id, prev.revision, prev.generation, action, dir, at(minutes)));
    };
    if (approve) await control("allow");
    return {
      id,
      dir,
      events,
      state,
      control,
      put: (change = {}) => writeFile(join(dir, "乙2.json"), JSON.stringify({ ...replacement, ...change })),
    };
  }
  it("拒绝、跨成员读取和旧决定不得再开启检查", async () => {
    const c = await fixture(false);
    await tick(15);
    expect((await c.state()).checked_at).toBeNull();
    const stranger = { ...owner, userId: "unrelated" };
    await db.transaction(stranger, async (tx) => expect((await localCards(tx, chat, [c.id])).results.size).toBe(0));
    await expect(
      db.transaction(stranger, (tx) => controlLocalCase(tx, c.id, 1, 1, "allow", c.dir, at(0))),
    ).rejects.toThrow();
    await c.control("decline");
    await expect(run((tx) => controlLocalCase(tx, c.id, 1, 1, "allow", c.dir, at(0)))).rejects.toThrow();
    await tick(45);
    expect((await c.events()).map((e) => e.kind)).toEqual(["declined", "delivery"]);
  });
  it("重复调度只查一次，修改预算沿用授权，先前回执不得覆盖新版", async () => {
    const c = await fixture();
    const initial = await c.state();
    await Promise.all([tick(15), tick(15)]);
    const edit = (budget: number) =>
      run(async (tx) =>
        handleLocalChoice(
          tx,
          { id: c.id, generation: initial.generation },
          chat,
          await turn(tx),
          { ...proposal, options: { ...options, budget } },
          at(15),
          at(15),
        ),
      );
    expect(await edit(4700)).toEqual({});
    expect((await edit(5000)).error).toBeTruthy();
    expect((await c.state()).next_at).toEqual(at(30));
    await tick(30);
    await tick(45);
    await c.put();
    await Promise.all([tick(60), tick(60)]);
    await tick(75);
    await tick(90);
    await tick(105);
    expect(await c.state()).toMatchObject({ state: "expired", revision: 3, checked_at: at(75), next_at: null });
    const rows = await c.events();
    expect(rows.filter((e) => e.file_id).map((e) => e.evidence.receipt?.recommended)).toEqual([["甲"], [], ["乙"]]);
    expect(rows.filter((e) => e.kind === "missing")).toHaveLength(1);
    expect(rows.filter((e) => e.kind === "checked")).toHaveLength(4);
  });
  it("目录无法查全时只报缺口，恢复后不倒推历史，撤销后不再读取", async () => {
    const c = await fixture();
    await tick(15);
    const link = join(c.dir, "link.json");
    await symlink(join(c.dir, "乙.json"), link);
    await tick(30);
    await tick(30);
    expect((await c.state()).checked_at).toEqual(at(15));
    expect((await c.events()).filter((e) => e.notice).map((e) => e.kind)).toEqual(["incomplete"]);
    await unlink(link);
    await tick(45);
    const messages = (await c.events()).filter((e) => e.notice);
    expect(messages.map((e) => e.kind)).toEqual(["incomplete", "missing"]);
    expect(messages[1]?.notice).toContain("本次查全");
    await c.control("stop", 50);
    await c.put();
    await tick(60);
    expect(await c.state()).toMatchObject({ state: "stopped", revision: 1, next_at: null, checked_at: at(45) });
    expect((await run((tx) => localCards(tx, chat, [c.id]))).results.get(c.id)?.watch?.state).toBe("stopped");
  });
  it("授权时补价已到，当场更新；文件列表归组，只列原件和交付文件", async () => {
    const c = await fixture(false);
    await c.put();
    await c.control("allow", 30);
    expect(await c.state()).toMatchObject({ state: "active", revision: 2, checked_at: at(30), next_at: at(45) });
    const events = await c.events();
    expect(events.filter((e) => e.notice)).toHaveLength(0);
    const old = events.find((e) => e.file_id)!;
    await run(async (tx) => {
      const file = await findFiles(tx, { chat, id: "a-" + old.file_id });
      expect(file.rows.map((f) => f.version)).toEqual([2, 1]);
      const list = await listFiles(tx, { chat, source: "delivery" });
      expect(list.items.find((i) => i.groupId === file.selected.gid)).toMatchObject({
        count: 2,
        version: 2,
        source: "delivery",
      });
      expect((await listFiles(tx, { chat, source: "mine", q: "乙2.json" })).items).toHaveLength(0);
      await tx.query("SET LOCAL ROLE monitor_app");
      expect((await tx.query("SELECT * FROM monitor_local_cases WHERE id=$1", [c.id])).rowCount).toBe(1);
    });
    await db.transaction({ ...owner, userId: "unrelated" }, async (tx) => {
      await tx.query("SET LOCAL ROLE monitor_app");
      expect((await tx.query("SELECT * FROM monitor_local_cases")).rowCount).toBe(0);
      expect((await tx.query("SELECT * FROM monitor_local_events")).rowCount).toBe(0);
    });
  });
  it("两项同时检查，一项被叫停不影响另一项", async () => {
    const a = await fixture(),
      b = await fixture();
    await a.control("stop", 5);
    await a.put();
    await b.put();
    await tick(15);
    expect(await a.state()).toMatchObject({ state: "stopped", revision: 1, checked_at: at(0) });
    expect(await b.state()).toMatchObject({ state: "active", revision: 2, checked_at: at(15) });
  });
  it("授权后目录被替换不可延续读取", async () => {
    const c = await fixture(),
      other = await fixture(false);
    await other.put();
    await rename(c.dir, c.dir + "-old");
    await rename(other.dir, c.dir);
    await tick(15);
    expect((await c.state()).problem).toBeTruthy();
    expect((await c.events()).at(-1)?.kind).toBe("incomplete");
  });
  it.each([4650, 5100])("整点送到的 %d 元补价只产一版新表，超预算也不报缺失", async (price) => {
    const c = await fixture();
    await tick(15);
    await c.put({ price });
    await tick(30);
    await tick(45);
    const rows = await c.events();
    expect(rows.filter((e) => e.notice)).toHaveLength(0);
    expect(rows.filter((e) => e.file_id).map((e) => e.evidence.receipt?.recommended)).toEqual([
      ["甲"],
      [price === 4650 ? "乙" : "甲"],
    ]);
  });
  it("不够 20 人不改选，15:59 放入的文件到期不再补查", async () => {
    const c = await fixture();
    await c.put({ people: 18 });
    await tick(15);
    const receipt = (await c.events()).filter((e) => e.file_id).at(-1)?.evidence.receipt;
    expect(receipt?.recommended).toEqual(["甲"]);
    expect(receipt?.otherIssues[0]).toContain("人数");
    for (const t of [30, 45, 60, 75]) await tick(t);
    await writeFile(join(c.dir, "乙3.json"), JSON.stringify({ ...replacement, version: "3", replaces: "2" }));
    await tick(90);
    await tick(105);
    expect(await c.state()).toMatchObject({ checked_at: at(75), revision: 2, state: "expired" });
  });
  it("仅提醒不改表，不重复发补到通知", async () => {
    const c = await fixture(true, false);
    await tick(15);
    await tick(30);
    await tick(45);
    await c.put();
    await tick(60);
    await tick(75);
    expect((await c.events()).filter((e) => e.notice).map((e) => e.kind)).toEqual(["missing", "received"]);
    expect((await c.state()).revision).toBe(1);
  });
  it("交付事务中断再跑只有一个新副本，不覆盖已有文件", async () => {
    const c = await fixture();
    await tick(15);
    await c.put();
    const before = await readdir(c.dir);
    await expect(
      run(async (tx) => {
        await sweepLocalCases(tx, at(30));
        throw Error("interrupt");
      }),
    ).rejects.toThrow("interrupt");
    expect((await c.state()).revision).toBe(1);
    await tick(30);
    const count = await run((tx) =>
      tx.query("SELECT id FROM monitor_chat_files WHERE request_id LIKE $1", ["local-result:" + c.id + ":%"]),
    );
    expect(count.rowCount).toBe(2);
    expect(await readdir(c.dir)).toEqual(before);
  });
});
