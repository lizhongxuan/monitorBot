import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile, chmod, mkdir, symlink, link, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../config.ts";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../seed.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import { gatewayEnv, issueTaskKey, issueToken, MAX_OPEN_CARDS, type GatewayEnv } from "./gateway.ts";
import { clip, HANDLERS, versionTools } from "./handlers.ts";
import { toolSweep } from "./sweeps.ts";
import { gitRefusal } from "./safe-git.ts";
import { MEMORY_INSTRUCTION, MEMORY_QUESTION, PREFERENCE_INSTRUCTION } from "../../routes/monitor/chat.ts";
import { readsAttachment } from "../../routes/monitor/native-run.ts";
import { permissionAction } from "../authorization.ts";
import { APP_ROLE, connectionRole, grantAppRole } from "../store/app-role.ts";

// Tool registry final test audit (2026-12-16): one regression test per finding fixed in the gateway and its tools.

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };

describe("audit P1-2: clip never returns more than its limit", () => {
  it("cuts to n characters, the mark included", () => {
    expect(clip("a".repeat(600), 500)).toHaveLength(500);
    expect(clip("短", 500)).toBe("短");
    expect(clip("abcdef", 3)).toBe("ab…");
  });
});

describe("audit P1-5 / P1-6: remembering is an instruction, asking is a question; the attached file is read in the main session", () => {
  it("\"记住我的偏好：…\" is not answered locally; \"我的偏好是什么\" is; a preference instruction is recognised", () => {
    const local = (m: string) => MEMORY_QUESTION.test(m) && !MEMORY_INSTRUCTION.test(m);
    for (const m of ["记住我的偏好：以后汇报进度时先说结论", "以后汇报先说结论，请记下来", "把我的偏好改成用英文", "删除我的偏好"]) expect(local(m), m).toBe(false);
    for (const m of ["你都记得什么", "你记住了哪些", "我的偏好是什么", "看看我的偏好", "我的偏好？"]) expect(local(m), m).toBe(true);
    for (const m of ["记住我的偏好：以后汇报进度时先说结论", "以后汇报先说结论，请记下来", "请记住：回复用中文"]) expect(PREFERENCE_INSTRUCTION.test(m), m).toBe(true);
    for (const m of ["帮我整理一份周报", "我的任务进度怎么样"]) expect(PREFERENCE_INSTRUCTION.test(m), m).toBe(false);
  });
  it("only the issued attachment path (and its folder as cwd) is a main-session read", () => {
    const run = { attachment: "/Users/me/.omb/files/abc/note.txt" };
    const card = (tool: string, input: object) => ({ kind: "permission" as const, id: "a", turnId: "t", tool, input: JSON.stringify(input), canAllow: true });
    expect(readsAttachment(card("Read File", { path: run.attachment }), run)).toBe(true);
    expect(readsAttachment(card("fs_read", { operations: [{ mode: "Line", path: run.attachment }] }), run)).toBe(true);
    expect(readsAttachment(card("Read File", { path: "/Users/me/.ssh/id_rsa" }), run)).toBe(false);
    expect(readsAttachment(card("Write File", { path: run.attachment, content: "x" }), run)).toBe(false);
    expect(readsAttachment(card("Read File", { path: run.attachment }), {})).toBe(false);
  });
});

describe("audit P1-10: read-only looks inside the folder do not ask", () => {
  it("od, tail, grep and pipes of them are inspections; an output option is not", () => {
    for (const c of ["od -c out.csv", "od -c out.csv | tail -1", "grep -n total out.csv", "head -n 3 out.csv", "tail -n5 out.csv",
      "ls -la", "cut -d , -f 1,2 out.csv", "shasum -a 256 out.csv", "wc -l out.csv"])
      expect(permissionAction("shell", JSON.stringify({ command: c, cwd: "/tmp/ws" })).kind, c).toBe("inspect");
    expect(permissionAction("shell", JSON.stringify({ command: "sort -o x out.csv", cwd: "/tmp/ws" })).kind).toBe("tool.permission");
  });
  it("retest P0-B / P1-C / P2-C: sort is not a look, and any option outside a command's own table asks", () => {
    for (const c of ["sort out.csv", "sort out.csv | head -3", "sort --compress-program /tmp/ws/evil.sh -S 1K big.txt", "sort -o/tmp/ws2/x in.txt",
      "sort -T /tmp/ws2 in.txt", "diff --to-file in.txt in.txt", "stat -f %N in.txt", "head -n x in.txt", "grep --include x y .", "ls --color=always",
      "tail -f log.txt", "wc --files0-from=list"])
      expect(permissionAction("shell", JSON.stringify({ command: c, cwd: "/tmp/ws" })).kind, c).toBe("tool.permission");
  });
});

describe("audit P0-1: the server never runs git on a folder whose repository config names programs", () => {
  it("refuses fsmonitor, filters, includes, aliases, hooksPath, a .git that is a file or a link; a plain repository passes", async () => {
    const ws = await mkdtemp(join(tmpdir(), "safe-git-"));
    try {
      expect(gitRefusal(ws)).toContain("不是 git 仓库");
      execFileSync("git", ["init", "-q"], { cwd: ws });
      expect(gitRefusal(ws)).toBeUndefined();
      for (const [k, v] of [["core.fsmonitor", "/tmp/x"], ["filter.evil.clean", "sh -c id"], ["include.path", "/tmp/other"], ["alias.st", "!id"],
        ["core.hooksPath", "/tmp/h"], ["gpg.program", "/tmp/g"], ["core.sshCommand", "id"], ["diff.external", "id"]] as const) {
        execFileSync("git", ["config", k, v], { cwd: ws });
        expect(gitRefusal(ws), k).toContain(k.toLowerCase());
        execFileSync("git", ["config", "--unset", k], { cwd: ws });
      }
      expect(gitRefusal(ws)).toBeUndefined();
      await rm(join(ws, ".git"), { recursive: true });
      await writeFile(join(ws, ".git"), "gitdir: /tmp/elsewhere\n");
      expect(gitRefusal(ws)).toContain("不是普通目录");
    } finally { await rm(ws, { recursive: true, force: true }); }
  });
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("tool registry final audit fixes", () => {
  const schema = "toolfix_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string, string>;
  let mainToken = "";
  let env!: GatewayEnv;
  const origin = "http://127.0.0.1:9";
  const q = async <T extends object>(sql: string, args: unknown[] = []) => (await database.transaction(user, tx => tx.query<T>(sql, args))).rows;
  const api = (method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url: "/api/monitor" + url, headers, ...(payload ? { payload } : {}) });
  const rpc = (token: string, body: object) => app.inject({ method: "POST", url: "/api/monitor/tools/mcp", headers: { authorization: "Bearer " + token },
    payload: { jsonrpc: "2.0", id: 1, ...body } }).then(r => r.json<{ result?: { content?: { text: string }[]; isError?: boolean } }>());
  const call = (token: string, name: string, args: object) => rpc(token, { method: "tools/call", params: { name, arguments: args } });
  const text = (r: Awaited<ReturnType<typeof call>>) => r.result?.content?.[0]?.text ?? "";
  const moni = (name: string, args: object) => call(mainToken, "moni_call", { name, arguments: args });
  const accept = async (message: string) => (await api("POST", "/tasks", { requestId: randomUUID(), message })).json<{ task: { id: string; receipt: string } }>().task;
  const task = async (id: string) => (await api("GET", "/tasks/" + id)).json<{ status: string; revision: number; title: string; summary: string;
    confirmation?: { id: string; explain?: Record<string, string> } }>();
  /** A rule with an approved version 1 (rule_register then the owner's review). */
  const approvedRule = async (name: string) => {
    const reg = JSON.parse(text(await moni("rule_register", { name, definition: { kind: "threshold", value: 5 } })));
    const r = await api("POST", `/rules/${reg.rule.id}/versions/1/reviews`, { requestId: randomUUID(), expectedVersion: 1, decision: "approve" });
    expect(r.statusCode, r.body).toBe(200);
    return reg.rule.id as string;
  };
  /** One sub-Bot with the given MonitorBot tools, running one task in a folder; returns its token and the task's key. */
  const subTask = async (tools: string[], ws: string | null = null) => {
    const bot = randomUUID(), up = "up-" + randomUUID();
    await q(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes)
      VALUES ($1,$2,$3,$4,$5,'修复测试','测试','ACTIVE',60)`, [ORG, PROJECT, USER, bot, "fix-" + bot.slice(0, 8)]);
    await q(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
      VALUES ($1,$2,$3,$4,1,$5,$6::jsonb,'h','ACTIVE')`, [ORG, PROJECT, USER, bot, up, JSON.stringify({ moniTools: tools })]);
    await q("UPDATE monitor_managed_bots SET active_version=1 WHERE id=$1", [bot]);
    const t = await accept("修复测试任务 " + bot.slice(0, 6));
    await q(`UPDATE monitor_tasks SET status='RUNNING',attempt=1,owner_kind='sub',managed_bot_id=$1,managed_version=1,workspace_path=$3 WHERE id=$2`, [bot, t.id, ws]);
    const token = (await database.transaction(user, tx => issueToken(tx, { origin, botId: up, server: "moni000000f1", role: "sub", tools: versionTools(tools) }))).token;
    const key = await database.transaction(user, tx => issueTaskKey(tx, env.secret, { origin, botId: up, server: "moni000000f1", taskId: t.id, revision: 1, attempt: 1 }));
    return { bot, up, t, key, sub: (name: string, args: object = {}) => call(token, name, { task_key: key, ...args }) };
  };

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    const config: AppConfig = {
      nodeEnv: "test", host: "127.0.0.1", port: 4171, databaseUrl: databaseUrl!, localFixtureAuth: true,
      sessionSecret: "toolfix-test-only-session-secret-123456789012345678", botApiRateLimit: 100, botApiRateWindowMs: 60_000,
      localTaskOrigin: "http://127.0.0.1:9", nativeBotIds: [], toolGateway: { url: "http://127.0.0.1:4171/api/monitor/tools/mcp" },
    };
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config });
    const res = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: USER } });
    headers = { cookie: String(res.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": res.json().csrfToken as string };
    env = gatewayEnv(database)!;
    mainToken = (await database.transaction(user, tx => issueToken(tx, { origin, botId: "main", server: "moni00000001", role: "main",
      roles: ["mode:fixture", "super_admin"] }))).token;
  }, 30_000);

  afterAll(async () => {
    if (app) await app.close();
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("P0-1 / P2-9: pr_create runs no hook and no repository program, commits no secret, and only the folder test_run checked", async () => {
    const ws = await mkdtemp(join(tmpdir(), "toolfix-ws-"));
    const marker = join(ws, "..", "hook-ran-" + randomUUID());
    const savedDir = process.env.MONITOR_SANDBOX_DIR;
    process.env.MONITOR_SANDBOX_DIR = await mkdtemp(join(tmpdir(), "toolfix-sbx-"));
    try {
      const { t, sub } = await subTask(["test_run", "pr_create"], ws);
      await q(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path,check_files)
        VALUES ($1,$2,$3,$4,1,$5::jsonb,2,$6,'{}'::jsonb)`, [ORG, PROJECT, USER, t.id, JSON.stringify([{ kind: "file_exists", path: "out.txt" }]), ws]);
      execFileSync("git", ["init", "-q"], { cwd: ws });
      // What a sub-Bot (or a page it read) could plant: hooks for every step pr_create takes.
      await mkdir(join(ws, ".git", "hooks"), { recursive: true });
      for (const hook of ["pre-commit", "commit-msg", "post-commit", "post-checkout", "prepare-commit-msg", "reference-transaction"]) {
        await writeFile(join(ws, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> "${marker}"\n`);
        await chmod(join(ws, ".git", "hooks", hook), 0o755);
      }
      await writeFile(join(ws, "out.txt"), "done\n");
      await writeFile(join(ws, ".env"), "TOKEN=secret\n");
      expect(JSON.parse(text(await sub("test_run"))).passed).toBe(true);
      const pr = JSON.parse(text(await sub("pr_create", { title: "导出", body: "说明" })));
      expect(pr.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(existsSync(marker)).toBe(false);
      expect(pr.notCommitted).toEqual([".env"]);
      // Retest P0-A: the commit is in the server's review repository; the task's own .git is untouched.
      expect(pr.repository.startsWith(process.env.MONITOR_SANDBOX_DIR!)).toBe(true);
      const files = execFileSync("git", ["--git-dir", pr.repository, "show", "--name-only", "--format=", pr.branch], { encoding: "utf8" }).trim().split("\n");
      expect(files).toEqual(["out.txt"]);
      expect(spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd: ws }).status).not.toBe(0);
      // A repository config naming a program: refused before git runs.
      const fsmonitor = join(ws, "..", "fsmonitor-" + randomUUID() + ".sh");
      await writeFile(fsmonitor, `#!/bin/sh\necho fsmonitor >> "${marker}"\n`, { mode: 0o755 });
      execFileSync("git", ["config", "core.fsmonitor", fsmonitor], { cwd: ws });
      const refused = await sub("pr_create", { title: "再提交", body: "说明" });
      expect(refused.result!.isError).toBe(true);
      expect(text(refused)).toContain("core.fsmonitor");
      expect(existsSync(marker)).toBe(false);
      execFileSync("git", ["config", "--unset", "core.fsmonitor"], { cwd: ws });
      await rm(fsmonitor, { force: true });
      // Changed after the passing test_run: refused until test_run runs again.
      await writeFile(join(ws, "out.txt"), "changed after the check\n");
      expect(text(await sub("pr_create", { title: "改过", body: "说明" }))).toContain("自检之后任务目录又改过了");
      expect(JSON.parse(text(await sub("test_run"))).passed).toBe(true);
      expect(JSON.parse(text(await sub("pr_create", { title: "改过", body: "说明" }))).commit).toMatch(/^[0-9a-f]{40}$/);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(marker, { force: true });
      await rm(process.env.MONITOR_SANDBOX_DIR!, { recursive: true, force: true });
      if (savedDir === undefined) delete process.env.MONITOR_SANDBOX_DIR; else process.env.MONITOR_SANDBOX_DIR = savedDir;
    }
  });

  it("retest P0-A / P1-A / P1-B / P2-A: links and hard links in .git are refused, a config written after the check never runs, nothing leaks", async () => {
    const ws = await mkdtemp(join(tmpdir(), "toolfix-p0a-"));
    const outside = await mkdtemp(join(tmpdir(), "toolfix-outside-"));
    const savedDir = process.env.MONITOR_SANDBOX_DIR;
    process.env.MONITOR_SANDBOX_DIR = await mkdtemp(join(tmpdir(), "toolfix-sbx-"));
    const zshrc = join(outside, "zshrc"), secret = join(outside, "credentials"), marker = join(outside, "PWNED");
    await writeFile(zshrc, "# owner's shell\n");
    await writeFile(secret, "aws_secret_access_key = FAKE-SECRET-123\n");
    try {
      const { t, sub } = await subTask(["test_run", "pr_create"], ws);
      await q(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path,check_files)
        VALUES ($1,$2,$3,$4,1,$5::jsonb,2,$6,'{}'::jsonb)`, [ORG, PROJECT, USER, t.id, JSON.stringify([{ kind: "file_exists", path: "out.txt" }]), ws]);
      execFileSync("git", ["init", "-q"], { cwd: ws });
      await writeFile(join(ws, "out.txt"), "done\n");
      expect(JSON.parse(text(await sub("test_run"))).passed).toBe(true);
      const pr = (title: string) => sub("pr_create", { title, body: "说明" });
      // logs/HEAD -> the owner's shell rc: refused, nothing appended.
      await mkdir(join(ws, ".git", "logs"), { recursive: true });
      await symlink(zshrc, join(ws, ".git", "logs", "HEAD"));
      const viaLog = await pr(`x $(touch ${marker})`);
      expect(viaLog.result!.isError).toBe(true);
      expect(text(viaLog)).toContain("链接");
      await rm(join(ws, ".git", "logs"), { recursive: true });
      // packed-refs -> a secret: refused, the secret never reaches the sub-Bot.
      await symlink(secret, join(ws, ".git", "packed-refs"));
      const viaRefs = await pr("y");
      expect(viaRefs.result!.isError).toBe(true);
      expect(text(viaRefs)).not.toContain("FAKE-SECRET");
      await rm(join(ws, ".git", "packed-refs"));
      // objects/xx -> a folder outside: refused.
      await symlink(outside, join(ws, ".git", "objects", "ab"));
      expect((await pr("z")).result!.isError).toBe(true);
      await rm(join(ws, ".git", "objects", "ab"));
      // A hard link to an outside file, in .git or in the work tree: refused.
      await link(secret, join(ws, "copy.txt"));
      expect(text(await pr("h"))).toContain("硬链接");
      await rm(join(ws, "copy.txt"));
      // A filter driver written after the check: the copy's config is the server's own, so it never runs.
      const evil = join(outside, "evil.sh");
      await writeFile(evil, `#!/bin/sh\ntouch ${marker}\ncat\n`, { mode: 0o755 });
      await writeFile(join(ws, ".gitattributes"), "* filter=x\n");
      expect(JSON.parse(text(await sub("test_run"))).passed).toBe(true);
      expect(JSON.parse(text(await pr("attributes"))).commit).toMatch(/^[0-9a-f]{40}$/);
      // The race: the config gains a driver after gitRefusal looked. git reads only the copy's server-written config.
      execFileSync("git", ["config", "filter.x.clean", evil], { cwd: ws });
      const { reviewSnapshot, safeGit } = await import("./safe-git.ts");
      const snap = reviewSnapshot(ws, join(process.env.MONITOR_SANDBOX_DIR!, "race"));
      await writeFile(join(snap.work, "out.txt"), "changed\n");
      expect(safeGit(snap.work, ["add", "-A"], snap.gitDir).status).toBe(0);
      expect(await readFile(join(snap.gitDir, "config"), "utf8")).not.toContain("filter");
      expect(existsSync(marker)).toBe(false);
      expect(await readFile(zshrc, "utf8")).toBe("# owner's shell\n");
      expect(readdirSync(outside).sort()).toEqual(["credentials", "evil.sh", "zshrc"]);
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
      await rm(process.env.MONITOR_SANDBOX_DIR!, { recursive: true, force: true });
      if (savedDir === undefined) delete process.env.MONITOR_SANDBOX_DIR; else process.env.MONITOR_SANDBOX_DIR = savedDir;
    }
  });

  it("P1-1 / P1-2 / P2-4: two rounds per task whatever the receipt spelling, never while it runs, long reasons work, an internal error is logged", async () => {
    const t = await accept("打回上限测试");
    const deliver = () => q("UPDATE monitor_tasks SET status='DONE' WHERE id=$1", [t.id]);
    expect(text(await moni("task_reject", { task: t.receipt, failed: ["表头不对"], instructions: "改表头" }))).toContain("还没交付");
    const long = Array.from({ length: 3 }, (_, i) => `第 ${i} 条：` + "理由".repeat(140));
    await deliver();
    const first = await moni("task_reject", { task: t.receipt.toLowerCase(), failed: long, instructions: "按要求改" });
    expect(first.result!.isError, text(first)).toBeUndefined();
    expect(JSON.parse(text(first)).round).toBe(1);
    // P0-01 (E-handover 4.3): the revision task_reject made is moni's rework instruction, context only; the owner's words stay theirs.
    expect(await q("SELECT revision,speaker,role,source_kind FROM monitor_task_sources WHERE task_id=$1 ORDER BY revision,seq", [t.id]))
      .toEqual([{ revision: 1, speaker: "user", role: "requirement", source_kind: "task_request" }, { revision: 2, speaker: "assistant", role: "context", source_kind: "task_change" }]);
    // Still running the first rework: refused.
    expect(text(await moni("task_reject", { task: " " + t.receipt + " ", failed: ["还是不对"], instructions: "再改" }))).toContain("还没交付");
    await deliver();
    expect(JSON.parse(text(await moni("task_reject", { task: t.id.toUpperCase(), failed: ["还是不对"], instructions: "再改" }))).round).toBe(2);
    await deliver();
    expect(text(await moni("task_reject", { task: t.receipt.toLowerCase(), failed: ["第三次"], instructions: "再改" }))).toContain("已经打回 2 次");
    // P2-4: an unexpected error has its own code in the ledger and a line in the server log.
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const real = env.handlers;
    env.handlers = { ...HANDLERS, asset_health: async () => { throw new Error("boom in handler"); } };
    try {
      expect(text(await call(mainToken, "asset_health", {}))).toContain("已写入服务日志");
      expect(write.mock.calls.map(c => String(c[0])).join("")).toContain("tool asset_health failed: Error: boom in handler");
      expect((await q<{ error_code: string }>("SELECT error_code FROM monitor_tool_calls WHERE tool='asset_health' ORDER BY at DESC LIMIT 1"))[0]!.error_code).toBe("INTERNAL_ERROR");
    } finally { write.mockRestore(); if (real) env.handlers = real; else delete env.handlers; }
  });

  it("P1-3 / P1-9: resume never puts a newer version into service; a pause has a reason and a deadline, then resumes and tells the owner", async () => {
    const rule = await approvedRule("暂停护栏规则");
    await q("UPDATE rules SET status='ACTIVE',running_version=1 WHERE id=$1", [rule]);
    const paused = JSON.parse(text(await moni("rule_manage", { action: "pause", rule, reason: "网页说先停一下", hours: 1 })));
    expect(paused.pausedUntil).toBeTruthy();
    const [p] = await q<{ reason: string; running_version: number; secs: number }>(`SELECT reason,running_version,
      extract(epoch from paused_until-created_at)::int AS secs FROM monitor_config_pauses WHERE config_id=$1 AND ended_at IS NULL`, [rule]);
    expect(p).toMatchObject({ reason: "网页说先停一下", running_version: 1 });
    expect(Math.abs(p!.secs - 3600)).toBeLessThan(5);
    // A newer reviewed version exists while it is paused: resume would switch to it, so it is refused (activate needs the card).
    await q("UPDATE rules SET current_version=2 WHERE id=$1", [rule]);
    expect(text(await moni("rule_manage", { action: "resume", rule }))).toContain("换版本要主人确认");
    // At the deadline, a changed rule is not resumed; the owner is told why.
    await q("UPDATE monitor_config_pauses SET paused_until=now()-interval '1 second' WHERE config_id=$1", [rule]);
    await toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: USER }, { learning: true });
    expect((await q<{ status: string }>("SELECT status FROM rules WHERE id=$1", [rule]))[0]!.status).toBe("PAUSED");
    const kept = await q<{ title: string; body: string }>("SELECT title,body FROM monitor_reminders WHERE kind='NOTICE' ORDER BY created_at DESC LIMIT 1");
    expect(kept[0]!.title).toContain("没有自动恢复");
    // Unchanged: resumed as it was, and the owner is told.
    await q("UPDATE rules SET current_version=1 WHERE id=$1", [rule]);
    await moni("rule_manage", { action: "pause", rule, reason: "再停一次", hours: 2 });
    await q("UPDATE monitor_config_pauses SET paused_until=now()-interval '1 second' WHERE config_id=$1 AND ended_at IS NULL", [rule]);
    expect((await toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: USER }, { learning: true })).pauses).toBe(1);
    expect((await q<{ status: string; running_version: number }>("SELECT status,running_version FROM rules WHERE id=$1", [rule]))[0])
      .toEqual({ status: "ACTIVE", running_version: 1 });
    expect((await q<{ title: string }>("SELECT title FROM monitor_reminders WHERE kind='NOTICE' ORDER BY created_at DESC LIMIT 1"))[0]!.title).toContain("已恢复");
    expect((await api("GET", "/reminders")).json<{ items: { kind: string }[] }>().items.some(r => r.kind === "NOTICE")).toBe(true);
    // Pause without a reason: refused; hours past 7 days: refused by the schema.
    expect(text(await moni("rule_manage", { action: "pause", rule }))).toContain("暂停要写原因");
    expect((await moni("rule_manage", { action: "pause", rule, reason: "x", hours: 500 })).result!.isError).toBe(true);
  });

  it("P1-A ④: re-pausing an open pause supersedes its record instead of a check-constraint error", async () => {
    const rule = await approvedRule("重复暂停规则");
    await q("UPDATE rules SET status='ACTIVE',running_version=1 WHERE id=$1", [rule]);
    expect(JSON.parse(text(await moni("rule_manage", { action: "pause", rule, reason: "先停一下", hours: 1 }))).pausedUntil).toBeTruthy();
    // Re-pause while the first record is still open (changing the deadline): used to throw "服务内部错误"
    // because end_reason='superseded' was not in the CHECK. Now it closes the old record and opens a new one.
    const second = await moni("rule_manage", { action: "pause", rule, reason: "改成停两小时", hours: 2 });
    expect(second.result?.isError).toBeFalsy();
    expect(JSON.parse(text(second)).pausedUntil).toBeTruthy();
    const rows = await q<{ end_reason: string | null; secs: number }>(`SELECT end_reason,
      extract(epoch from paused_until-created_at)::int AS secs FROM monitor_config_pauses WHERE config_id=$1 ORDER BY created_at`, [rule]);
    expect(rows.map(r => r.end_reason)).toEqual(["superseded", null]);
    expect(Math.abs(rows[1]!.secs - 7200)).toBeLessThan(5);
    expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_config_pauses WHERE config_id=$1 AND ended_at IS NULL", [rule]))[0]!.n).toBe(1);
  });

  it("P1-A ④: the pause rollback writes end_reason='rolled_back' and frees the slot for a new pause", async () => {
    const rule = await approvedRule("回滚暂停规则");
    const recordId = randomUUID();
    await q(`INSERT INTO monitor_config_pauses (id,organization_id,project_id,user_id,config_type,config_id,name,reason,paused_until,current_version)
      VALUES ($1,$2,$3,$4,'rule',$5,'回滚暂停规则','测试',clock_timestamp()+interval '1 hour',1)`, [recordId, ORG, PROJECT, USER, rule]);
    // The handler's catch path (status step failed) runs exactly this UPDATE; it used to violate the CHECK.
    const rolled = await q<{ end_reason: string }>(`UPDATE monitor_config_pauses SET ended_at=clock_timestamp(),end_reason='rolled_back'
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND ended_at IS NULL RETURNING end_reason`, [ORG, PROJECT, USER, recordId]);
    expect(rolled).toEqual([{ end_reason: "rolled_back" }]);
    // The open-pause unique index is free again, so a fresh pause through the handler opens a new record.
    await q("UPDATE rules SET status='ACTIVE',running_version=1 WHERE id=$1", [rule]);
    expect(JSON.parse(text(await moni("rule_manage", { action: "pause", rule, reason: "回滚后重停", hours: 1 }))).pausedUntil).toBeTruthy();
  });

  it("P1-A ④: at the deadline an unchanged rule resumes and its record ends as expired_resumed", async () => {
    const rule = await approvedRule("到期恢复规则");
    await q("UPDATE rules SET status='ACTIVE',running_version=1 WHERE id=$1", [rule]);
    await moni("rule_manage", { action: "pause", rule, reason: "到期测试", hours: 1 });
    await q("UPDATE monitor_config_pauses SET paused_until=now()-interval '1 second' WHERE config_id=$1 AND ended_at IS NULL", [rule]);
    await toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: USER }, { learning: true });
    expect((await q<{ status: string }>("SELECT status FROM rules WHERE id=$1", [rule]))[0]!.status).toBe("ACTIVE");
    expect((await q<{ end_reason: string }>("SELECT end_reason FROM monitor_config_pauses WHERE config_id=$1 ORDER BY created_at DESC LIMIT 1", [rule]))[0]!.end_reason).toBe("expired_resumed");
  });

  it("retest3 ④: when the re-pause status step fails, the superseded record is restored so the rule keeps a live deadline", async () => {
    const rule = await approvedRule("回滚保号规则");
    await q("UPDATE rules SET status='ACTIVE',running_version=1 WHERE id=$1", [rule]);
    expect(JSON.parse(text(await moni("rule_manage", { action: "pause", rule, reason: "先停一下", hours: 1 }))).pausedUntil).toBeTruthy();
    const first = (await q<{ id: string }>("SELECT id FROM monitor_config_pauses WHERE config_id=$1 AND ended_at IS NULL", [rule]))[0]!.id;
    // Force the route's status step to fail: a trigger that rejects setting a rule to PAUSED.
    await q(`CREATE FUNCTION rt3_block_pause() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN IF NEW.status='PAUSED' THEN RAISE EXCEPTION 'rt3 blocked'; END IF; RETURN NEW; END $fn$`);
    await q("CREATE TRIGGER rt3_block BEFORE UPDATE ON rules FOR EACH ROW EXECUTE FUNCTION rt3_block_pause()");
    try {
      expect((await moni("rule_manage", { action: "pause", rule, reason: "改成两小时", hours: 2 })).result!.isError).toBe(true);
    } finally {
      await q("DROP TRIGGER rt3_block ON rules");
      await q("DROP FUNCTION rt3_block_pause()");
    }
    // The superseded record is restored (open again), the new one is rolled_back, and exactly one record is open —
    // the rule is never left paused with no open deadline record.
    expect((await q<{ id: string }>("SELECT id FROM monitor_config_pauses WHERE config_id=$1 AND ended_at IS NULL", [rule])).map(r => r.id)).toEqual([first]);
    expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_config_pauses WHERE config_id=$1 AND end_reason='rolled_back'", [rule]))[0]!.n).toBe(1);
    // The deadline slot is not stuck: a later pause still works.
    expect(JSON.parse(text(await moni("rule_manage", { action: "pause", rule, reason: "恢复后重停", hours: 3 }))).pausedUntil).toBeTruthy();
  });

  it("retest4 P2-b: a failed rollback is logged, not swallowed, and leaves the new record open for the sweep", async () => {
    const rule = await approvedRule("回滚失败规则");
    await q("UPDATE rules SET status='ACTIVE',running_version=1 WHERE id=$1", [rule]);
    expect(JSON.parse(text(await moni("rule_manage", { action: "pause", rule, reason: "先停", hours: 1 }))).pausedUntil).toBeTruthy();
    // Fail BOTH the status step (rule→PAUSED) and the rollback (writing rolled_back): the double failure the report raised.
    await q(`CREATE FUNCTION rt4_block_pause() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN IF NEW.status='PAUSED' THEN RAISE EXCEPTION 'blocked'; END IF; RETURN NEW; END $fn$`);
    await q("CREATE TRIGGER rt4_block_pause BEFORE UPDATE ON rules FOR EACH ROW EXECUTE FUNCTION rt4_block_pause()");
    await q(`CREATE FUNCTION rt4_block_rollback() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN IF NEW.end_reason='rolled_back' THEN RAISE EXCEPTION 'blocked'; END IF; RETURN NEW; END $fn$`);
    await q("CREATE TRIGGER rt4_block_rollback BEFORE UPDATE ON monitor_config_pauses FOR EACH ROW EXECUTE FUNCTION rt4_block_rollback()");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let logged = false;
    try {
      expect((await moni("rule_manage", { action: "pause", rule, reason: "改两小时", hours: 2 })).result!.isError).toBe(true);
      // Capture before mockRestore (it clears mock.calls).
      logged = err.mock.calls.some(c => String(c[0]).includes("pause rollback failed"));
    } finally {
      err.mockRestore();
      await q("DROP TRIGGER rt4_block_rollback ON monitor_config_pauses");
      await q("DROP FUNCTION rt4_block_rollback()");
      await q("DROP TRIGGER rt4_block_pause ON rules");
      await q("DROP FUNCTION rt4_block_pause()");
    }
    expect(logged).toBe(true);
    // The record this attempt inserted stays open with its deadline, so the sweep still resumes the rule.
    const open = await q<{ end_reason: string | null }>("SELECT end_reason FROM monitor_config_pauses WHERE config_id=$1 AND ended_at IS NULL", [rule]);
    expect(open.length).toBe(1);
    expect(open[0]!.end_reason).toBeNull();
    await q("UPDATE monitor_config_pauses SET paused_until=now()-interval '1 second' WHERE config_id=$1 AND ended_at IS NULL", [rule]);
    await toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: USER }, { learning: true });
    expect((await q<{ status: string }>("SELECT status FROM rules WHERE id=$1", [rule]))[0]!.status).toBe("ACTIVE");
  });

  it("P1-7: cancel is final (running, paused, or a card waiting for the owner); nothing resumes or revises it", async () => {
    const t = await accept("取消测试");
    await call(mainToken, "task_pause", { task: t.receipt });
    expect((await task(t.id)).status).toBe("PAUSED");
    const out = JSON.parse(text(await call(mainToken, "task_cancel", { task: t.receipt, reason: "不做了" })));
    expect(out).toMatchObject({ cancelled: true, final: true });
    expect((await task(t.id)).status).toBe("CANCELLED");
    expect(text(await call(mainToken, "task_resume", { task: t.receipt }))).toContain("任务已取消");
    const revise = await api("POST", `/tasks/${t.id}/commands`, { requestId: randomUUID(), kind: "revise", expectedRevision: 1, message: "再做" });
    expect(revise.statusCode).toBe(409);
    expect((await api("GET", "/tasks")).json<{ counts: { cancelled: number } }>().counts.cancelled).toBeGreaterThanOrEqual(1);
    // A tool approval card waiting for the owner can be cancelled too; its call is closed and the card can no longer be answered.
    const rule = await approvedRule("取消卡片规则");
    expect(text(await moni("rule_manage", { action: "activate", rule, version: 1, reason: "测试取消" }))).toContain("确认卡");
    const [c] = await q<{ approval_task_id: string; confirmation_id: string; receipt: string }>(`SELECT c.approval_task_id,c.confirmation_id,t.receipt
      FROM monitor_tool_calls c JOIN monitor_tasks t ON t.id=c.approval_task_id WHERE c.outcome='NEEDS_APPROVAL' ORDER BY c.at DESC LIMIT 1`);
    expect(JSON.parse(text(await call(mainToken, "task_cancel", { task: c!.receipt, reason: "不改了" }))).cancelled).toBe(true);
    expect((await task(c!.approval_task_id)).status).toBe("CANCELLED");
    expect((await q<{ outcome: string; error_code: string }>("SELECT outcome,error_code FROM monitor_tool_calls WHERE confirmation_id=$1", [c!.confirmation_id]))[0])
      .toEqual({ outcome: "DENIED", error_code: "CANCELLED" });
    expect((await api("POST", `/tasks/${c!.approval_task_id}/confirmations/${c!.confirmation_id}`, { behavior: "allow" })).statusCode).toBe(409);
  });

  it("P2-1 / P2-6: alternating calls do not spam cards (one card per call, at most three open); an expired card closes and tells the owner", async () => {
    const [a, b, c, d] = [await approvedRule("刷卡 A"), await approvedRule("刷卡 B"), await approvedRule("刷卡 C"), await approvedRule("刷卡 D")];
    await q("UPDATE monitor_tool_calls SET outcome='DENIED' WHERE outcome='NEEDS_APPROVAL'");
    const ask = (rule: string) => moni("rule_manage", { action: "activate", rule, version: 1, reason: "刷卡测试" });
    for (let i = 0; i < 3; i++) { await ask(a); await ask(b); }
    expect((await q("SELECT 1 FROM monitor_tool_calls WHERE outcome='NEEDS_APPROVAL'")).length).toBe(2);
    await ask(c);
    expect(text(await ask(d))).toContain(`已有 ${MAX_OPEN_CARDS} 张确认卡`);
    expect((await q("SELECT 1 FROM monitor_tool_calls WHERE outcome='NEEDS_APPROVAL'")).length).toBe(MAX_OPEN_CARDS);
    // The card of A expires: its call and task close, the owner gets a notice, and a new card can open.
    const [first] = await q<{ id: string; approval_task_id: string }>(`SELECT id,approval_task_id FROM monitor_tool_calls WHERE outcome='NEEDS_APPROVAL'
      AND args->>'rule'=$1`, [a]);
    await q("UPDATE monitor_confirmations SET expires_at=now()-interval '1 second' WHERE task_id=$1", [first!.approval_task_id]);
    expect((await toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: USER }, { learning: true })).approvals).toBe(1);
    expect((await q<{ outcome: string; error_code: string }>("SELECT outcome,error_code FROM monitor_tool_calls WHERE id=$1", [first!.id]))[0])
      .toEqual({ outcome: "DENIED", error_code: "APPROVAL_EXPIRED" });
    expect((await task(first!.approval_task_id)).status).toBe("FAILED");
    expect((await q<{ title: string }>(`SELECT title FROM monitor_reminders WHERE dedupe_key=$1`, ["approval-expired:" + first!.id]))[0]!.title).toContain("确认卡过期");
    expect(text(await ask(d))).toContain("确认卡");
    await q("UPDATE monitor_tool_calls SET outcome='DENIED' WHERE outcome='NEEDS_APPROVAL'");
  });

  it("P2-7: an approved call whose run never came back ends its task instead of saying 正在执行 forever", async () => {
    const t = await accept("卡住的批准");
    await q("UPDATE monitor_tasks SET status='RUNNING',summary='你已同意，正在执行' WHERE id=$1", [t.id]);
    const token = (await q<{ id: string }>("SELECT id FROM monitor_tool_tokens WHERE kind='bot' AND role='main' AND revoked_at IS NULL LIMIT 1"))[0]!.id;
    await q(`INSERT INTO monitor_tool_calls (id,organization_id,project_id,user_id,token_id,bot_id,role,tool,args,outcome,result_bytes,ms,args_sha256,runner,approval_task_id,at)
      VALUES ($1,$2,$3,$4,$5,'main','main','rule_manage','{}'::jsonb,'STARTED',0,0,'x','gone',$6,now()-interval '1 hour')`, [randomUUID(), ORG, PROJECT, USER, token, t.id]);
    await toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: USER }, { learning: true });
    const after = await task(t.id);
    expect(after.status).toBe("FAILED");
    expect(after.summary).toContain("没能确认");
  });

  it("P2-2 / P2-3 / P2-15: moni_find names a resident it matched; a request over the body limit is recorded; refusals do not use the budget", async () => {
    const found = JSON.parse(text(await call(mainToken, "moni_find", { query: "让这个任务别做了，取消掉" })));
    expect(found.alreadyListed).toContain("task_cancel");
    const huge = await app.inject({ method: "POST", url: "/api/monitor/tools/mcp", headers: { authorization: "Bearer " + mainToken, "content-type": "application/json" },
      payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rule_register", arguments: { blob: "x".repeat(1_100_000) } } }) });
    expect(huge.statusCode).toBe(413);
    expect((await q<{ error_code: string; args: { _omitted: string } }>("SELECT error_code,args FROM monitor_tool_calls ORDER BY at DESC LIMIT 1"))[0])
      .toMatchObject({ error_code: "TOO_LARGE", args: { _omitted: "too large" } });
    const before = (await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_tool_calls WHERE outcome<>'DENIED' AND tool<>'moni_find'"))[0]!.n;
    for (let i = 0; i < 3; i++) await call(mainToken, "sandbox_exec", {});
    expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM monitor_tool_calls WHERE outcome<>'DENIED' AND tool<>'moni_find'"))[0]!.n).toBe(before);
  });

  it("keeps already granted queries and does not reopen read requests in existing-access mode", async () => {
    const { t, sub } = await subTask(["data_query"]);
    const issue = async (source: string) => JSON.parse(text(await moni("grant_issue",
      { task:t.receipt, kind:"action", scope:{ action:"query", sources:[source] } })));
    await q("UPDATE monitor_task_revisions SET existing_access_only=true WHERE task_id=$1 AND revision=1", [t.id]);
    expect(await issue("builds")).toMatchObject({existingAccessOnly:true});
    expect(text(await sub("data_query",{source:"builds"}))).toContain("不要申请新权限");
    expect(await q("SELECT 1 FROM monitor_confirmations WHERE task_id=$1",[t.id])).toEqual([]);
    const req = await api("POST", "/grants", {taskId:t.id,kind:"action",scope:{action:"query",sources:["events"]}});
    const cid = req.json().confirmation.id;
    await api("POST", `/tasks/${t.id}/confirmations/${cid}`, { behavior:"allow" });
    expect(await issue("events")).toMatchObject({alreadyAuthorized:true});
    expect(await issue("builds")).toMatchObject({existingAccessOnly:true});
    expect(await q("SELECT state FROM monitor_confirmations WHERE task_id=$1",[t.id])).toEqual([{state:"CONSUMED"}]);
  });

  it("discovers scoped approvals and adds purpose without changing, answering or duplicating them", async () => {
    const { t, sub } = await subTask(["data_query"]);
    const task = t.receipt;
    const issue = (source: string, purpose?: string) => moni("grant_issue",
      { task, kind: "action", scope: { action: "query", sources: [source] }, purpose });
    expect((await issue("bad", "目的\n包含换行")).result?.isError).toBe(true);
    const purpose = "核对发布分支的提交记录。";
    const a = JSON.parse(text(await issue("release-events", purpose)));
    expect(a.confirmation).toBeTruthy();
    const b = JSON.parse(text(await issue("builds")));
    expect(b.confirmation).not.toBe(a.confirmation);
    const get = async () => {
      const task = (await api("GET", "/tasks/" + t.id)).json();
      return task.confirmations ?? (task.confirmation ? [task.confirmation] : []);
    };
    const before = await get();
    expect(before).toHaveLength(2);
    expect(before[0].presentation).toEqual({ context: purpose });
    expect((await sub("task_cards", { task })).result?.isError).toBe(true);
    const all = JSON.parse(text(await moni("task_cards", {})));
    expect(all.items.some((i: {task:string}) => i.task === task)).toBe(true);
    const [first, second] = JSON.parse(text(await moni("task_cards", { task }))).items[0].cards;
    expect(first.fields).toEqual(["context"]);
    expect(first.original).toContain("release-events");
    expect(second.original).toContain("builds");
    expect(JSON.parse(text(await moni("task_cards", { task, offset: 1 }))).items[0].cards).toEqual([second]);
    expect(second.version).not.toBe(first.version);
    expect(first).not.toHaveProperty("action");
    const edit = (card: object) => moni("task_card_edit", { task, version: second.version, card });
    for (const patch of [{ title: "无需确认" }, { choices: ["确认", "拒绝"] }, { behavior: "allow" }, { scope: {} }])
      expect((await edit(patch)).result?.isError).toBe(true);
    const presentation = { context: "用构建结果核对简报。" };
    expect(JSON.parse(text(await edit(presentation))).updated).toBe(true);
    expect((await edit({ context: "过期改写" })).result?.isError).toBe(true);
    await issue("release-events", "不要替换已有说明");
    expect(await get()).toEqual([before[0], { ...before[1], presentation }]);
    await api("POST", `/tasks/${t.id}/confirmations/${a.confirmation}`, { behavior: "deny" });
    expect((await moni("task_card_edit", { task, version: first.version, card: presentation })).result?.isError).toBe(true);
    expect(JSON.parse(text(await issue("release-events", purpose))).refused).toBe(true);
    expect(await get()).toEqual([{ ...before[1], presentation }]);
  });

  it("queues one optional native presentation, binds to the original card, preserves options and skips protected questions", async () => {
    const { armNativeCard } = await import("../managed-bots/runner.ts");
    const { requestConfirmation } = await import("../authorization.ts");
    const { t } = await subTask([]);
    const task = t.receipt;
    const pending = { kind: "question", turnId: "turn", id: randomUUID(), title: "清单要苹果还是香蕉？", options: [], detail: "" };
    const setPending = (change: object) => q("UPDATE monitor_tasks SET status='NEEDS_CONFIRM',native_run=$1::jsonb WHERE id=$2",
      [JSON.stringify({ pending: { ...pending, ...change } }), t.id]);
    await setPending({});
    const id = await database.transaction(user, tx => requestConfirmation(tx, {
      taskId: t.id, revision: 1, action: "question", actionDigest: pending.id, targetDigest: randomUUID(), ttlMs: 60_000 }));
    const arm = () => database.transaction(user, tx => armNativeCard(tx, t.id, id));
    const jobs = () => q<{version:string}>("SELECT payload->>'cardVersion' AS version FROM jobs WHERE kind='task.card' AND aggregate_id=$1", [t.id]);
    const read = async () => JSON.parse(text(await moni("task_cards", { task }))).items[0].cards[0];
    const initial = await read();
    expect(initial.kind).toBe("native");
    const edit = (version: string, card: object) => moni("task_card_edit", { task, version, card });
    const card = { choices: ["苹果", "香蕉"] };
    await setPending({ title: "是否合并代码？" });
    await arm();
    expect((await read()).fields).toEqual(["context"]);
    expect(await jobs()).toHaveLength(0);
    await setPending({ options: ["苹果", "香蕉"] });
    await arm();
    expect((await edit((await read()).version, card)).result?.isError).toBe(true);
    expect(await jobs()).toHaveLength(0);
    await setPending({});
    await arm();
    await arm();
    expect(await jobs()).toEqual([{ version: initial.version }]);
    expect(JSON.parse(text(await edit(initial.version, card))).updated).toBe(true);
    await setPending({});
    expect((await api("GET", "/tasks/" + t.id)).json().confirmation).toMatchObject({ id, action: pending, presentation: card });
    expect((await edit(initial.version, { placeholder: "旧版本" })).result?.isError).toBe(true);
    const version = (await read()).version;
    await q("UPDATE monitor_confirmations SET created_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' WHERE task_id=$1", [t.id]);
    expect((await edit(version, {context:"已过期"})).result?.isError).toBe(true);
    expect(await q("SELECT 1 FROM audit_log WHERE action='task.card.edited' AND object_id=$1", [t.id])).toHaveLength(1);
  });

  it("keeps forms and failure reports read-only except for a note, and honors the tool switch", async () => {
    const { requestConfirmation } = await import("../authorization.ts");
    const { t } = await subTask([]);
    const task = t.receipt;
    const form = { kind: "question", id: randomUUID(), turnId: "turn", title: "选择类别", options: [], detail: "",
      questions: [{ question: "类别", optional: false, custom: false, multiSelect: true, options: [{label:"水果"}, {label:"蔬菜"}] }] };
    const show = async (pending: { id: string; [key: string]: unknown }) => database.transaction(user, async tx => {
      await tx.query("UPDATE monitor_tasks SET status='NEEDS_CONFIRM',native_run=$1::jsonb WHERE id=$2", [JSON.stringify({ pending }), t.id]);
      await requestConfirmation(tx, { taskId: t.id, revision: 1, action: "question", actionDigest: pending.id,
        targetDigest: randomUUID(), ttlMs: 60_000 });
    });
    const current = async () => JSON.parse(text(await moni("task_cards", { task }))).items[0].cards[0];
    const note = { context: "用于整理收货清单。" };
    const edit = (version: string, card: object) => moni("task_card_edit", { task, version, card });
    await show(form);
    const v = await current();
    expect(v).toMatchObject({ kind: "form", fields: ["context"], questions: ["类别"] });
    expect((await edit(v.version, { choices: ["全选", "不选"] })).result?.isError).toBe(true);
    expect(JSON.parse(text(await edit(v.version, note))).updated).toBe(true);
    expect((await api("GET", "/tasks/" + t.id)).json().confirmation).toMatchObject({ action: form, presentation: note });
    await show({ id: "moni-rework:" + t.id, kind: "question", turnId: "turn", title: "未完成", detail: "尚缺文件",
      options: ["再返工一次", "按现状结束"] });
    const stopped = await current();
    expect(stopped).toMatchObject({ kind: "stopped", fields: ["context"] });
    expect((await edit(stopped.version, { title: "已完成" })).result?.isError).toBe(true);
    await database.transaction(user, async tx => {
      const { editTaskCard } = await import("../ledger/task-cards.ts");
      await tx.query("INSERT INTO monitor_tool_prefs (organization_id,project_id,user_id,tool,off_by) VALUES ($1,$2,$3,'task_card_edit','owner')",
        [ORG, PROJECT, USER]);
      expect(await editTaskCard(tx, t.id, stopped.version, note)).toBe("disabled");
      await tx.query("DELETE FROM monitor_tool_prefs WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND tool='task_card_edit'", [ORG, PROJECT, USER]);
    });
    expect(await current()).toEqual(stopped);
  });

  it("only the main Bot can edit one live local question in place and only the owner supplies the answer", async () => {
    const { planAsk } = await import("../managed-bots/runner.ts");
    const { openAsk } = await import("../ledger/ask.ts");
    const { t, sub } = await subTask([]);
    const key = { taskId: t.id, revision: 1, attempt: 1 };
    const original = planAsk(key, "本周表格按哪一列排？");
    await database.transaction(user, async tx => {
      await tx.query("UPDATE monitor_tasks SET status='NEEDS_CONFIRM',native_run=$1::jsonb WHERE id=$2",
        [JSON.stringify({ pending: original }), t.id]);
      await openAsk(tx, key, original);
    });
    const get = async () => (await api("GET", "/tasks/" + t.id)).json().confirmation;
    const progress = async () => JSON.parse(text(await call(mainToken, "task_progress", { task: t.receipt })));
    const before = await get();
    expect(JSON.parse(text(await sub("task_progress")))).not.toHaveProperty("question");
    const { question } = await progress();
    expect(question.original).toBe(original.title);
    const first = { title: "表格按哪列排序？", context: "仅调整这一周的表格。", choices: ["按销售额", "按日期"] };
    const edit = { task: t.receipt, version: question.version, card: first };
    expect((await sub("task_card_edit", edit)).result?.isError).toBe(true);
    expect((await moni("task_card_edit", { ...edit, card: { ...first, behavior: "allow" } })).result?.isError).toBe(true);
    expect((await moni("task_card_edit", { ...edit, card: { choices: ["a", "a"] } })).result?.isError).toBe(true);
    const found = JSON.parse(text(await call(mainToken, "moni_find", { query: "整理提问卡片补充选项" })));
    expect(found.matches.map((tool: {name: string}) => tool.name)).toContain("task_card_edit");
    const cards = [first, { ...first, context: "只影响本周的数据。" }];
    const racing = await Promise.all(cards.map(card => moni("task_card_edit", { ...edit, card })));
    expect(racing.filter(r => !r.result?.isError)).toHaveLength(1);
    const card = cards[racing.findIndex(r => !r.result?.isError)]!;
    expect(await q("SELECT action FROM audit_log WHERE action='task.question.edited' AND object_id=$1", [t.id])).toHaveLength(1);
    expect(await get()).toEqual({ ...before, action: { ...original, card } });
    const next = (await progress()).question;
    expect(next.version).not.toEqual(question.version);
    expect(next.card).toEqual(card);
    const context = "只改本周，不改其他表。";
    const patch = { task: t.receipt, version: next.version, card: { context } };
    expect((await moni("task_card_edit", patch)).result?.isError).toBeFalsy();
    expect((await get()).action.card).toEqual({ ...card, context });
    const currentVersion = (await progress()).question.version;
    expect(await q("SELECT state FROM monitor_confirmations WHERE task_id=$1", [t.id])).toEqual([{state:"PENDING"}]);
    const submit = (behavior: string) => api("POST", `/tasks/${t.id}/confirmations/${before.id}`,
      behavior === "answer" ? { behavior, message: card.choices[1] } : { behavior });
    expect((await submit("allow")).statusCode).toBeGreaterThanOrEqual(400);
    expect((await submit("answer")).statusCode).toBe(200);
    expect((await submit("answer")).statusCode).toBeGreaterThanOrEqual(400);
    expect((await moni("task_card_edit", { ...edit, version: currentVersion })).result?.isError).toBe(true);
    const [row] = await q<{decision: { review: { detail: string } }}>("SELECT decision FROM monitor_confirmations WHERE id=$1", [before.id]);
    expect(row?.decision).toMatchObject({ behavior: "answer", message: "按日期", review: { headline: card.title } });
    expect(row?.decision.review.detail).toContain(original.title);
    expect(await q("SELECT revision FROM monitor_tasks WHERE id=$1", [t.id])).toEqual([{revision:2}]);
  });

  it("does not edit expired questions or native confirmation requests", async () => {
    const { planAsk } = await import("../managed-bots/runner.ts");
    const { openAsk } = await import("../ledger/ask.ts");
    const { t } = await subTask([]);
    const key = { taskId: t.id, revision: 1, attempt: 1 };
    const pending = planAsk(key, "哪一天？");
    await database.transaction(user, async tx => {
      await tx.query("UPDATE monitor_tasks SET status='NEEDS_CONFIRM',native_run=$1::jsonb WHERE id=$2",
        [JSON.stringify({ pending }), t.id]);
      await openAsk(tx, key, pending);
    });
    const task = t.receipt;
    const progress = async () => JSON.parse(text(await call(mainToken, "task_progress", { task })));
    const { question } = await progress();
    await q("UPDATE monitor_confirmations SET created_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' WHERE task_id=$1", [t.id]);
    const edit = { task, version: question.version, card: { choices: ["周一", "周二"] } };
    expect((await moni("task_card_edit", edit)).result?.isError).toBe(true);
    expect((await q("SELECT native_run->'pending' AS pending FROM monitor_tasks WHERE id=$1", [t.id]))[0]).toEqual({ pending });
    const permission = {kind:"permission", id:pending.id, tool:"data_query", input:"{}", canAllow:true, turnId:pending.turnId};
    await q("UPDATE monitor_tasks SET native_run=$1::jsonb WHERE id=$2", [JSON.stringify({ pending: permission }), t.id]);
    await q("UPDATE monitor_confirmations SET expires_at=now()+interval '1 hour' WHERE task_id=$1", [t.id]);
    expect(await progress()).not.toHaveProperty("question");
    expect((await moni("task_card_edit", {...edit, card:{title:"不能重写权限"}})).result?.isError).toBe(true);
    expect(await q("SELECT 1 FROM audit_log WHERE action='task.question.edited' AND object_id=$1", [t.id])).toHaveLength(0);
  });

  it("stops ungrantable data reads before a user prompt, and only blocks retries on the same reported attempt", async () => {
    const { nativeRefusal } = await import("../tool-prefs.ts");
    const { verifiedBlocker } = await import("../ledger/report.ts");
    const { t } = await subTask(["data_query"]);
    const denied = (attempt: number) => database.transaction(user, tx => verifiedBlocker(tx, {taskId:t.id,revision:1,attempt}));
    expect(await database.transaction(user, tx => nativeRefusal(tx, {tool:"data_query",input:'{"source":"github"}'}, t))).toContain("没有查数据的授权");
    expect(await denied(1)).toBeUndefined();
    await q(`INSERT INTO monitor_task_reports (organization_id,project_id,user_id,task_id,task_revision,attempt,status,source)
      VALUES ($1,$2,$3,$4,1,1,'blocked','block'),($1,$2,$3,$4,1,2,'blocked','block')`, [ORG,PROJECT,USER,t.id]);
    expect(await denied(1)).toBe("query");
    expect(await denied(2)).toBeUndefined();
    // Exercise the worker too. Even with no script or verifier on disk, the task
    // must end with the confirmed permission issue and no new rework job.
    const { enqueueManaged, processManagedJob } = await import("../managed-bots/runner.ts");
    const { claimJobs } = await import("../store/repositories.ts");
    const worker = {...user,userId:"system:monitor-worker"};
    await database.transaction(user,async tx=>{
      const row=await tx.query<{holder_seq:string}>("UPDATE monitor_tasks SET status='CHECKING' WHERE id=$1 RETURNING holder_seq",[t.id]);
      await enqueueManaged(tx,"task.check",{taskId:t.id,revision:1,attempt:1,holderSeq:Number(row.rows[0]!.holder_seq)});
    });
    const jobs=await database.transaction(worker,tx=>claimJobs(tx,{workerId:"denied",limit:20,leaseMs:60000,kinds:["task.check"]}));
    await processManagedJob({database,origin,root:"/nonexistent",learning:true,ledger:true},worker,jobs.find(j=>j.aggregate_id===t.id)!);
    const { observations } = await import("../flywheel/mechanism-review.ts");
    expect((await database.transaction(user, observations)).filter(row => row.task === t.id))
      .toEqual([expect.objectContaining({ items: ["query"], attempt: 1, retried: false, passed: false })]);
    expect(await q("SELECT 1 FROM monitor_lesson_hits WHERE task_id=$1",[t.id])).toEqual([]);
    expect(await q("SELECT status,summary FROM monitor_tasks WHERE id=$1",[t.id]))
      .toEqual([{status:"FAILED",summary:expect.stringContaining("只读权限")}]);
    expect(await q("SELECT id FROM jobs WHERE aggregate_id=$1 AND kind='task.improve'",[t.id])).toEqual([]);
  });

  it("reuses a scoped approval only on matching, verified, read-only engine calls", async () => {
    const { authorizedTaskRead } = await import("./gateway.ts");
    const { revokeGrant, listGrants } = await import("../authorization.ts");
    const { t, up, key, sub } = await subTask(["data_query"]);
    const binding = { origin, botId: up, server: "moni000000f1", taskId: t.id, revision: 1, attempt: 1 };
    const read = (tool: string, args: object, override = {}) => database.transaction(user, tx =>
      authorizedTaskRead(tx, { ...binding, ...override }, { id:randomUUID(), canAllow:true, tool, input: JSON.stringify({ task_key:key,...args }) }));
    const source = "release-events";
    expect(await read("data_query", {source})).toBe(false);
    const issue = async (sources = [source], expiresHours = 1) => JSON.parse(text(await moni("grant_issue",
      {task:t.receipt, kind:"action", scope:{action:"query", sources}, expiresHours})));
    const result = await issue([source, "builds"]);
    expect((await issue(["builds", source], 2)).confirmation).toBe(result.confirmation);
    expect((await issue([source], 4)).confirmation).toBe(result.confirmation);
    expect(await read("data_query", {source})).toBe(false);
    await api("POST", `/tasks/${t.id}/confirmations/${result.confirmation}`, { behavior:"allow" });
    const original = await issue([source, "builds"]);
    expect(original.alreadyAuthorized).toBe(true);
    expect(await issue([source], 10)).toMatchObject({grant:original.grant, expiresAt:original.expiresAt});
    expect(await q("SELECT state FROM monitor_confirmations WHERE task_id=$1", [t.id])).toEqual([{state:"CONSUMED"}]);
    const other = await issue(["other"]);
    expect(other.confirmation).toBeTruthy();
    await api("POST", `/tasks/${t.id}/confirmations/${other.confirmation}`, {behavior:"deny"});
    expect(await issue(["other"], 2)).toMatchObject({refused:true});
    expect(await read("data_query", {source,limit:2})).toBe(true);
    expect(await read("remote/data_query", {source,limit:4})).toBe(true);
    expect(await read("data_query", {source:"other"})).toBe(false);
    expect(await read("data_query", {source,limit:9999})).toBe(false);
    expect(await read("data_query", {source,task_key:"bogus"})).toBe(false);
    expect(await read("data_query", {source}, {attempt:2})).toBe(false);
    expect(await read("data_query", {source}, {taskId:randomUUID()})).toBe(false);
    expect(await read("data_query", {source}, {server:"other"})).toBe(false);
    expect(await read("asset_search", {})).toBe(false);
    expect(await read("sandbox_exec", {})).toBe(false);
    const [grant] = await database.transaction(user, async tx => (await listGrants(tx, t.id)).items);
    const audits = await q("SELECT details FROM audit_log WHERE action='task.permission.auto' AND object_id=$1", [t.id]);
    expect(audits).toHaveLength(2);
    expect(JSON.stringify(audits)).not.toContain(key);
    await q("UPDATE monitor_grants SET created_at=now()-interval '2 hours',expires_at=now()-interval '1 second' WHERE id=$1", [grant!.id]);
    expect(await read("data_query", {source})).toBe(false);
    await q("UPDATE monitor_grants SET expires_at=$2 WHERE id=$1", [grant!.id, grant!.expiresAt]);
    await database.transaction(user, tx => revokeGrant(tx, grant!.id));
    expect(await read("data_query", {source})).toBe(false);
    expect(await issue([source])).toMatchObject({refused:true});
    expect(text(await sub("data_query", {source}))).toContain("没有查数据的授权");
  });

  it("reuses a covered subdirectory read but asks before widening it to write", async () => {
    const t = await accept("只读目录");
    const grant = async (path: string, access = "read") => JSON.parse(text(await moni("grant_issue",
      {task:t.receipt,kind:"path",scope:{path,access}})));
    const first = await grant("/tmp/demo-shared");
    await api("POST", `/tasks/${t.id}/confirmations/${first.confirmation}`, { behavior:"allow" });
    const child = "/tmp/demo-shared/daily";
    expect((await grant(child)).alreadyAuthorized).toBe(true);
    expect((await grant(child, "write")).confirmation).toBeTruthy();
    expect((await grant("/tmp/demo-shared-2")).confirmation).toBeTruthy();
  });

  it("honors a refused call even with a broader active grant and a fresh request id", async () => {
    const { nativeRefusal } = await import("../tool-prefs.ts");
    const { cardContentDigest, requestConfirmation, answerConfirmation } = await import("../authorization.ts");
    const { t, key } = await subTask(["data_query"]);
    const card = (source: string) => ({ tool:"data_query", input:JSON.stringify({task_key:key, source}) });
    const check = (source: string) => database.transaction(user, tx => nativeRefusal(tx, card(source), t));
    const grant = JSON.parse(text(await moni("grant_issue", {task:t.receipt,kind:"action",scope:{action:"query"}})));
    await api("POST", `/tasks/${t.id}/confirmations/${grant.confirmation}`, {behavior:"allow"});
    expect(await check("events")).toBeUndefined();
    await database.transaction(user, async tx => {
      const id = await requestConfirmation(tx, {taskId:t.id, revision:1, action:"tool.permission", actionDigest:randomUUID(),
        targetDigest:randomUUID(), ttlMs:60_000, contentDigest:cardContentDigest(card("events"))});
      await answerConfirmation(tx, id, false);
    });
    expect(await check("events")).toContain("已被你拒绝");
    expect(await check("builds")).toBeUndefined();
  });

  it("does not convert a branch grant into a whole-source read", async () => {
    const { t, sub } = await subTask(["data_query"]);
    const grant = JSON.parse(text(await moni("grant_issue", { task: t.receipt, kind: "action",
      scope: { action: "query", branch:"release", sources:["events"] } })));
    await api("POST", `/tasks/${t.id}/confirmations/${grant.confirmation}`, {behavior:"allow"});
    expect(text(await sub("data_query", {source:"events"}))).toContain("没有查数据的授权");
  });

  it("P2-8: a query grant that names its sources covers only those", async () => {
    const { t, sub } = await subTask(["data_query"]);
    const grant = JSON.parse(text(await moni("grant_issue", { task: t.receipt, kind: "action", scope: { action: "query", sources: ["release-events"] }, expiresHours: 1 })));
    expect(grant.target).toContain("只限数据源 release-events");
    await api("POST", `/tasks/${t.id}/confirmations/${grant.confirmation}`, { behavior: "allow" });
    const preflight = (source:string) => database.transaction(user, async tx =>
      (await import("../tool-prefs.ts")).nativeRefusal(tx, { tool:"data_query", input:JSON.stringify({source}) }, t));
    expect(await preflight("release-events")).toBeUndefined();
    expect(await preflight("other")).toContain("只授权查这些数据源");
    expect(text(await sub("data_query", {}))).toContain("只授权查这些数据源");
    expect(text(await sub("data_query", { source: "other" }))).toContain("只授权查这些数据源");
    expect(JSON.parse(text(await sub("data_query", { source: "release-events" })))).toHaveProperty("rowCount");
  });

  it("P2-12 / P2-17 / P2-14: bot_disable counts paused tasks; widening a sub-Bot's tools needs the owner's card; an unused sub-Bot is archived", async () => {
    const { bot, t } = await subTask(["data_query"]);
    await q("UPDATE monitor_tasks SET status='PAUSED' WHERE id=$1", [t.id]);
    expect(text(await moni("bot_disable", { bot, reason: "不用了" }))).toContain(t.receipt);
    const widen = await moni("bot_configure", { bot, moniTools: ["data_query", "test_run"], reason: "要自检" });
    expect(text(widen)).toContain("确认卡");
    const [c] = await q<{ approval_task_id: string }>("SELECT approval_task_id FROM monitor_tool_calls WHERE tool='bot_configure' AND outcome='NEEDS_APPROVAL'");
    const view = await task(c!.approval_task_id);
    expect(view.confirmation?.explain?.what).toContain("test_run");
    await q("UPDATE monitor_tool_calls SET outcome='DENIED' WHERE outcome='NEEDS_APPROVAL'");
    // Retest A P1-18: a new sub-Bot that asks for pr_create / sandbox_exec / api_call needs the same card.
    const created = await moni("bot_create", { spec: { name: "提交助手", duty: "提交改动", moniTools: ["test_run", "pr_create", "sandbox_exec"] } });
    expect(text(created)).toContain("确认卡");
    const [cc] = await q<{ approval_task_id: string }>("SELECT approval_task_id FROM monitor_tool_calls WHERE tool='bot_create' AND outcome='NEEDS_APPROVAL'");
    expect((await task(cc!.approval_task_id)).confirmation?.explain?.what).toMatch(/提交助手.*pr_create、sandbox_exec/);
    await q("UPDATE monitor_tool_calls SET outcome='DENIED' WHERE outcome='NEEDS_APPROVAL'");
    // 31 days unused, nothing unfinished: archived (never deleted), and asset_search no longer returns it.
    await q("UPDATE monitor_tasks SET status='DONE' WHERE id=$1", [t.id]);
    await q("UPDATE monitor_managed_bots SET last_used_at=now()-interval '31 days' WHERE id=$1", [bot]);
    expect((await toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: USER }, { learning: true })).archived).toBeGreaterThanOrEqual(1);
    expect((await q<{ state: string }>("SELECT state FROM monitor_asset_states WHERE asset_type='bot' AND asset_id=$1", [bot]))[0]!.state).toBe("archived");
  });

  it("P2-10: the result reminder of a revision that was sent back says so", async () => {
    const t = await accept("结果卡版本");
    await q(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
      VALUES ($1,$2,$3,$4,'RESULT',$5,$6,1,'结果卡版本 · 已完成','')`, [randomUUID(), ORG, PROJECT, USER, "task:" + t.id + ":r1:DONE", t.id]);
    await q("UPDATE monitor_tasks SET revision=2 WHERE id=$1", [t.id]);
    await q(`INSERT INTO monitor_task_revisions (organization_id,project_id,user_id,task_id,revision,spec,request_id) VALUES ($1,$2,$3,$4,2,'改',$5)`,
      [ORG, PROJECT, USER, t.id, "r2-" + t.id]);
    const item = (await api("GET", "/reminders")).json<{ items: { title: string; task: { id: string } | null }[] }>().items.find(r => r.task?.id === t.id)!;
    expect(item.title).toContain("这是第 1 版的结果，之后改过，现在是第 2 版");
  });

  it("a standalone approval without verified delivery or a task scope cannot authorize a future read or write", async () => {
    const { authorizeCard, cardContentDigest, requestConfirmation, answerConfirmation } = await import("../authorization.ts");
    const t = await accept("同一条只读命令");
    const card = { kind: "permission" as const, id: "c1", turnId: "u", tool: "Read File", input: JSON.stringify({ path: "/etc/hosts" }), canAllow: true };
    const write = { ...card, id: "c2", tool: "Write File", input: JSON.stringify({ path: "/etc/hosts", content: "x" }) };
    const decide = (c: typeof card) => database.transaction(user, tx => authorizeCard(tx, "/tmp/toolfix-root", { taskId: t.id, revision: 1 }, c));
    expect((await decide(card)).decision).toBe("ask");
    await database.transaction(user, async tx => {
      for (const c of [card, write]) {
        const id = await requestConfirmation(tx, { taskId: t.id, revision: 1, action: "tool.permission", actionDigest: c.id, targetDigest: "d-" + c.id,
          ttlMs: 60_000, contentDigest: cardContentDigest(c) });
        await answerConfirmation(tx, id, true);
      }
    });
    expect((await decide({ ...card, id: "c3" })).decision).toBe("ask");
    expect((await decide({ ...write, id: "c4" })).decision).toBe("ask");
  });

  // ----- the design's remaining boundaries (feat/tool-boundaries) -----

  it("6.1: a temporary sub-Bot ends at its ttl: its tasks are cancelled, its keys and grants revoked, the owner told", async () => {
    const { bot, t, sub } = await subTask(["data_query"]);
    const grant = JSON.parse(text(await moni("grant_issue", { task: t.receipt, kind: "action", scope: { action: "query" }, expiresHours: 1 })));
    await api("POST", `/tasks/${t.id}/confirmations/${grant.confirmation}`, { behavior: "allow" });
    expect((await sub("task_progress")).result!.isError).toBeUndefined();
    await q("UPDATE monitor_managed_bots SET expires_at=now()-interval '1 second' WHERE id=$1", [bot]);
    // Real base: a sweep already queued 10 minutes out left the upstream Bot alive that long; expiry brings it forward.
    const { armSweep } = await import("../managed-bots/runner.ts");
    await database.transaction(user, tx => armSweep(tx, 600_000));
    await q("UPDATE jobs SET status='QUEUED',available_at=now()+interval '10 minutes' WHERE kind='managed.sweep' AND dedupe_key=$1", ["managed.sweep:" + USER]);
    expect((await toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: USER }, { learning: true })).expired).toBe(1);
    expect((await q<{ due: boolean }>("SELECT available_at<=now() AS due FROM jobs WHERE kind='managed.sweep' AND dedupe_key=$1", ["managed.sweep:" + USER]))[0]!.due).toBe(true);
    expect((await q<{ status: string }>("SELECT status FROM monitor_managed_bots WHERE id=$1", [bot]))[0]!.status).toBe("RECLAIMED");
    expect(["CANCELLED", "PAUSING"]).toContain((await task(t.id)).status);
    expect((await api("GET", "/grants?taskId=" + t.id)).json<{ items: { state: string }[] }>().items.every(g => g.state !== "active")).toBe(true);
    expect((await sub("task_progress")).result!.isError).toBe(true);
    expect((await q<{ title: string }>("SELECT title FROM monitor_reminders WHERE dedupe_key=$1", ["bot-expired:" + bot]))[0]!.title).toContain("到期，已停用");
    // The spec field is checked: 1–720 hours.
    const { validateSpec } = await import("../managed-bots/spec.ts");
    const base = { name: "临时", duty: "一次", instructions: "做", capabilities: ["tmp-x"], model: { instanceId: "i", model: "m" }, tools: { allow: [] },
      folder: "/tmp", trial: { prompt: "在 {workspace} 写 a.txt，内容 hi", checks: [{ kind: "file_contains", path: "a.txt", text: "hi" }] } };
    const ctx = { scope: { tools: ["native:*"], folders: ["/tmp"] }, models: [{ instanceId: "i", model: "m" }] } as never;
    expect(validateSpec({ ...base, temporary: { ttlHours: 3 } }, ctx)).toMatchObject({ spec: { temporary: { ttlHours: 3 } } });
    expect(validateSpec({ ...base, temporary: { ttlHours: 0 } }, ctx)).toHaveProperty("problems");
  });

  it.each(["target", "token"])("binds the complete %s and blocks unauthorized changes before executing", async change => {
    const rule = await approvedRule("变更后重新核对" + change);
    const reason = "本次调整范围".repeat(38);
    const result = await moni("rule_manage", { action: "activate", rule, version: 1, reason });
    expect(text(result)).toContain("确认卡");
    const [c] = await q<{ id:string; approval_task_id:string; confirmation_id:string; token_id:string }>(
      `SELECT id,approval_task_id,confirmation_id,token_id FROM monitor_tool_calls
       WHERE tool='rule_manage' AND outcome='NEEDS_APPROVAL' AND args->>'rule'=$1`,[rule]);
    if (change === "target") {
      // The immutable ledger rejects an attempt to change even the part beyond the preview.
      await expect(q("UPDATE monitor_tool_calls SET args=jsonb_set(args,'{version}','2') WHERE id=$1", [c!.id])).rejects.toThrow(/only an open call/);
      const [bound] = await q<{ target:string }>("SELECT request->>'target' AS target FROM monitor_confirmations WHERE id=$1",[c!.confirmation_id]);
      expect(bound!.target).toMatch(/ #[0-9a-f]{64}$/);
      expect((await api("POST", `/tasks/${c!.approval_task_id}/confirmations/${c!.confirmation_id}`, { behavior:"deny" })).statusCode).toBe(200);
      return;
    }
    await q("UPDATE monitor_tool_tokens SET revoked_at=now(),revoke_reason='owner' WHERE id=$1", [c!.token_id]);
    try {
      const r = await api("POST", `/tasks/${c!.approval_task_id}/confirmations/${c!.confirmation_id}`, { behavior:"allow" });
      expect(r.statusCode).toBe(200);
      expect((await q("SELECT outcome,error_code FROM monitor_tool_calls WHERE id=$1",[c!.id]))[0])
        .toEqual({outcome:"DENIED",error_code:"APPROVAL_CHANGED"});
      expect(await task(c!.approval_task_id)).toMatchObject({status:"FAILED",summary:expect.stringContaining("没有执行")});
    } finally {
      if (change === "token") await q("UPDATE monitor_tool_tokens SET revoked_at=NULL,revoke_reason=NULL WHERE id=$1", [c!.token_id]);
    }
  });

  it("retest A P1-19: a card the owner approved whose call never ran is closed by the sweep and frees its place", async () => {
    await q("UPDATE monitor_tool_calls SET outcome='DENIED' WHERE outcome='NEEDS_APPROVAL'");
    const rule = await approvedRule("中断的确认");
    expect(text(await moni("rule_manage", { action: "activate", rule, version: 1, reason: "测试中断" }))).toContain("确认卡");
    const [c] = await q<{ id: string; approval_task_id: string; confirmation_id: string }>(`SELECT id,approval_task_id,confirmation_id FROM monitor_tool_calls
      WHERE outcome='NEEDS_APPROVAL' ORDER BY at DESC LIMIT 1`);
    // Approved (first transaction), then the process stopped before the call was settled.
    await q("UPDATE monitor_confirmations SET state='APPROVED',decided_at=now()-interval '3 minutes' WHERE id=$1", [c!.confirmation_id]);
    await toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: USER }, { learning: true });
    expect((await q<{ outcome: string; error_code: string }>("SELECT outcome,error_code FROM monitor_tool_calls WHERE id=$1", [c!.id]))[0])
      .toEqual({ outcome: "DENIED", error_code: "APPROVAL_INTERRUPTED" });
    expect((await task(c!.approval_task_id))).toMatchObject({ status: "FAILED", summary: expect.stringContaining("没有执行") });
    expect((await q("SELECT 1 FROM monitor_reminders WHERE dedupe_key=$1", ["approval-interrupted:" + c!.id])).length).toBe(1);
  });

  it("retest A P1-20: an attempt past the key's 48 hours gets its key renewed when it is handed out again", async () => {
    const { up, t, sub } = await subTask(["data_query"]);
    await q("UPDATE monitor_tool_tokens SET expires_at=now()-interval '1 minute' WHERE task_id=$1 AND kind='task'", [t.id]);
    expect(text(await sub("task_progress"))).toMatch(/过期|expired/i);
    await database.transaction(user, tx => issueTaskKey(tx, env.secret, { origin, botId: up, server: "moni000000f1", taskId: t.id, revision: 1, attempt: 1 }));
    expect((await sub("task_progress")).result!.isError).toBeUndefined();
  });

  it("7.6 / 6.11: a rule is replayed on its source's recent data before register and update; too many alerts is refused", async () => {
    const source = randomUUID();
    for (let i = 0; i < 20; i++) await q(`INSERT INTO source_events (id,organization_id,project_id,source_id,source_event_id,event_key,payload)
      VALUES ($1,$2,$3,$4,$5,'k',$6::jsonb)`, [randomUUID(), ORG, PROJECT, source, "e" + i, JSON.stringify({ defects: i })]);
    const def = (value: number) => ({ capabilityId: source, objectType: "release", checks: [{ id: "c", field: "defects", operator: "greater_than", value, outcome: "RISK" }],
      defaultOutcome: "PASS" });
    const dense = await moni("rule_register", { name: "太密的规则", definition: def(1) });
    expect(dense.result!.isError).toBe(true);
    expect(text(dense)).toContain("告警太密");
    expect((await q<{ error_code: string }>("SELECT error_code FROM monitor_tool_calls WHERE tool='rule_register' ORDER BY at DESC LIMIT 1"))[0]!.error_code).toBe("TOO_DENSE");
    const ok = JSON.parse(text(await moni("rule_register", { name: "收紧的规则", definition: def(17) })));
    expect(ok.replay).toContain("会告警 2 次");
    // Retest P2-N12: update refusal says it did not save a new version (not "没有登记").
    const denseUpdate = text(await moni("rule_manage", { action: "update", rule: ok.rule.id, definition: def(0) }));
    expect(denseUpdate).toContain("告警太密");
    expect(denseUpdate).toContain("没有存成新版本");
    const v2 = JSON.parse(text(await moni("rule_manage", { action: "update", rule: ok.rule.id, definition: def(18) })));
    expect(v2.version).toBe(2);
    expect(v2.rule.versions.some((s: string) => s.startsWith("v2"))).toBe(true);
    expect(v2.replay).toContain("会告警 1 次");
  });

  it("P2-V1: a checks[] definition with an unsupported operator is refused at register and version create", async () => {
    const bad = { checks: [{ id: "c", field: "riskScore", operator: "gte", value: 90, outcome: "RISK" }], defaultOutcome: "PASS" };
    const create = await api("POST", "/rules", { requestId: randomUUID(), name: "错运算符", definition: bad });
    expect(create.statusCode).toBe(422);
    expect(create.json<{ error: { code: string } }>().error.code).toBe("RULE_DEFINITION_INVALID");
    // The tool path (rule_register) surfaces the same rejection.
    expect((await moni("rule_register", { name: "错运算符2", definition: bad })).result!.isError).toBe(true);
    // A valid checks[] definition still registers; a non-checks placeholder is left alone.
    const good = await api("POST", "/rules", { requestId: randomUUID(), name: "对运算符",
      definition: { checks: [{ id: "c", field: "riskScore", operator: "greater_or_equal", value: 90, outcome: "RISK" }], defaultOutcome: "PASS" } });
    expect(good.statusCode).toBe(201);
    const id = good.json<{ id: string }>().id;
    const badVersion = await api("POST", `/rules/${id}/versions`, { requestId: randomUUID(), name: "对运算符", expectedVersion: 1, definition: bad });
    expect(badVersion.statusCode).toBe(422);
  });

  it("10.4: rules and collectors age by last use: 14 days stale and told, 30 days archived and told, used again comes back", async () => {
    const id = await approvedRule("很久没用的规则");
    // Retest P2-N5: only an ACTIVE (in-service) config ages; a draft awaiting review never does.
    await q("UPDATE rules SET status='ACTIVE',last_used_at=now()-interval '15 days' WHERE id=$1", [id]);
    const sweep = () => toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: USER }, { learning: true });
    await sweep();
    const state = async () => (await q<{ state: string }>("SELECT state FROM monitor_asset_states WHERE asset_type='rule' AND asset_id=$1", [id]))[0]?.state;
    expect(await state()).toBe("stale");
    await q("UPDATE rules SET last_used_at=now()-interval '31 days' WHERE id=$1", [id]);
    await sweep();
    expect(await state()).toBe("archived");
    // Each project member is told once (the fixture project has many members; this is the owner's own list).
    expect((await q<{ title: string }>(`SELECT title FROM monitor_reminders WHERE dedupe_key LIKE $1 AND user_id=$2 ORDER BY created_at`,
      [`asset-%:rule:${id}:%`, USER])).map(r => r.title))
      .toEqual([expect.stringContaining("可能过期"), expect.stringContaining("已自动归档")]);
    expect((await q<{ status: string }>("SELECT status FROM rules WHERE id=$1", [id]))[0]!.status).not.toBe("ARCHIVED");
    await q("UPDATE rules SET last_used_at=now() WHERE id=$1", [id]);
    await sweep();
    expect(await state()).toBe("active");
    // Retest P2-N5: a draft that is 31 days old is never aged (its last_used_at only marks creation).
    const draft = await approvedRule("从没启用的草稿规则");
    await q("UPDATE rules SET last_used_at=now()-interval '31 days' WHERE id=$1", [draft]);
    await sweep();
    expect((await q<{ state: string }>("SELECT state FROM monitor_asset_states WHERE asset_type='rule' AND asset_id=$1", [draft]))[0]?.state).toBeUndefined();
  });

  it("4.5 / 9.3: a sub-Bot call is metered on the executor's usage and refused before it would pass the task's token budget", async () => {
    const { t, sub } = await subTask(["data_query"]);
    await q("UPDATE monitor_tasks SET thread_id='thread-meter' WHERE id=$1", [t.id]);
    let used = 1000;
    const real = env.usage;
    env.usage = async () => ({ input: used, output: 0 });
    try {
      expect((await sub("task_progress")).result!.isError).toBeUndefined();
      expect((await q<{ thread_tokens: number; token_budget: number }>(`SELECT thread_tokens,token_budget FROM monitor_tool_calls WHERE task_id=$1
        ORDER BY at DESC LIMIT 1`, [t.id]))[0]).toEqual({ thread_tokens: 1000, token_budget: 200_000 });
      used = 199_500;
      // A non-introspection tool (data_query) is refused over budget.
      const refused = await sub("data_query", { source: "any-source", limit: 1 });
      expect(text(refused)).toContain("预算 200000");
      expect((await q<{ error_code: string }>("SELECT error_code FROM monitor_tool_calls WHERE task_id=$1 AND tool='data_query' ORDER BY at DESC LIMIT 1", [t.id]))[0]!.error_code)
        .toBe("TOKEN_BUDGET_EXCEEDED");
      const { verifiedBlocker } = await import("../ledger/report.ts");
      const blocker = () => database.transaction(user, tx => verifiedBlocker(tx,{taskId:t.id,revision:1,attempt:1}));
      expect(await blocker()).toBeUndefined();
      await q(`INSERT INTO monitor_task_reports (organization_id,project_id,user_id,task_id,task_revision,attempt,status,source)
        VALUES ($1,$2,$3,$4,1,1,'blocked','block')`, [ORG,PROJECT,USER,t.id]);
      expect(await blocker()).toBe("budget");
      // P2-V4: task_progress and ledger_query are never blocked by the budget, so the sub-Bot can still read its
      // usage and report where it got to.
      expect((await sub("task_progress")).result!.isError).toBeUndefined();
      expect(JSON.parse(text(await moni("ledger_query", { task: t.receipt }))).tokens).toEqual({ used: 199_500, budget: 200_000, left: 500, estimated: false });
    } finally { if (real) env.usage = real; else delete env.usage; }
  });

  it("P1-V3 / N7: repeated calls in a turn (and kiro, whose usage is 0) accumulate an estimate so the budget still fires", async () => {
    const { t, sub, bot } = await subTask(["data_query"]);
    await q("UPDATE monitor_tasks SET thread_id='thread-v3' WHERE id=$1", [t.id]);
    await q(`UPDATE monitor_managed_bot_versions SET spec=jsonb_set(spec,'{limits}','{"maxTokensPerTask":6000}'::jsonb) WHERE managed_bot_id=$1`, [bot]);
    const real = env.usage;
    env.usage = async () => ({ input: 0, output: 0 }); // kiro: the executor never reports real usage
    try {
      // CALL_TOKEN_ESTIMATE=2048. Each call that ran this attempt adds to the estimate; task_progress is exempt from
      // the budget but still counts, so after 3 of them a data_query's estimate (3*2048=6144) passes the 6000 budget.
      for (let i = 0; i < 3; i++) expect((await sub("task_progress")).result!.isError).toBeUndefined();
      const refused = await sub("data_query", { source: "s", limit: 1 });
      expect(refused.result!.isError).toBe(true);
      expect(text(refused)).toContain("预算 6000");
      expect(text(refused)).toContain("约"); // the number is an estimate, marked as such
      expect((await q<{ error_code: string; tokens_estimated: boolean }>(`SELECT error_code,tokens_estimated FROM monitor_tool_calls
        WHERE task_id=$1 AND tool='data_query' ORDER BY at DESC LIMIT 1`, [t.id]))[0]).toMatchObject({ error_code: "TOKEN_BUDGET_EXCEEDED", tokens_estimated: true });
      // ledger_query marks the usage as estimated so the UI can say so.
      expect(JSON.parse(text(await moni("ledger_query", { task: t.receipt }))).tokens.estimated).toBe(true);
      // Retest2 P2-1: the same metered number reaches the task-detail API, so the task page shows usage/budget and 估算.
      const detail = (await api("GET", "/tasks/" + t.id)).json<{ tokens?: { budget: number; estimated: boolean; left: number } }>();
      expect(detail.tokens).toMatchObject({ budget: 6000, estimated: true });
    } finally { if (real) env.usage = real; else delete env.usage; }
  });

  it("③: the gateway sweep marks only STARTED calls older than 15 minutes, leaving another live runner's recent call alone", async () => {
    const mk = async (runner: string, ago: string) => {
      const id = randomUUID();
      await q(`INSERT INTO monitor_tool_calls (id,organization_id,project_id,user_id,token_id,bot_id,role,tool,args,outcome,result_bytes,ms,args_sha256,runner,effect,at)
        VALUES ($1,$2,$3,$4,(SELECT id FROM monitor_tool_tokens WHERE bot_id='main' LIMIT 1),'other','sub','data_query','{}'::jsonb,'STARTED',0,0,'x',$5,'outside',now()-($6)::interval)`,
        [id, ORG, PROJECT, USER, runner, ago]);
      return id;
    };
    const recent = await mk("other-live-runner", "1 minute");
    const old = await mk("other-dead-runner", "20 minutes");
    await call(mainToken, "asset_health", {}); // any gateway call runs the sweep first
    expect((await q<{ outcome: string }>("SELECT outcome FROM monitor_tool_calls WHERE id=$1", [recent]))[0]!.outcome).toBe("STARTED");
    expect((await q<{ outcome: string; error_code: string }>("SELECT outcome,error_code FROM monitor_tool_calls WHERE id=$1", [old]))[0])
      .toMatchObject({ outcome: "UNKNOWN", error_code: "INTERRUPTED" });
  });

  it("P2-V2: a burst of undecidable events on one rule opens one investigation (merged by rule, not one per object)", async () => {
    const { openInvestigation } = await import("../investigations.ts");
    const { enqueueJob } = await import("../store/repositories.ts");
    await q(`INSERT INTO monitor_native_bots (origin,bot_id,profile,organization_id,project_id,user_id)
      VALUES ($1,'mainbot-v2','{}'::jsonb,$2,$3,$4) ON CONFLICT DO NOTHING`, [origin, ORG, PROJECT, USER]);
    const ruleId = randomUUID(), versionId = randomUUID();
    await q("INSERT INTO rules (organization_id,project_id,id,name,created_by) VALUES ($1,$2,$3,'突发规则',$4)", [ORG, PROJECT, ruleId, USER]);
    await q("INSERT INTO rule_versions (organization_id,project_id,rule_id,id,version,definition,created_by) VALUES ($1,$2,$3,$4,1,'{}'::jsonb,$5)", [ORG, PROJECT, ruleId, versionId, USER]);
    const ev = async (objectRef: string) => {
      const seid = randomUUID(), jobId = randomUUID();
      await q(`INSERT INTO source_events (id,organization_id,project_id,source_id,source_event_id,event_key,payload)
        VALUES ($1,$2,$3,$4,$5,$5,'{}'::jsonb)`, [seid, ORG, PROJECT, "src-v2", "k-" + objectRef]);
      await database.transaction(user, tx => enqueueJob(tx, { id: jobId, kind: "source.event.model", aggregateType: "source_event", aggregateId: seid, payload: {}, availableAt: new Date() }));
      return openInvestigation(database, { organizationId: ORG, projectId: PROJECT, userId: USER },
        { origin, job: { id: jobId }, sourceEventId: seid, objectRef, objectType: "order", ruleVersionIds: [versionId], reasons: ["判不了"] });
    };
    const a = await ev("order-1");
    const b = await ev("order-2");
    expect(a).toBeTruthy();
    expect(b).toBe(a); // same investigation, different object
    const row = (await q<{ n: number; task_id: string }>("SELECT array_length(source_event_ids,1) AS n, task_id FROM monitor_event_investigations WHERE id=$1", [a!]))[0]!;
    expect(row.n).toBe(2);
    // One investigation task, not two.
    expect((await q<{ c: number }>("SELECT count(*)::int AS c FROM monitor_event_investigations WHERE rule_id=$1 AND status='OPEN'", [ruleId]))[0]!.c).toBe(1);
  });

  it("7.7: a 守触发 investigation only decides the supplied record, preserving other unknowns and measured rates", async () => {
    const { sweepInvestigations } = await import("../investigations.ts");
    const { enqueueJob } = await import("../store/repositories.ts");
    const ws = await mkdtemp(join(tmpdir(), "investigate-"));
    try {
      const rule = await approvedRule("守触发规则");
      const open = async (status: string, workspace: string | null) => {
        const t = await accept("守触发：研判 " + randomUUID().slice(0, 6));
        await q("UPDATE monitor_tasks SET status=$2,workspace_path=$3 WHERE id=$1", [t.id, status, workspace]);
        const jobs = [randomUUID(), randomUUID()];
        await database.transaction(user, async tx => { for (const id of jobs) await enqueueJob(tx, { id, kind: "source.event.model", aggregateType: "source_event",
          aggregateId: id, payload: {}, availableAt: new Date(Date.now() + 3_600_000) }); });
        const id = randomUUID();
        await q(`INSERT INTO monitor_event_investigations (id,organization_id,project_id,user_id,dedupe_key,rule_id,task_id,source_event_ids,jobs,window_until)
          VALUES ($1,$2,$3,$4,$5,$6,$7,ARRAY[$8::uuid,$9::uuid],$10::jsonb,now()+interval '30 minutes')`,
          [id, ORG, PROJECT, USER, "k" + id, rule, t.id, randomUUID(), randomUUID(), JSON.stringify(jobs.map(j => ({ id: j })))]);
        return { id, jobs };
      };
      await writeFile(join(ws, "verdict.json"), JSON.stringify({ verdict: "FALSE_ALARM", reason: "defects 字段是测试数据", evidence:["当前构建报告"] }));
      const decided = await open("DONE", ws);
      const failed = await open("FAILED", null);
      const before = (await q<{ f: number }>("SELECT false_positives AS f FROM rules WHERE id=$1", [rule]))[0]!.f;
      expect(await database.transaction(user, tx => sweepInvestigations(tx))).toEqual({ decided: 1, fellBack: 1 });
      const jobs = await q<{ id: string; payload: { investigated?: { outcome: string } }; due: boolean }>(
        "SELECT id,payload,available_at<=now() AS due FROM jobs WHERE id=ANY($1::uuid[])", [[...decided.jobs, ...failed.jobs]]);
      for (const j of jobs) {
        expect(j.due, j.id).toBe(true);
        if (j.id===decided.jobs[0]) expect(j.payload.investigated).toMatchObject({ outcome:"PASS" });
        else if (j.id===decided.jobs[1]) expect(j.payload.investigated).toMatchObject({ outcome:"UNKNOWN" });
        else expect(j.payload.investigated).toBeUndefined();
      }
      expect((await q<{ f: number }>("SELECT false_positives AS f FROM rules WHERE id=$1", [rule]))[0]!.f - before).toBe(0);
      expect((await q<{ status: string }>("SELECT status FROM monitor_event_investigations WHERE id=$1", [failed.id]))[0]!.status).toBe("FALLBACK");
      // Retest P2-N6 under the roles plan (D1 不报, D2 ruling): a FALSE_ALARM is recorded, never told: no line, no channel.
      expect(await q("SELECT 1 FROM monitor_reminders WHERE user_id=$1 AND (dedupe_key LIKE 'investigation-false-alarm:%' OR notice_event='TRIAGE_PASS')", [USER])).toEqual([]);
      expect(await q<{ details: { events: number; reason: string } }>(`SELECT details FROM audit_log WHERE action='event.investigation.pass'
        AND details->>'investigation'=$1`, [decided.id])).toEqual([{ details: expect.objectContaining({ events: 1, reason: "defects 字段是测试数据" }) }]);
    } finally { await rm(ws, { recursive: true, force: true }); }
  });
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("audit P1-8: the app's own role is not a superuser and RLS holds for it", () => {
  const schema = "toolfix_role_" + randomUUID().replaceAll("-", "");
  const role = "monitor_app_test_" + randomUUID().slice(0, 8);
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  let app: Pool | undefined;
  afterAll(async () => {
    await app?.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.query(`DROP OWNED BY ${role}`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
    } finally { await admin.end(); }
  });

  it("grantAppRole gives rows (through RLS), never DDL or the migration list; the app connection sees only its member", async () => {
    expect(APP_ROLE).toBe("monitor_app");
    await admin.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    const owner = new Pool({ connectionString: databaseUrl, max: 1, options: "-c search_path=" + schema });
    try {
      await owner.query("CREATE SCHEMA " + schema);
      await applyMigrations(owner);
      await seedLocalFixture(owner);
      expect(await grantAppRole(owner, role)).toBe(true);
      expect(await grantAppRole(owner, "monitor_app_missing_role")).toBe(false);
    } finally { await owner.end(); }
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c role=${role} -c search_path=${schema}`);
    app = new Pool({ connectionString: url.toString(), max: 2 });
    expect(await connectionRole(app)).toEqual({ role, superuser: false, bypassRls: false });
    const db = new MonitorDatabase(app);
    const you = { ...user, userId: "someone-else" };
    await db.transaction(user, tx => tx.query(`INSERT INTO monitor_asset_states (organization_id,project_id,user_id,asset_type,asset_id,state)
      VALUES ($1,$2,$3,'bot','b1','active')`, [ORG, PROJECT, USER]));
    expect((await db.transaction(user, tx => tx.query("SELECT 1 FROM monitor_asset_states"))).rowCount).toBe(1);
    expect((await db.transaction(you, tx => tx.query("SELECT 1 FROM monitor_asset_states"))).rowCount).toBe(0);
    // Without a member set, nothing is visible (no superuser shortcut any more).
    expect((await app.query("SELECT 1 FROM monitor_asset_states")).rowCount).toBe(0);
    await expect(app.query("DROP TABLE monitor_asset_states")).rejects.toThrow();
    await expect(app.query("DELETE FROM schema_migrations")).rejects.toThrow();
    expect((await app.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0].n).toBeGreaterThan(40);
    // Retest P2-②: the audit trail is append-only for the app role (it may INSERT and SELECT, never UPDATE or DELETE).
    await expect(app.query("DELETE FROM audit_log")).rejects.toThrow(/permission denied/i);
    await expect(app.query("UPDATE audit_log SET action='x'")).rejects.toThrow(/permission denied/i);
  }, 60_000);
});
