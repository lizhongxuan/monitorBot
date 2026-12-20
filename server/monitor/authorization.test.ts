import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALWAYS_CONFIRM, canonicalPath, decide, ensureTaskWorkspace, evaluate, normalizeGrantScope, permissionAction, PREVIEW_CUT, optionalTaskRead, taskReadOffer, taskWorkspace,
  type AuthorizationContext, type AuthorizationTask, type LiveGrant,
} from "./authorization.ts";

// Real temporary folders: links, case and Unicode are resolved by the file system, not by string tricks.
describe("PA-02b scope decisions", () => {
  let base = "";
  let root = "";
  let outside = "";
  let home = "";
  const id = randomUUID();
  const task: AuthorizationTask = { id, revision: 1, executor: "bot-a" };
  const ctx = (grants: LiveGrant[] = []): AuthorizationContext => ({ root, grants });
  const grant = (g: Partial<LiveGrant> & Pick<LiveGrant, "kind" | "scope">): LiveGrant =>
    ({ id: randomUUID(), taskId: id, revision: 1, executor: "bot-a", expiresAt: new Date(Date.now() + 60_000), ...g });
  const card = (tool: string, args: object | string) => permissionAction(tool, typeof args === "string" ? args : JSON.stringify(args));

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "pa02-")));
    root = join(base, "ws");
    outside = join(base, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "x");
    home = await ensureTaskWorkspace(root, id);
  });
  afterAll(() => rm(base, { recursive: true, force: true }));

  it("gives each task its own 0700 folder under the root and refuses a linked one", async () => {
    expect(home).toBe(join(root, id));
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    expect(() => taskWorkspace(root, "../etc")).toThrow();
    expect(() => taskWorkspace("relative", id)).toThrow();
    const other = randomUUID();
    await symlink(outside, join(root, other));
    await expect(ensureTaskWorkspace(root, other)).rejects.toThrow("TASK_WORKSPACE_ESCAPES_ROOT");
  });

  it("keeps repeated file reads specific to one task, executor, version and exact arguments", () => {
    const path = join(outside, "secret.txt");
    const read = { kind: "permission" as const, id: "call1", turnId: "u", tool: "Read File", canAllow: true,
      input: JSON.stringify({ path, limit: 10 }) };
    const offer = taskReadOffer(read)!;
    const scope = { action: "inspect" as const, readKey: offer.key, target: path };
    const saved = grant({ kind: "action", scope });
    const again = card(read.tool, { limit: 10, path });
    expect(evaluate(again, task, ctx([saved]))).toMatchObject({ decision: "auto", grantIds: [saved.id] });
    for (const patch of [{ revision: 2 }, { executor: "other" }, { taskId: randomUUID() }, { expiresAt: new Date(0) }])
      expect(decide(again, task, ctx([{ ...saved, ...patch }]))).toBe("ask");
    for (const changed of [card(read.tool, { path, limit: 11 }), card(read.tool, { path: path + ".bak", limit: 10 }),
      card("fs_write", { path }), card("shell", { command: "cat " + path }), { kind: "inspect" }])
      expect(decide(changed, task, ctx([saved]))).toBe("ask");
    expect(() => normalizeGrantScope("action", scope)).toThrow(); // never supplied by a planner
    for (const patch of [{ canAllow: false }, { singleUse: true as const }, { tool: "Write File" }, { tool: "remote/read" },
      { tool: "unverified" }, { input: read.input + PREVIEW_CUT }])
      expect(taskReadOffer({ ...read, ...patch })).toBeUndefined();
    const shell = (command: string) => ({ ...read, tool: "shell", input: JSON.stringify({ cwd: home, command }) });
    expect(taskReadOffer(shell("cat " + path))).toBeDefined();
    const wrapped = shell("sandbox-exec -f /tmp/unknown.sb cat " + path);
    expect(optionalTaskRead(wrapped)).toBe(true);
    expect(taskReadOffer(wrapped)).toBeUndefined();
    expect(optionalTaskRead({...read, tool:"remote/data_query"})).toBe(true);
    for (const denied of [{...read, singleUse:true as const}, {...read,tool:"remote/test_run"},
      {...read,tool:"unknown"}, {...read,canAllow:false}, shell("git merge branch"), shell("npm publish"),
      shell("sandbox-exec -f /tmp/unknown.sb node test.js")]) expect(optionalTaskRead(denied)).toBe(false);
    for (const command of ["git merge branch", "npm publish", "node test.js", "cat x > y", "ls && rm x",
      "sandbox-exec -f /tmp/unknown.sb ls"]) expect(taskReadOffer(shell(command))).toBeUndefined();
  });

  it("answers reads and writes inside the fixed folder and nothing outside it", async () => {
    expect(decide(card("fs_write", { path: join(home, "a.txt"), content: "/etc/passwd ../x" }), task, ctx())).toBe("auto");
    expect(decide(card("read", { file_path: join(home, "new", "deep", "b.txt") }), task, ctx())).toBe("auto");
    expect(decide(card("fs_read", { operations: [{ mode: "Line", path: join(home, "a.txt") }] }), task, ctx())).toBe("auto");
    expect(decide(card("read", join(home, "a.txt")), task, ctx())).toBe("auto");
    expect(decide(card("fs_write", { command: "create", path: join(home, "k.txt"), file_text: "x" }), task, ctx())).toBe("auto");
    expect(decide(card("Edit", { file_path: join(home, "a.txt"), old_string: "a", new_string: "b", replace_all: true }), task, ctx())).toBe("auto");
    expect(decide(card("fs_write", { command: "rm -rf /", path: join(home, "k.txt") }), task, ctx())).toBe("ask");
    for (const path of [
      join(outside, "secret.txt"),                 // plain outside
      join(home, "..", "..", "outside", "x"),      // .. escape
      root + "-evil/x",                            // sibling of the fixed folder with the same prefix
      "a.txt",                                     // relative, no cwd
      "~/a.txt",                                   // home expansion
      join(home, "a\0b"),                          // NUL injection
    ]) expect(evaluate(card("fs_write", { path, content: "x" }), task, ctx()), path).toMatchObject({ decision: "ask" });
    // The default scope is the whole fixed folder (user decision 2026-12-15) ...
    expect(decide(card("fs_write", { path: join(root, "repo", "shared.txt") }), task, ctx())).toBe("auto");
    expect(decide(card("read", { path: join(root, randomUUID(), "x") }), task, ctx())).toBe("auto");
    expect(decide(card("read", { path: join(root, "package.json") }), task, ctx())).toBe("auto");
    // ... except R6 P1-4: the top level every task's npm/node lookup reaches asks before a write.
    for (const p of [join(root, "shared.txt"), join(root, "package.json"), join(root, "node_modules", "x", "index.js"), join(root, ".npmrc")])
      expect(evaluate(card("fs_write", { path: p, content: "x" }), task, ctx()), p).toMatchObject({ decision: "ask", reason: expect.stringContaining("共用") });
    // kiro-cli shows its tools by display name (real-base PA-02, 2026-12-15).
    expect(card("Write File", { path: join(home, "k.txt"), text: "x" })).toMatchObject({ kind: "file.write" });
    expect(decide(card("Write File", { path: join(home, "k.txt"), text: "x" }), task, ctx())).toBe("auto");
    expect(decide(card("Read File", { path: join(home, "k.txt") }), task, ctx())).toBe("auto");
    expect(decide(card("Write File", { path: join(outside, "k.txt"), text: "x" }), task, ctx())).toBe("ask");
    // R10 (real base): kiro's in-place edit; a content that starts with "/" is content, not a location.
    const edit = { path: join(home, "k.html"), oldStr: "/* old */", newStr: "/* new */" };
    expect(card("Replace in File", edit)).toMatchObject({ kind: "file.write", paths: [{ path: edit.path, access: "write" }] });
    expect(decide(card("Replace in File", edit), task, ctx())).toBe("auto");
    expect(decide(card("Replace in File", { ...edit, path: join(outside, "k.html") }), task, ctx())).toBe("ask");
    expect(decide(card("Replace in File", { ...edit, path: "/tmp/check.mjs" }), task, ctx())).toBe("ask");
    // A cut edit input still names its whole path first.
    expect(card("Replace in File", `{\n  "path": ${JSON.stringify(edit.path)},\n  "oldStr": "abc` + PREVIEW_CUT)).toMatchObject({ kind: "file.write" });
    // P0-3: kiro's "Review changes" card is read as write_file {paths} (native-run reviewAction); every path is checked.
    expect(decide(card("write_file", { paths: [join(home, "a.txt"), join(home, "b.txt")] }), task, ctx())).toBe("auto");
    expect(decide(card("write_file", { paths: [join(home, "a.txt"), join(outside, "secret.txt")] }), task, ctx())).toBe("ask");
    expect(decide(card("write_file", { paths: [join(home, "a.txt"), "b.txt"] }), task, ctx())).toBe("ask");
    expect(decide(card("write_file", { paths: [] }), task, ctx())).toBe("ask");
    // An extra location hidden in another argument is not ignored.
    expect(decide(card("grep", { path: home, pattern: "x", include: "../../outside/*" }), task, ctx())).toBe("ask");
    expect(decide(card("grep", { path: home, pattern: "x", glob: "/etc/*" }), task, ctx())).toBe("ask");
    // Unknown tools and missing paths ask.
    expect(decide(card("fetch_url", { url: "https://example.com" }), task, ctx())).toBe("ask");
    expect(decide(card("fs_write", { content: "x" }), task, ctx())).toBe("ask");
    // Without a root there is no default folder at all.
    expect(decide(card("fs_write", { path: join(home, "a.txt") }), task, { grants: [] })).toBe("ask");
    expect(decide(card("fs_write", { path: join(home, "a.txt") }), task)).toBe("ask");
  });

  it("tool final audit P0-1 / sensitive_change: writes into .git, secrets and CI or hook configuration ask, even in the task folder", () => {
    for (const p of [".git/hooks/pre-commit", ".git/config", "sub/.git/config", ".env", "app/.env.local", "certs/server.key", ".github/workflows/ci.yml",
      ".husky/pre-commit", ".npmrc"]) expect(evaluate(card("fs_write", { path: join(home, p), content: "x" }), task, ctx()), p).toMatchObject({ decision: "ask" });
    expect(decide(card("fs_write", { path: join(home, "gitnotes.md"), content: "x" }), task, ctx())).toBe("auto");
    expect(decide(card("fs_write", { path: join(home, "env.ts"), content: "x" }), task, ctx())).toBe("auto");
  });

  it("follows symbolic links and refuses dangling ones", async () => {
    await symlink(outside, join(home, "link"));
    await symlink(join(outside, "missing.txt"), join(home, "dangling"));
    expect(decide(card("fs_write", { path: join(home, "link", "secret.txt") }), task, ctx())).toBe("ask");
    expect(decide(card("read", { path: join(home, "link") }), task, ctx())).toBe("ask");
    expect(decide(card("fs_write", { path: join(home, "dangling") }), task, ctx())).toBe("ask");
    expect(canonicalPath(join(home, "dangling"))).toBeNull();
    expect(canonicalPath(join(home, "link", "secret.txt"))).toBe(join(outside, "secret.txt"));
  });

  it("never writes another task's folder, through a link below the root, or a hard-linked file (P0-2/P0-3)", async () => {
    const other = join(root, randomUUID());
    await mkdir(other);
    expect(evaluate(card("fs_write", { path: join(other, "result.json") }), task, ctx())).toMatchObject({ decision: "ask",
      reason: expect.stringContaining("别的任务") });
    expect(decide(card("read", { path: join(other, "result.json") }), task, ctx())).toBe("auto");
    expect(decide(card("fs_write", { path: join(root, ".moni-samples", randomUUID(), "x") }), task, ctx())).toBe("ask");
    // A link inside the root that points elsewhere inside the root.
    await symlink(other, join(home, "into-other"));
    expect(evaluate(card("fs_write", { path: join(home, "into-other", "x") }), task, ctx())).toMatchObject({ decision: "ask" });
    await mkdir(join(home, "real-dir"));
    await symlink(join(home, "real-dir"), join(home, "alias"));
    expect(evaluate(card("fs_write", { path: join(home, "alias", "x") }), task, ctx())).toMatchObject({ decision: "ask",
      reason: expect.stringContaining("符号链接") });
    await writeFile(join(other, "victim.txt"), "x");
    await link(join(other, "victim.txt"), join(home, "hard.txt"));
    expect(evaluate(card("fs_write", { path: join(home, "hard.txt") }), task, ctx())).toMatchObject({ decision: "ask",
      reason: expect.stringContaining("硬链接") });
  });

  it("normalises Unicode and only accepts a different case when the file system says it is the same folder", async () => {
    const accented = join(home, "caf\u00e9");
    await mkdir(accented);
    expect(decide(card("fs_write", { path: join(home, "cafe\u0301", "x.txt") }), task, ctx())).toBe("auto");
    const upper = join(root.toUpperCase(), id, "x.txt");
    const caseInsensitive = existsSync(root.toUpperCase());
    expect(decide(card("fs_write", { path: upper }), task, ctx())).toBe(caseInsensitive ? "auto" : "ask");
  });

  it("R5 merge: a chained look (cd && ls && cat | head) inside the task folder is an inspection; anything more asks", () => {
    const run = (command: string, cwd?: string) => card("run_command", { command, run_in_background: false, ...(cwd ? { cwd } : {}) });
    // kiro-cli's own line: no cwd, the cd names the folder.
    const look = run(`cd ${home} && ls -la && cat -A a.txt | head -50`);
    expect(look).toMatchObject({ kind: "inspect", executes: false });
    expect(decide(look, task, ctx())).toBe("auto");
    expect(decide(run("ls && wc -l a.txt", home), task, ctx())).toBe("auto");
    // Out of the folder, through a link, relative escape, or no known folder: ask.
    expect(decide(run(`cd ${root} && ls`), task, ctx())).toBe("auto"); // the whole fixed folder is readable
    expect(decide(run("cd /etc && cat hosts"), task, ctx())).toBe("ask");
    expect(decide(run(`cd ${home} && cat /etc/hosts | head -5`), task, ctx())).toBe("ask");
    expect(decide(run(`cd ${home} && cat link/secret.txt`), task, ctx())).toBe("ask");
    expect(decide(run(`cd ${home}/.. && ls`), task, ctx())).toBe("ask");
    expect(decide(run("ls && cat a.txt"), task, ctx())).toBe("ask");
    // Retest P2-N15: recursive grep (-r/-R) follows symlinks on GNU grep, so it asks; a non-recursive grep still runs.
    expect(decide(run(`cd ${home} && grep -rn x .`), task, ctx())).toBe("ask");
    expect(decide(run(`cd ${home} && grep -R x .`), task, ctx())).toBe("ask");
    expect(decide(run(`cd ${home} && grep -n x a.txt`), task, ctx())).toBe("auto");
    // Other shell syntax or a non-read command anywhere in the chain: ask.
    for (const bad of [`cd ${home} && rm a.txt`, `cd ${home} && cat a.txt > b.txt`, `cd ${home} && cat a.txt | sh`,
      `cd ${home} || ls`, `cd ${home} ; ls`, `cd ${home} && npm test`, `cd ${home} && git status`, `cd ${home} && cat a.txt | tee b.txt`,
      `cd ${home} && ls $(pwd)`, `cd ${home} & ls`])
      expect(decide(run(bad), task, ctx()), bad).toBe("ask");
  });

  it("R10 real base: kiro's first look `ls -la <task folder>` (no cwd) is an inspection; relative or outside paths still ask", () => {
    const run = (command: string) => card("run_command", { command, description: "列出任务工作目录内容", run_in_background: false });
    const look = run(`ls -la ${home}`);
    expect(look).toMatchObject({ kind: "inspect", executes: false, paths: [{ path: home, access: "read" }] });
    expect(decide(look, task, ctx())).toBe("auto");
    expect(decide(run(`cat ${join(home, "a.txt")}`), task, ctx())).toBe("auto");
    for (const bad of ["ls -la", "ls -la a.txt", `ls -la /etc`, `head -n 5 ${join(home, "a.txt")}`, `cat ${join(home, "link", "secret.txt")}`,
      `ls ${home}/..`, `npm test ${home}`])
      expect(decide(run(bad), task, ctx()), bad).toBe("ask");
  });

  it("normalizes only verified engine envelopes and still checks the exact sandbox and paths", () => {
    const profile = join(base, "sandbox", "task.sb");
    const box = { root, grants: [], sandbox: profile };
    const wrap = (body: string) => "/bin/zsh -lc '" + body + "'";
    const sb = (body: string) => wrap("sandbox-exec -f " + profile + " " + body);
    const call = (command: string, extra = {}) => decide(card(command, { command, cwd: home, ...extra }), task, box);
    expect(call(sb("node check.mjs"))).toBe("auto");
    expect(call(sb("ls -la"))).toBe("auto");
    expect(call(wrap("cat result.txt"))).toBe("auto");
    for (const cmd of [wrap("node check.mjs"), wrap("cat ../result.txt"), sb("node ../other/check.mjs"),
      sb("cat file && node other.mjs"), sb("node check.mjs; echo"), sb("git push"), sb("npm publish"),
      sb("node check.mjs") + " > result", sb("node check.mjs").replace("task.sb", "foreign.sb")]) {
      expect(call(cmd), cmd).toBe("ask");
    }
    expect(call(sb("ls"), {command: sb("pwd")})).toBe("ask");
    expect(call(sb("ls"), {env: {}})).toBe("ask");
    expect(call(sb("node test.mjs"), {cwd: outside})).toBe("ask");
  });

  it("runs tests, builds and git inside the task's sandbox by default, otherwise only with a grant (P0-2)", () => {
    const profile = join(base, "sandbox", "task.sb");
    const boxed = (grants: LiveGrant[] = []): AuthorizationContext => ({ root, grants, sandbox: profile });
    const sb = (command: string) => `sandbox-exec -f ${profile} ${command}`;
    expect(decide(card("execute_bash", { command: "cat a.txt", cwd: home }), task, ctx())).toBe("auto");
    expect(decide(card("execute_bash", { command: "cat link/secret.txt", cwd: home }), task, ctx())).toBe("ask");
    // git runs programs from the repository config (core.fsmonitor, diff.external, core.pager): never bare.
    expect(decide(card("shell", { command: "git status", cwd: home }), task, ctx())).toBe("ask");
    expect(decide(card("shell", { command: "git status", cwd: home }), task, boxed())).toBe("ask");
    expect(decide(card("shell", { command: sb("git status"), cwd: home }), task, boxed())).toBe("auto");
    expect(decide(card("shell", { command: sb("git diff --output=/tmp/x"), cwd: home }), task, boxed())).toBe("ask");
    expect(decide(card("shell", "npm test"), task, ctx())).toBe("ask"); // where it runs is unknown
    const test = card("bash", { command: "npm test", cwd: home });
    expect(test).toMatchObject({ kind: "test", executes: true });
    // Bare tests and builds ask, with the sandboxed form named; with no sandbox they need one grant per task revision.
    expect(evaluate(test, task, boxed())).toMatchObject({ decision: "ask", reason: expect.stringContaining("sandbox-exec -f " + profile) });
    expect(evaluate(test, task, ctx())).toMatchObject({ decision: "ask", reason: expect.stringContaining("没有可用的沙箱") });
    const allowTests = grant({ kind: "action", scope: { action: "test" } });
    expect(evaluate(test, task, ctx([allowTests]))).toMatchObject({ decision: "auto", grantIds: [allowTests.id] });
    // Inside the task's own sandbox: automatic, no grant.
    expect(evaluate(card("bash", { command: sb("npm test"), cwd: home }), task, boxed())).toMatchObject({ decision: "auto", grantIds: [] });
    expect(decide(card("bash", { command: sb("npm run build"), cwd: home }), task, boxed())).toBe("auto");
    // R10: a self-check script in the task folder runs like a test: automatic only in the sandbox, never from /tmp.
    expect(evaluate(card("bash", { command: sb("node .scratch/check.mjs"), cwd: home }), task, boxed())).toMatchObject({ decision: "auto" });
    expect(decide(card("bash", { command: sb("node --check app.js"), cwd: home }), task, boxed())).toBe("auto");
    expect(decide(card("bash", { command: sb("python3 check.py"), cwd: home }), task, boxed())).toBe("auto");
    expect(decide(card("bash", { command: "node .scratch/check.mjs", cwd: home }), task, boxed())).toBe("ask");
    expect(decide(card("bash", { command: sb("node /tmp/check.mjs"), cwd: home }), task, boxed())).toBe("ask");
    expect(decide(card("bash", { command: sb("node ../other/check.mjs"), cwd: home }), task, boxed())).toBe("ask");
    expect(decide(card("bash", { command: sb("node --inspect x.js"), cwd: home }), task, boxed())).toBe("ask");
    // Another task's profile, no sandbox here, outside the task folder, or the root itself: ask.
    expect(decide(card("bash", { command: `sandbox-exec -f ${join(base, "other.sb")} npm test`, cwd: home }), task, boxed())).toBe("ask");
    expect(decide(card("bash", { command: sb("npm test"), cwd: home }), task, ctx())).toBe("ask");
    expect(decide(card("bash", { command: sb("npx vitest run"), cwd: root }), task, boxed())).toBe("ask");
    // make -C/elsewhere and -f/elsewhere name a folder outside the scope.
    for (const command of [`make -C${outside}`, `make -C ${outside}`, `make -f${outside}/Makefile`, `npm test --prefix=${outside}`])
      expect(evaluate(card("bash", { command, cwd: home }), task, ctx([allowTests, grant({ kind: "action", scope: { action: "develop" } })])), command)
        .toMatchObject({ decision: "ask", reason: expect.stringContaining("超出授权范围") });
    const outsideFolder = grant({ kind: "path", scope: { path: outside, access: "write" } });
    // Outside the fixed folder, running code needs both a folder grant and an action grant.
    expect(decide(card("bash", { command: "npm test", cwd: outside }), task, ctx([allowTests]))).toBe("ask");
    expect(evaluate(card("bash", { command: "npm test", cwd: outside }), task, ctx([outsideFolder])))
      .toMatchObject({ decision: "ask", reason: expect.stringContaining("需要先授权") });
    expect(evaluate(card("bash", { command: "npm test", cwd: outside }), task, ctx([outsideFolder, allowTests])))
      .toMatchObject({ decision: "auto" });
    for (const command of ["ls; rm -rf /", "cat $(whoami)", "npm test && curl x", "rm -rf a", "FOO=1 npm test", "cat ../../outside/secret.txt"])
      expect(decide(card("bash", { command, cwd: home }), task, ctx([allowTests])), command).toBe("ask");
    expect(card("bash", { command: "git push origin main", cwd: home }).kind).toBe("code.merge");
    // R6 P2-13: global options before the subcommand, and gh, are still code merges.
    for (const command of ["git -C repo merge dev", "git -c core.x=y push origin main", "git --no-pager pull", "gh api repos/o/r/merges", "gh pr merge 3"])
      expect(card("bash", { command, cwd: home }).kind, command).toBe("code.merge");
    expect(card("bash", { command: "git -C ../x status", cwd: home }).kind).toBe("tool.permission");
    expect(card("bash", { command: "npm publish", cwd: home }).kind).toBe("production.release");
  });

  it("widens only through a live grant of this task revision, executor and branch", () => {
    const write = grant({ kind: "path", scope: { path: outside, access: "write" } });
    const read = grant({ kind: "path", scope: { path: outside, access: "read" } });
    const target = card("fs_write", { path: join(outside, "secret.txt") });
    expect(evaluate(target, task, ctx([write]))).toMatchObject({ decision: "auto", grantIds: [write.id] });
    expect(decide(target, task, ctx([read]))).toBe("ask");
    expect(decide(card("read", { path: join(outside, "secret.txt") }), task, ctx([read]))).toBe("auto");
    expect(decide(target, { ...task, revision: 2 }, ctx([write]))).toBe("ask");          // new revision
    expect(decide(target, { ...task, executor: "bot-b" }, ctx([write]))).toBe("ask");    // reassigned
    expect(decide(target, task, ctx([{ ...write, expiresAt: new Date(Date.now() - 1) }]))).toBe("ask"); // expired
    expect(decide(target, { ...task, id: randomUUID() }, ctx([write]))).toBe("ask");    // another task
    const onBranch = grant({ kind: "path", scope: { path: outside, access: "write", branch: "feat/a" } });
    expect(decide({ ...target, branch: "feat/a" }, task, ctx([onBranch]))).toBe("auto");
    expect(decide({ ...target, branch: "feat/b" }, task, ctx([onBranch]))).toBe("ask");
    expect(decide(target, task, ctx([onBranch]))).toBe("ask");
    const project = grant({ kind: "project", scope: { project: "orders" } });
    expect(decide({ kind: "collect", project: "orders" }, task, ctx([project]))).toBe("auto");
    expect(decide({ kind: "collect", project: "billing" }, task, ctx([project]))).toBe("ask");
    expect(decide({ kind: "retry" }, task, ctx())).toBe("ask");
    expect(decide({ kind: "retry" }, task, ctx([grant({ kind: "action", scope: { action: "retry" } })]))).toBe("auto");
    expect(decide({ kind: "backfill", paths: [{ path: join(home, "data.csv"), access: "write" }] }, task, ctx())).toBe("auto");
  });

  it("never lets a grant cover a per-use action", () => {
    const everything = [
      grant({ kind: "path", scope: { path: "/tmp", access: "write" } }),
      ...ALWAYS_CONFIRM.map(action => grant({ kind: "action", scope: { action } as never })),
    ];
    for (const kind of ALWAYS_CONFIRM) {
      expect(decide({ kind }, task, ctx(everything))).toBe("ask");
      expect(decide({ kind, paths: [{ path: join(home, "x"), access: "write" }] }, task, ctx(everything))).toBe("ask");
      expect(() => normalizeGrantScope("action", { action: kind })).toThrow("必须每次确认");
    }
    expect(() => normalizeGrantScope("path", { path: "/", access: "write" })).toThrow();
    expect(() => normalizeGrantScope("path", { path: "rel/x", access: "write" })).toThrow();
    expect(() => normalizeGrantScope("path", { path: outside, access: "write", extra: 1 })).toThrow();
    expect(() => normalizeGrantScope("path", { path: outside, access: "write", branch: "../x" })).toThrow();
    expect(normalizeGrantScope("path", { path: join(home, "link"), access: "read" })).toEqual({ path: outside, access: "read" });
  });
});
