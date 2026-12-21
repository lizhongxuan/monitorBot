import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { readBotOptions, editBotConfig, restoreBotPatch } from "../../monitor/bot-settings.ts";
import { ownerCard } from "../../monitor/memory/owner-memory.ts";
import { botContext } from "./conversation-settings.ts";
import { turnOff } from "../../monitor/tool-prefs.ts";
import { revocableMine } from "../../monitor/revoke.ts";
import { commitSetting } from "./conversation-settings.ts";
import { readChoice } from "./turn-decision.ts";

const proposal = {
  action: "configure" as const,
  quote: "以后每周一整理",
  patch: { frequency: "week" as const },
  ack: "已经改到每周一。",
};
describe("主 Bot 的配置决策协议", () => {
  const decode = (change: object) => readChoice(JSON.stringify({ ...proposal, ...change }));
  it("只接受明示且有回执的白名单字段", () => {
    expect(decode({})).toEqual(proposal);
    for (const patch of [
      {},
      { upkeep: "true" },
      { idleDays: 9 },
      { voice: "a".repeat(301) },
      { voice: "\u0000" },
      { frequency: "monthly" },
      { idleDays: 3, autoApprove: true },
      { model: "x" },
      { identity: "另一个身份" },
      { permissions: ["*"] },
    ])
      expect(decode({ patch })).toBeUndefined();
    for (const invalid of [{ quote: " " }, { ack: "" }, { tool: "code_write" }, { approve: true }])
      expect(decode(invalid)).toBeUndefined();
  });
  it("清单只读，不能把权限决定夹在读操作或关闭工具的请求中", () => {
    expect(readChoice('{"action":"config_read"}')).toEqual({ action: "config_read" });
    expect(readChoice('{"action":"config_read","approve":true}')).toBeUndefined();
    const off = { action: "tool_off", tool: "code_write", quote: "关闭写入", ack: "已关闭" };
    expect(readChoice(JSON.stringify(off))).toEqual(off);
    expect(readChoice(JSON.stringify({ ...off, tool: "moni_call" }))).toBeUndefined();
    expect(readChoice(JSON.stringify({ ...off, autoApprove: true }))).toBeUndefined();
    expect(readChoice(JSON.stringify({ action: "source_off", quote: "停用", source: "x", yes: true }))).toBeUndefined();
  });
});

const url = process.env.MONITOR_TEST_DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(url))("对话修改和界面保存共用同一份配置", () => {
  const schema = "botcfg_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: url, options: "-c search_path=" + schema });
  const db = new MonitorDatabase(pool);
  const owner = {
    organizationId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000101",
    userId: "fixture-super-admin",
  };
  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30000);
  afterAll(async () => {
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await db.close();
  });
  it("同版本只写一次，保留后续手动修改，旧卡不再可撤回", async () => {
    const attempt = () => db.transaction(owner, (tx) => commitSetting(tx, proposal, 0, undefined, randomUUID()));
    const result = await Promise.all([attempt(), attempt()]);
    expect(result.filter((r) => r.key)).toHaveLength(1);
    expect(result.filter((r) => r.error)).toHaveLength(1);
    const key = result.find((r) => r.key)!.key;
    await db.transaction(owner, async (tx) => {
      expect((await revocableMine(tx)).some((item) => item.key === key)).toBe(true);
      const same = await commitSetting(tx, proposal, 1, undefined, randomUUID());
      expect(same.key).toBeUndefined();
      await editBotConfig(tx, { action: "save", requestId: randomUUID(), revision: 1, patch: { idleDays: 14 } });
      await restoreBotPatch(tx, { frequency: "week" }, { frequency: "night" });
      expect(await readBotOptions(tx)).toMatchObject({ revision: 3, frequency: "night", idleDays: 14 });
      expect((await revocableMine(tx)).some((item) => item.key === key)).toBe(false);
    });
    await expect(
      db.transaction(owner, (tx) => restoreBotPatch(tx, { frequency: "week" }, { frequency: "night" })),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
  it("旧身份无损分离，编辑与撤回人设都不会覆盖身份，其他成员读不到", async () => {
    const legacy = "# IDENTITY.md\n- 角色 · 工作搭档\n- 语气 · 温和\n- 签名 · 🌿\n\n先给结论。";
    const original = "- 角色 · 工作搭档\n- 语气 · 温和\n- 签名 · 🌿";
    const identity = "跟进项目。\n维护清单。";
    await db.transaction(owner, async tx => {
      await tx.query("UPDATE monitor_bot_settings SET voice=$1, identity_doc=NULL WHERE organization_id=$2 AND project_id=$3 AND user_id=$4",
        [legacy,owner.organizationId,owner.projectId,owner.userId]);
      const opts = await readBotOptions(tx);
      expect(opts).toMatchObject({voice:"先给结论。", identity:original});
      await editBotConfig(tx,{action:"save",requestId:randomUUID(),revision:opts.revision,patch:{identity}});
      expect((await botContext(tx)).options).not.toHaveProperty("identity");
      await editBotConfig(tx,{action:"save",requestId:randomUUID(),revision:opts.revision+1,patch:{voice:"直说。"}});
      await restoreBotPatch(tx,{voice:"直说。"},{voice:"先给结论。"});
      expect((await ownerCard(tx)).card).toMatchObject({主助手身份:identity,主会话风格:"先给结论。"});
    });
    await db.transaction({...owner,userId:"fixture-load-0001"}, async tx=>{
      expect((await readBotOptions(tx)).identity).toBe("");
    });
  });
  it("关闭说着改设置后，模型拿到的提议不能再写入", async () => {
    await db.transaction(owner, async (tx) => {
      const initial = await readBotOptions(tx);
      await turnOff(tx, "setting_change", "owner", null);
      expect((await commitSetting(tx, proposal, initial.revision, undefined, randomUUID())).error).toContain("已关闭");
      expect(await readBotOptions(tx)).toEqual(initial);
    });
  });
});
