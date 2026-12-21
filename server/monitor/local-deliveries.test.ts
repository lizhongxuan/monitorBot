import { grantOnceException, recordConstraint, revokeConstraint, isBlockedByConstraint } from "./owner-constraints.ts";
import { correctEventInPlace } from "./explain-judgment.ts";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, symlink, unlink, rename, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Pool } from "pg";
import Papa from "papaparse";
import { beforeAll, afterAll, afterEach, describe, it, expect } from "vitest";
import { MonitorDatabase } from "./store/database.ts";
import type { StoreTransaction } from "./store/types.ts";
import { applyMigrations } from "./store/migrations.ts";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { listFiles, findFiles } from "./conversation-files.ts";
import { ensureMainSession } from "./tasks.ts";
import { readChoice } from "../routes/monitor/turn-decision.ts";
import { mergeLocalTables } from "./local-tables.ts";
import {
  acceptLocalInputs,
  handleLocalChoice,
  controlLocalCase,
  localCards,
  sweepLocalCases,
  sweepLocalDrafts,
  retryPendingDisplay,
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

  const collectProposal = {
    action: "local_files",
    target: 1,
    method: "collect_merge",
    options: { groupBy: "客户编号", latestBy: "更新时间", sourceFirst: true },
    track: { minutes: 10, deadline: "15:00", end: "17:00", update: true },
    roster: {
      complete: true,
      members: [
        { id: "east", name: "东店" },
        { id: "west", name: "西店" },
      ],
    },
    ack: "已申请授权，将按名册跟进收表并自动合并。",
  };
  expect(readChoice(JSON.stringify(collectProposal))).toEqual(collectProposal);
  expect(readChoice(JSON.stringify({...collectProposal,graceMinutes:7}))).toEqual({...collectProposal,graceMinutes:7});
  for (const graceMinutes of [-1,0.5,120,180,"1",null]) {
    expect(readChoice(JSON.stringify({...collectProposal,graceMinutes}))).toBeUndefined();
  }
  expect(readChoice(JSON.stringify({ ...collectProposal, noRemind: true }))).toEqual({
    ...collectProposal,
    noRemind: true,
  });
  expect(readChoice(JSON.stringify({ ...collectProposal, folder: "/tmp" }))).toBeUndefined();
  expect(
    readChoice(JSON.stringify({ ...collectProposal, roster: { complete: true, members: [{ id: "only", name: "单店" }] } })),
  ).toBeUndefined();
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
  it("最后一个检查间隔内报价过期，只用冻结副本更新，不重开目录", async () => {
    const c = await fixture();
    await c.put({validUntil:at(85).toISOString()});
    await tick(75);
    expect((await c.events()).filter(e=>e.file_id).at(-1)?.evidence.receipt?.recommended).toEqual(["乙"]);
    await rm(c.dir,{recursive:true});
    await tick(90);
    await tick(105);
    const files = (await c.events()).filter(e=>e.file_id);
    expect(files).toHaveLength(3);
    expect(files.at(-1)?.evidence.receipt?.recommended).toEqual(["甲"]);
    expect((await c.state()).checked_at).toEqual(at(75));
  });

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

  describe("10-store collect_merge lifecycle (OPT-06, OPT-07)", () => {
    const tenRoster = {
      complete: true,
      members: [
        { id: "east", name: "东店" },
        { id: "west", name: "西店" },
        { id: "south", name: "南店" },
        { id: "north", name: "北店" },
        { id: "center", name: "中店" },
        { id: "hitech", name: "高新店" },
        { id: "coastal", name: "滨海店" },
        { id: "chengdong", name: "城东店" },
        { id: "chengxi", name: "城西店" },
        { id: "chengnan", name: "城南店" },
      ],
    };
    const collectRule = { groupBy: "客户编号", latestBy: "更新时间", sourceFirst: true };
    const collectTrack = { minutes: 10, deadline: "15:00", end: "17:00", update: true };
    const clock = (h: number, m: number) => new Date(2026, 11, 9, h, m, 0, 0);

    const meeting = {targetAt:"2026-12-09T16:00:00+08:00",timezone:"Asia/Shanghai",
      earliestEvidenceAt:"2026-12-09T15:40:00+08:00",steps:[
        {id:"check",label:"校对",durationMinutes:15},
        {id:"print",label:"打印",durationMinutes:30,dependsOn:["check"]},
      ]};
    async function setupTenStoreFixture(opts?: { noRemind?: boolean; graceMinutes?: number; deadlinePlan?:typeof meeting & {preparePartial?:boolean} }) {
      const dir = await mkdtemp(join(base, "ten-stores-"));
      await mkdir(join(dir, "formal"));
      await mkdir(join(dir, "draft"));

      // East store: 2 formal versions with explicit replaces chain.
      await writeFile(
        join(dir, "formal", "东店_v1.csv"),
        "客户编号,更新时间,金额\nOLD-999,14:00,100\n007,14:00,100\n",
      );
      await writeFile(
        join(dir, "formal", "东店_v2.csv"),
        "客户编号,更新时间,金额\n007,14:30,200\n",
      );
      // 8 other stores: 1 formal file each.
      for (const [i, m] of tenRoster.members.slice(2).entries()) {
        await writeFile(
          join(dir, "formal", `${m.name}.csv`),
          `客户编号,更新时间,金额\n7,09:0${i},${300 + i}\nC${i + 1},10:00,${400 + i}\n`,
        );
      }
      // West store: draft only initially!
      await writeFile(
        join(dir, "draft", "西店_草稿.csv"),
        "客户编号,更新时间,金额\nDRAFT-888,14:20,999\n",
      );
      // Manifest declares East replaces chain.
      await writeFile(
        join(dir, "manifest.json"),
        JSON.stringify({
          files: [
            { path: "formal/东店_v1.csv", memberId: "east", version: "1", zone: "formal" },
            { path: "formal/东店_v2.csv", memberId: "east", version: "2", replaces: "1", zone: "formal" },
            { path: "draft/西店_草稿.csv", memberId: "west", zone: "draft" },
          ],
        }),
      );

      const id = await run(async (tx) => {
        const turnId = await turn(tx);
        await acceptLocalInputs(tx, chat, turnId, [], { directoryBacked: true });
        expect(
          await handleLocalChoice(
            tx,
            { id: turnId, generation: 0 },
            chat,
            turnId,
            {
              action: "local_files",
              target: 1,
              method: "collect_merge",
              options: collectRule,
              track: collectTrack,
              roster: tenRoster,
              ...(opts?.deadlinePlan ? {deadlinePlan:opts.deadlinePlan} : {}),
              ...(opts?.graceMinutes ? {graceMinutes:opts.graceMinutes} : {}),
              ...(opts?.noRemind ? { noRemind: true } : {}),
              ack: "已登记 10 店收表合表，请先授权读取目录。",
            },
            clock(14, 30),
            clock(14, 30),
          ),
        ).toEqual({});
        return turnId;
      });

      const getState = () =>
        run(
          async (tx) =>
            (
              await tx.query<{
                state: string;
                revision: number;
                generation: number;
                next_at: Date | null;
                reminded_at: Date | null;
                read_retry_count: number;
                rework_retry_count: number;
                collection_state: Record<string, unknown> | null;
              }>("SELECT * FROM monitor_local_cases WHERE id=$1", [id])
            ).rows[0]!,
        );

      const getEvents = () =>
        run(
          async (tx) =>
            (
              await tx.query<{
                id: string;
                kind: string;
                notice: string | null;
                file_id: string | null;
                decision_key: string | null;
                superseded_at: Date | null;
                superseded_by: string | null;
                display_state: string;
              }>("SELECT * FROM monitor_local_events WHERE case_id=$1 ORDER BY at, id", [id])
            ).rows,
        );

      const st = await getState();
      await run((tx) => controlLocalCase(tx, id, st.revision, st.generation, "allow", dir, clock(14, 30)));
      return { id, dir, getState, getEvents };
    }

    it("先给出 16:25 的时限风险，再按授权单独准备九份草稿。未授权或叫停不生成，补齐后只交一份成品",async()=>{
      const approved = {...meeting,preparePartial:true};
      const a = await setupTenStoreFixture({deadlinePlan:approved});
      const b = await setupTenStoreFixture({deadlinePlan:meeting});
      const c = await setupTenStoreFixture({deadlinePlan:approved});
      const state=await c.getState();
      await run(tx=>controlLocalCase(tx,c.id,state.revision,state.generation,"stop",undefined,clock(14,31)));
      const drafts=()=>run(async tx=>(await tx.query<{content:Buffer;request_id:string}>(
        "SELECT content,request_id FROM monitor_chat_files WHERE request_id LIKE 'local-partial:%' AND chat_id=$1",[chat])).rows);
      const risks=(await a.getEvents()).filter(e=>e.kind==="deadline_risk");
      expect(risks).toHaveLength(1);
      expect(risks[0]?.notice).toContain("16:25");
      expect(await drafts()).toHaveLength(0);
      await run(tx=>sweepLocalDrafts(tx,clock(14,32)));
      await run(tx=>sweepLocalCases(tx,clock(14,40)));
      await run(tx=>sweepLocalDrafts(tx,clock(14,41)));
      expect((await a.getEvents()).filter(e=>e.kind==="partial_ready")).toHaveLength(1);
      expect((await b.getEvents()).some(e=>e.kind==="partial_ready")).toBe(false);
      const saved=await drafts();
      expect(saved).toHaveLength(1);
      expect(saved[0]?.request_id).toContain(a.id);
      expect(saved[0]?.content.toString()).toContain("007");
      expect(saved[0]?.content.toString()).not.toMatch(/DRAFT-888|OLD-999/);
      expect((await a.getState()).revision).toBe(0);
      const card = await run(tx=>localCards(tx,chat,[a.id]));
      const file=card.results.get(a.id)?.watch?.collection?.draft;
      expect(file?.name).toContain("9／10");
      const generated=await run(tx=>listFiles(tx,{chat,source:"delivery"}));
      expect(generated.items.find(x=>x.id===file?.id)).toMatchObject({source:"delivery",name:file?.name});
      expect((await run(tx=>listFiles(tx,{chat,source:"mine"}))).items.some(x=>x.id===file?.id)).toBe(false);
      await writeFile(join(a.dir,"formal","西店.csv"),"客户编号,更新时间,金额\n007,14:42,888\n");
      await run(tx=>sweepLocalCases(tx,clock(14,50)));
      expect((await a.getState()).revision).toBe(1);
      expect((await a.getEvents()).filter(e=>e.kind==="delivery")).toHaveLength(1);
      expect((await a.getEvents()).filter(e=>e.kind==="deadline_risk" && !e.superseded_at)).toHaveLength(0);
    });

    it("宽限期内只查收，不提前提醒。宽限到点再查，下一轮不重复", async () => {
      const c = await setupTenStoreFixture({graceMinutes:7});
      const card = await run(tx=>localCards(tx,chat,[c.id]));
      expect(card.results.get(c.id)?.watch?.collection).toMatchObject({graceMinutes:7,missingAt:clock(15,7).toISOString()});
      await run(tx=>sweepLocalCases(tx,clock(15,0)));
      expect((await c.getState()).next_at).toEqual(clock(15,7));
      await run(tx=>sweepLocalCases(tx,clock(15,6)));
      expect((await c.getEvents()).filter(e=>e.notice)).toEqual([]);
      await run(tx=>sweepLocalCases(tx,clock(15,7)));
      expect((await c.getState()).reminded_at).toEqual(clock(15,7));
      await run(tx=>sweepLocalCases(tx,clock(15,17)));
      expect((await c.getEvents()).filter(e=>e.notice).map(e=>e.kind)).toEqual(["missing"]);
    });

    it("宽限内交齐直接合并，不先发送过时的缺交提醒", async () => {
      const c = await setupTenStoreFixture({graceMinutes:7});
      await run(tx=>sweepLocalCases(tx,clock(15,0)));
      await writeFile(join(c.dir, "formal", "西店.csv"), "客户编号,更新时间,金额\n007,15:03,555\n");
      await run(tx=>sweepLocalCases(tx,clock(15,7)));
      expect((await c.getState()).state).toBe("done");
      expect((await c.getEvents()).filter(e=>e.notice)).toEqual([]);
    });

    it("单次提醒例外只在对应安排发出时消耗，长期限制保留",async()=>{
      const c=await setupTenStoreFixture();
      const saved=await run(tx=>recordConstraint(tx,owner,{kind:"no_remind",scopeType:"local_case",scopeRef:c.id,
        subject:"本次收表提醒",quote:"本次不要提醒我"}));
      expect(saved.saved).toBe(true);
      if (!saved.saved) return;
      await run(tx=>grantOnceException(tx,owner,saved.constraint.id,"receipt-1"));
      await run(tx=>sweepLocalCases(tx,clock(14,40)));
      const check=()=>run(tx=>isBlockedByConstraint(tx,owner,{kind:"no_remind",localCaseId:c.id}));
      expect((await check()).constraint?.exceptionOnceUsedAt).toBeNull();
      await run(tx=>sweepLocalCases(tx,clock(15,0)));
      expect((await c.getEvents()).filter(e=>e.notice)).toHaveLength(1);
      const after=await check();
      expect(after.blocked).toBe(true);
      expect(after.constraint?.exceptionOnceUsedAt).toBeTruthy();
    });

    it("停查立即生效，撤回禁令也不会重新开启已停安排", async () => {
      const a=await setupTenStoreFixture(), b=await setupTenStoreFixture();
      const result=await run(tx=>recordConstraint(tx,owner,{kind:"stop_follow",scopeType:"local_case",
        scopeRef:a.id,subject:"收表",quote:"停止跟进这次收表"}));
      expect(result.saved).toBe(true);
      if (!result.saved) return;
      expect(await a.getState()).toMatchObject({state:"stopped",next_at:null});
      await run(tx=>revokeConstraint(tx,owner,result.constraint.id));
      await run(tx=>sweepLocalCases(tx,clock(15,0)));
      expect((await a.getEvents()).filter(e=>e.notice)).toHaveLength(0);
      const missing=(await b.getEvents()).find(e=>e.kind==="missing")!;
      const next=randomUUID();
      await run(tx=>correctEventInPlace(tx,owner,missing.id,{correctedNotice:"补交时间待核实",reason:"需要核对",replacementEventId:next}));
      const events=await b.getEvents();
      expect(events.find(e=>e.id===missing.id)?.superseded_by).toBe(next);
      expect(events.find(e=>e.id===next)?.notice).toBe("补交时间待核实");
    });

    it("handles 15:00 incomplete coverage vs complete coverage, 15:20 West formal arrival -> auto-merge with 007/7 preserved and prior missing notice superseded", async () => {
      const c = await setupTenStoreFixture();

      // 14:40 before due_at: checked quietly, no missing notice.
      await run((tx) => sweepLocalCases(tx, clock(14, 40)));
      expect((await c.getEvents()).filter((e) => e.notice)).toHaveLength(0);

      // 15:00 incomplete coverage (symlink inside formal/): must emit 未查全, NOT blame 西店!
      const badLink = join(c.dir, "formal", "bad_link.csv");
      await symlink(join(c.dir, "formal", "东店_v2.csv"), badLink);
      await run((tx) => sweepLocalCases(tx, clock(15, 0)));
      const afterIncomplete = await c.getState();
      expect(afterIncomplete.reminded_at).toBeNull();
      expect(afterIncomplete.read_retry_count).toBeGreaterThanOrEqual(1);
      const incompleteNotices = (await c.getEvents()).filter((e) => e.notice);
      expect(incompleteNotices).toHaveLength(1);
      expect(incompleteNotices[0]!.kind).toBe("incomplete");
      expect(incompleteNotices[0]!.notice).toContain("未查全");
      expect(incompleteNotices[0]!.notice).not.toContain("西店");

      // Fix symlink -> 15:10 complete coverage past due_at: emits missing notice ONCE for 西店.
      await unlink(badLink);
      await run((tx) => sweepLocalCases(tx, clock(15, 10)));
      await run((tx) => sweepLocalCases(tx, clock(15, 15)));
      const missingEvents = (await c.getEvents()).filter((e) => e.kind === "missing");
      expect(missingEvents).toHaveLength(1);
      expect(missingEvents[0]!.decision_key).toBe("missing:" + c.id);
      expect(missingEvents[0]!.notice).toContain("9/10");
      expect(missingEvents[0]!.notice).toContain("西店");

      // 15:20 West store submits formal file -> auto-merge, supersede missing notice, stop polling!
      await writeFile(
        join(c.dir, "formal", "西店.csv"),
        "客户编号,更新时间,金额\n007,15:20,555\n7,09:30,666\n",
      );
      await run((tx) => sweepLocalCases(tx, clock(15, 20)));
      const doneState = await c.getState();
      expect(doneState).toMatchObject({ state: "done", revision: 1, next_at: null });

      const events = await c.getEvents();
      const delivery = events.find((e) => e.kind === "delivery")!;
      expect(delivery).toBeTruthy();
      expect(delivery.display_state).toBe("pending");
      const supersededMissing = events.find((e) => e.kind === "missing")!;
      expect(supersededMissing.superseded_at).not.toBeNull();
      expect(supersededMissing.superseded_by).toBe(delivery.id);

      // Verify merged CSV contents: 007 and 7 both preserved, East v1 (OLD-999) and West draft (DRAFT-888) excluded!
      const mergedBytes = await run(async (tx) => {
        const res = await tx.query<{ content: Buffer }>("SELECT content FROM monitor_chat_files WHERE id=$1", [
          delivery.file_id,
        ]);
        return res.rows[0]!.content;
      });
      const parsed = Papa.parse<string[]>(mergedBytes.toString("utf-8"), { skipEmptyLines: true }).data;
      expect(parsed[0]![0]).toBe("来源");
      const ids = parsed.slice(1).map((r) => r[1]);
      expect(ids).toContain("007");
      expect(ids).toContain("7");
      expect(ids).not.toContain("OLD-999");
      expect(ids).not.toContain("DRAFT-888");
      const row007 = parsed.find((r) => r[1] === "007")!;
      const row7 = parsed.find((r) => r[1] === "7")!;
      expect(row007[3]).toBe("555");
      expect(row7[3]).toBe("666");
    });

    it.each([true,false])("更正判断后按冻结原件复验交付，摘要匹配为 %s",async intact=>{
      const c=await setupTenStoreFixture();
      await writeFile(join(c.dir,"formal","西店.csv"),"客户编号,更新时间,金额\n007,14:36,500\n");
      await run(tx=>sweepLocalCases(tx,clock(14,40)));
      const delivery=(await c.getEvents()).find(e=>e.kind==="delivery")!;
      const replacementEventId=randomUUID();
      const result=await run(async tx=>{
        const {rows:[event]}=await tx.query<{id:string}>(`INSERT INTO monitor_local_events
          (organization_id,project_id,user_id,case_id,revision,kind,notice)
          SELECT organization_id,project_id,user_id,id,revision,'missing','西店缺交'
          FROM monitor_local_cases WHERE id=$1 RETURNING id`,[c.id]);
        if (!intact) await tx.query(`UPDATE monitor_local_events SET evidence=evidence || '{"output":"invalid"}'
          WHERE id=$1`,[delivery.id]);
        return correctEventInPlace(tx,owner,event!.id,{reason:"核实提交时间",correctedNotice:"西店已交",replacementEventId});
      });
      expect(result.rechecked).toEqual([{id:delivery.id,verified:intact}]);
      expect((await c.getEvents()).find(e=>e.id===delivery.id)?.superseded_by).toBe(intact ? null : replacementEventId);
    });

    it.each(["stop","edit"] as const)("合并中可以 %s，未提交的旧版不得入账或覆盖新安排", async action=>{
      const c=await setupTenStoreFixture();
      const state=await c.getState();
      await writeFile(join(c.dir,"formal","西店.csv"),"客户编号,更新时间,金额\n007,14:36,500\n");
      let drafts=0;
      let modified=false;
      await run(tx=>sweepLocalCases(tx,clock(14,40),{draftProducer:async(files,rule)=>{
        drafts++;
        await run(async other=>{
          await other.query("SET LOCAL lock_timeout='1s'");
          if (action==="stop") {
            await controlLocalCase(other,c.id,state.revision,state.generation,"stop",undefined,clock(14,41));
          } else {
            const result=await handleLocalChoice(other,{id:c.id,generation:state.generation},chat,await turn(other),
              {action:"local_files",target:1,method:"collect_merge",options:{...collectRule,sourceFirst:false},
                track:collectTrack,roster:tenRoster,ack:"本次来源放末列。"},clock(14,41),clock(14,41));
            if (result.error) throw new Error(result.error);
          }
          modified=true;
        });
        return mergeLocalTables(files,rule);
      }}));
      expect(modified).toBe(true);
      expect(drafts).toBe(1);
      expect((await c.getState()).revision).toBe(0);
      expect((await c.getEvents()).filter(e=>e.file_id)).toHaveLength(0);
      await run(tx=>sweepLocalCases(tx,clock(14,50)));
      if (action==="stop") expect(await c.getState()).toMatchObject({state:"stopped",revision:0});
      else {
        expect(await c.getState()).toMatchObject({state:"done",revision:1});
        const f=(await c.getEvents()).find(e=>e.file_id)!;
        const file=await run(tx=>tx.query<{content:Buffer}>("SELECT content FROM monitor_chat_files WHERE id=$1",[f.file_id]));
        expect(file.rows[0]!.content.toString().replace(/^\uFEFF/,"").split(",")[0]).toBe("客户编号");
      }
    });

    it("intercepts bad merge draft via verifyLocalTables rework loop and supports X2 retryPendingDisplay without re-merging", async () => {
      const c = await setupTenStoreFixture();
      await writeFile(join(c.dir, "formal", "西店.csv"), "客户编号,更新时间,金额\n007,15:20,555\n");

      let calls = 0;
      await run((tx) =>
        sweepLocalCases(tx, clock(14, 40), {
          displayState: "pending",
          draftProducer: async (files, rule, attempt) => {
            calls++;
            if (attempt === 1) {
              // Bad draft: corrupted CSV that will fail verifyLocalTables!
              return { name: "合并表.csv", bytes: Buffer.from("来源,客户编号,更新时间,金额\n坏草稿,007,15:20,999999\n") };
            }
            return mergeLocalTables(files, rule);
          },
        }),
      );

      expect(calls).toBe(2);
      const st = await c.getState();
      expect(st.state).toBe("done");
      expect(st.rework_retry_count).toBe(1);

      const delivery = (await c.getEvents()).find((e) => e.kind === "delivery")!;
      expect(delivery.display_state).toBe("pending");

      // X2 display-only recovery: transitions pending -> displayed without creating duplicate files.
      const r1 = await run((tx) => retryPendingDisplay(tx, owner, delivery.id));
      expect(r1).toEqual({ updated: true, eventId: delivery.id, displayState: "displayed" });
      const r2 = await run((tx) => retryPendingDisplay(tx, owner, delivery.id));
      expect(r2).toEqual({ updated: false, eventId: delivery.id, displayState: "displayed" });

      const deliveryCount = await run((tx) =>
        tx.query("SELECT id FROM monitor_chat_files WHERE request_id LIKE $1", ["local-result:" + c.id + ":%"]),
      );
      expect(deliveryCount.rowCount).toBe(1);
    });

    it("expires at 17:00 with a single unfulfilled summary and stays stopped after restart", async () => {
      const c = await setupTenStoreFixture();
      await run((tx) => sweepLocalCases(tx, clock(17, 0)));
      expect(await c.getState()).toMatchObject({ state: "expired", next_at: null });

      // Simulate restart + late arrival at 17:05 -> must NEVER reopen or emit second expiry notice.
      await writeFile(join(c.dir, "formal", "西店.csv"), "客户编号,更新时间,金额\n007,17:05,555\n");
      await run((tx) => sweepLocalCases(tx, clock(17, 10)));
      await run((tx) => sweepLocalCases(tx, clock(17, 20)));

      expect(await c.getState()).toMatchObject({ state: "expired", next_at: null, revision: 0 });
      const events = await c.getEvents();
      expect(events.filter((e) => e.kind === "expired")).toHaveLength(1);
      expect(events.filter((e) => e.kind === "delivery")).toHaveLength(0);
    });

    it("respects monitor_owner_constraints no_remind while continuing to auto-merge on arrival", async () => {
      const c = await setupTenStoreFixture();
      await run((tx) =>
        tx.query(
          `INSERT INTO monitor_owner_constraints(organization_id,project_id,user_id,kind,scope_type,scope_ref,subject,quote)
           VALUES($1,$2,$3,'no_remind','local_case',$4,'10店收表','别提醒我缺哪个店')`,
          [owner.organizationId, owner.projectId, owner.userId, c.id],
        ),
      );
      await run((tx) => sweepLocalCases(tx, clock(15, 10)));
      expect((await c.getEvents()).filter((e) => e.kind === "missing")).toHaveLength(0);

      await writeFile(join(c.dir, "formal", "西店.csv"), "客户编号,更新时间,金额\n007,15:20,555\n");
      await run((tx) => sweepLocalCases(tx, clock(15, 20)));
      expect(await c.getState()).toMatchObject({ state: "done", revision: 1 });
    });
  });
});
