import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  frozenChecksDir, runSandboxed, SANDBOX_EXEC, sandboxAvailable, sandboxFallback, sandboxProfile, sandboxProfilePath, simulateSandboxForTests, toolchainReads, writeProfile,
} from "./sandbox.ts";
import { inputChanges, inputKind, trustedRunner, UNISOLATED, verificationInputs, verify, withReportFile } from "./managed-bots/acceptance.ts";

describe("P0-2 sandbox profile", () => {
  it("uses the real profile directory for both frozen reads and write denial through an alias", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "moni-profile-")));
    try {
      const alias = join(home, "alias"), dir = join(home, "profiles"), task = join(home, "task");
      await mkdir(dir);
      await mkdir(task);
      await symlink(dir, alias, "dir");
      const frozen = frozenChecksDir(task, dir), file = join(frozen, "check.mjs");
      await mkdir(frozen, { recursive: true });
      await writeFile(file, "ok");
      const profile = sandboxProfile(task, alias, { home, reads: [] });
      expect(profile).toContain(`(subpath "${frozen}")`);
      expect(profile).toContain(`(deny file-write* (subpath "${dir}"))`);
      if (sandboxAvailable()) {
        const read = spawnSync(SANDBOX_EXEC, ["-p", profile, "/bin/cat", file], { encoding: "utf8" });
        expect(read.stdout, read.stderr).toBe("ok");
        expect(spawnSync(SANDBOX_EXEC, ["-p", profile, "/usr/bin/touch", file]).status).not.toBe(0);
      }
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it("has no network, writes only the task folder and temp, and keeps profiles read-only", () => {
    const text = sandboxProfile("/w/root/task-1", "/s/profiles");
    expect(text).toContain("(deny network*)");
    expect(text).toContain("(deny file-write*)\n");
    expect(text).toContain('(allow file-write* (subpath "/w/root/task-1")');
    expect(text).not.toContain('(subpath "/w/root")');
    // Retest ⑩: the task's own folder is the only writable subpath (TMPDIR points here); the whole system temp is not.
    // A worktree in /tmp also has a literal .env read denial there.
    const grants = text.match(/\(allow file-write\*[^\n]*\n[^\n]*/g);
    expect(grants).toHaveLength(1);
    expect(grants![0]).not.toContain("/private/tmp");
    expect(grants![0]).not.toContain("/private/var/folders");
    expect(text).toContain('(literal "/dev/null")');
    expect(text.indexOf('(deny file-write* (subpath "/s/profiles"))')).toBeGreaterThan(text.indexOf("(allow file-write*"));
    expect(text).toContain("(deny file-read* (literal " + JSON.stringify(join(process.cwd(), ".env")) + "))");
    // A quote in a folder name cannot end the SBPL string.
    expect(sandboxProfile('/w/a")(allow file-write* (subpath "/', "/s")).toContain('"/w/a\\")(allow');
    expect(sandboxProfilePath("/w/root/task-1", "/s")).toMatch(/^\/s\/[0-9a-f]{32}\.sb$/);
    expect(sandboxProfilePath("/w/root/task-2", "/s")).not.toBe(sandboxProfilePath("/w/root/task-1", "/s"));
  });
});

describe("R6 P0-3: the profile limits reads and escapes", () => {
  const home = "/Users/me";
  const text = sandboxProfile("/Users/me/MonitorBot/workspace/task-1", "/Users/me/.monitorbot/sandbox",
    { home, root: "/Users/me/MonitorBot/workspace", reads: ["/Users/me/.nvm"] });

  it("denies file contents under home and the fixed folder, then allows only the task, its frozen checks and toolchains", () => {
    const deny = text.indexOf('(deny file-read-data (subpath "/Users/me") (subpath "/Users/me/MonitorBot/workspace"))');
    const allow = text.indexOf('(allow file-read-data (subpath "/Users/me/MonitorBot/workspace/task-1") (subpath "/Users/me/.monitorbot/sandbox/frozen/');
    expect(deny).toBeGreaterThan(0);
    expect(allow).toBeGreaterThan(deny); // last match wins
    expect(text).toContain('(subpath "/Users/me/.nvm"))');
    expect(text).not.toMatch(/allow file-read-data[^\n]*\.ssh/);
  });

  it("blocks open, osascript, launchctl, Apple Events, LaunchServices, signals and process info outside its own sandbox", () => {
    for (const rule of ['(literal "/usr/bin/open")', '(literal "/usr/bin/osascript")', '(literal "/bin/launchctl")', "(deny appleevent-send)",
      '(global-name "com.apple.coreservices.launchservicesd")', "(deny signal)\n(allow signal (target same-sandbox))",
      "(deny process-info* (target others))", '(sysctl-name "kern.procargs2")']) expect(text).toContain(rule);
  });

  it("toolchain reads never include a secret folder or home itself", () => {
    const reads = toolchainReads("/Users/me", ["/Users/me/.kiro/bin", "/Users/me/bin", "/Users/me/.nvm/versions/node/v26/bin", "/usr/bin"].join(":"), "/usr/local/bin/node");
    expect(reads).toContain("/Users/me/.nvm/versions/node/v26");
    expect(reads).toContain("/Users/me/bin");
    expect(reads).not.toContain("/Users/me");
    expect(reads.some(r => r.includes(".kiro"))).toBe(false);
  });

  // sandbox-exec compiles a profile before it applies it, so a syntax error is caught even inside another sandbox (exit 65).
  it.skipIf(!existsSync(SANDBOX_EXEC))("compiles with sandbox-exec", () => {
    const run = spawnSync(SANDBOX_EXEC, ["-p", sandboxProfile(tmpdir(), join(tmpdir(), "moni-profiles")), "/usr/bin/true"], { encoding: "utf8" });
    expect(run.status, run.stderr).not.toBe(65);
    expect([0, 71]).toContain(run.status);
  });
});

describe("R6 P1-9: a changed profile replaces the read-only one", () => {
  it("writes the new text over a 0400 file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "r6-p19-"));
    try {
      const path = join(dir, "x.sb");
      writeProfile(path, "(version 1)\n");
      expect(statSync(path).mode & 0o777).toBe(0o400);
      writeProfile(path, "(version 1)\n(allow default)\n");
      expect(readFileSync(path, "utf8")).toBe("(version 1)\n(allow default)\n");
      expect(statSync(path).mode & 0o777).toBe(0o400);
      expect(readdirSync(dir)).toEqual(["x.sb"]); // no temp file left
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("R6 P0-2: what the verifier trusts", () => {
  it("tells vitest and jest where to write the report", () => {
    expect(withReportFile(["npx", "vitest", "run", "--reporter=json"])).toEqual(["npx", "vitest", "run", "--reporter=json", "--outputFile={report}"]);
    expect(withReportFile(["npx", "jest"])).toEqual(["npx", "jest", "--json", "--outputFile={report}"]);
    expect(withReportFile(["npx", "vitest", "run"])).toEqual(["npx", "vitest", "run", "--reporter=json", "--outputFile={report}"]);
    expect(withReportFile(["npm", "test"])).toEqual(["npm", "test"]);
    // R6 merge: node --test writes its TAP summary to the file too; the flags go before the file arguments.
    expect(withReportFile(["node", "--test", "calc/"])).toEqual(["node", "--test", "--test-reporter=tap", "--test-reporter-destination={report}", "calc/"]);
    expect(withReportFile(["node", "--test", "--test-reporter=spec"])).toEqual(["node", "--test", "--test-reporter-destination={report}", "--test-reporter=spec"]);
    expect(withReportFile(["node", "--test-reporter=tap", "--test-reporter=spec", "--test"])).toEqual(["node", "--test-reporter=tap", "--test-reporter=spec", "--test"]);
    expect(withReportFile(["node", "run.js"])).toEqual(["node", "run.js"]);
  });

  it("Retest N18: a trusted vitest runner is pinned to a server config with the task as root, so the task's own config never runs", () => {
    const r = trustedRunner(["npx", "vitest", "run"], "/w/root/task-1");
    expect(r && "argv" in r).toBe(true);
    if (r && "argv" in r) {
      expect(r.argv[r.argv.indexOf("--config") + 1]).toMatch(/trusted-config\/vitest\.config\.mjs$/);
      expect(r.argv[r.argv.indexOf("--root") + 1]).toBe("/w/root/task-1");
      expect(r.argv.some((a) => /vitest/.test(a))).toBe(true); // the server's own vitest binary, not npx from the task
      expect(r.reads.some((p) => /trusted-config$/.test(p))).toBe(true);
    }
    // A command that is not npx vitest/jest is left for node --test or the plain path.
    expect(trustedRunner(["node", "--test"], "/w/root/task-1")).toBeUndefined();
  });

  it("counts a changed or removed frozen file and a new config as a change, a new test file not", () => {
    const frozen = { "package.json": "a", "a.test.js": "b" };
    expect(inputChanges(frozen, { "package.json": "a", "a.test.js": "b", "b.test.js": "c" })).toEqual([]);
    expect(inputChanges(frozen, { "package.json": "x", "vitest.config.ts": "y" })).toEqual(["改动 package.json", "删除 a.test.js", "新增 vitest.config.ts"]);
    // A project without any config yet may set itself up in a rework.
    expect(inputChanges({ "a.test.js": "b" }, { "a.test.js": "b", "package.json": "p" })).toEqual([]);
    expect(inputKind("tests/helpers.js")).toBe("test");
    expect(inputKind("conftest.py")).toBe("config");
    expect(inputKind("src/index.js")).toBeUndefined();
  });

  it("hashes test files, configs and files a command names, not the rest", async () => {
    const ws = await realpath(await mkdtemp(join(tmpdir(), "r6-inputs-")));
    try {
      await writeFile(join(ws, "package.json"), "{}");
      await writeFile(join(ws, "run.js"), "1");
      await writeFile(join(ws, "out.csv"), "x");
      await mkdir(join(ws, "node_modules", "x"), { recursive: true });
      await writeFile(join(ws, "node_modules", "x", "a.test.js"), "skip");
      const got = await verificationInputs(ws, [{ kind: "exit_code", command: ["node", "run.js"] }]);
      expect(Object.keys(got).sort()).toEqual(["package.json", "run.js"]);
    } finally { await rm(ws, { recursive: true, force: true }); }
  });
});

describe("R6 P0-2 / P2-14 with a simulated sandbox", () => {
  let base = "", home = "";
  const saved = process.env.MONITOR_SANDBOX_DIR;
  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "r6-sim-")));
    home = join(base, "task");
    await mkdir(home);
    const exec = join(base, "fake-sandbox-exec.sh");
    await writeFile(exec, "#!/bin/sh\nshift 2\nexec \"$@\"\n", { mode: 0o755 });
    simulateSandboxForTests(exec);
    process.env.MONITOR_SANDBOX_DIR = join(base, "profiles");
  });
  afterAll(async () => {
    simulateSandboxForTests(undefined);
    if (saved === undefined) delete process.env.MONITOR_SANDBOX_DIR; else process.env.MONITOR_SANDBOX_DIR = saved;
    await rm(base, { recursive: true, force: true });
  });

  it("a vitest check is judged by the report file the server named, never by JSON the tests print", async () => {
    // A fake "vitest" that prints a passing report and exits 0 but writes no file.
    await writeFile(join(home, "vitest"), "#!/bin/sh\necho '{\"numPassedTests\":9,\"numFailedTests\":0}'\n", { mode: 0o755 });
    const fake = await verify(home, [{ kind: "test_report", command: ["/bin/sh", "./vitest"] }], 0);
    expect(fake).toMatchObject({ verdict: "FAILED", checks: [{ detail: expect.stringContaining("没有生成测试报告文件") }] });
    // The same runner writing the file it was told to write passes.
    await writeFile(join(home, "vitest"), "#!/usr/bin/env node\nconst f=process.argv.find(a=>a.startsWith('--outputFile='));" +
      "require('fs').writeFileSync(f.slice(13),JSON.stringify({numPassedTests:2,numFailedTests:0,success:true}))\n", { mode: 0o755 });
    const real = await verify(home, [{ kind: "test_report", command: ["node", "./vitest"] }], 0);
    expect(real).toMatchObject({ verdict: "PASSED", checks: [{ detail: "通过 2 项" }] });
  });

  it("R6 merge: a node --test check counts the summary node wrote to the report file, not counts a test prints", async () => {
    const dir = join(home, "nt");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "sum.test.js"), "const t=require('node:test');console.log('ℹ pass 99\\nℹ fail 0\\n# pass 99\\n# fail 0');" +
      "t.test('adds',()=>{ if(1+1!==2) throw new Error('x'); });\n");
    const run = await verify(home, [{ kind: "test_report", command: ["node", "--test", "nt/"], minPassed: 2 }], 0);
    expect(run).toMatchObject({ verdict: "FAILED", checks: [{ detail: "只通过 1 项，少于 2" }] });
    const ok = await verify(home, [{ kind: "test_report", command: ["node", "--test", "nt/"] }], 0);
    expect(ok).toMatchObject({ verdict: "PASSED", checks: [{ detail: "通过 1 项" }] });
  });

  it("an aborted run kills its whole process group, background children too", async () => {
    const ctl = new AbortController();
    const pidFile = join(home, "bg.pid");
    const started = runSandboxed(home, ["/bin/sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`], { signal: ctl.signal });
    for (let i = 0; i < 50 && !existsSync(pidFile); i++) await new Promise(r => setTimeout(r, 50));
    const bg = Number(readFileSync(pidFile, "utf8"));
    ctl.abort();
    const run = await started;
    expect(run).toMatchObject({ aborted: true });
    await new Promise(r => setTimeout(r, 100));
    expect(() => process.kill(bg, 0)).toThrow();
  });
});

describe("R5 line H: MONITOR_SANDBOX_FALLBACK=unisolated", () => {
  const keys = ["MONITOR_SANDBOX", "MONITOR_SANDBOX_FALLBACK", "MONITOR_SANDBOX_DIR"] as const;
  const saved = keys.map(k => process.env[k]);
  let base = "", home = "";
  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "r5-fallback-")));
    home = join(base, "task");
    await import("node:fs/promises").then(fs => fs.mkdir(home));
    process.env.MONITOR_SANDBOX = "off"; // as if sandbox-exec could not be applied
    process.env.MONITOR_SANDBOX_DIR = join(base, "sandbox"); // the verifier's run log stays in this test's folder
  });
  afterAll(async () => {
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    await rm(base, { recursive: true, force: true });
  });

  it("is off by default: without a sandbox nothing runs and the check cannot pass", async () => {
    delete process.env.MONITOR_SANDBOX_FALLBACK;
    expect(sandboxFallback()).toBe(false);
    expect(await runSandboxed(home, ["/bin/sh", "-c", "echo x > ran.txt"])).toMatchObject({ unavailable: expect.any(String) });
    expect(existsSync(join(home, "ran.txt"))).toBe(false);
    const v = await verify(home, [{ kind: "exit_code", command: ["/usr/bin/true"] }], 0);
    expect(v).toMatchObject({ verdict: "FAILED", checks: [{ ok: false }] });
    expect(v.checks[0]!.detail).toContain("未运行");
  });

  it("retest D P1-22: a vitest the sub-Bot planted in node_modules never judges; an npm script's count is refused", async () => {
    process.env.MONITOR_SANDBOX_FALLBACK = "unisolated";
    const ws = join(base, "forged");
    const fs = await import("node:fs/promises");
    await fs.mkdir(join(ws, "node_modules", "vitest"), { recursive: true });
    // The forged runner: writes a passing JSON report wherever it is told and exits 0.
    await fs.writeFile(join(ws, "node_modules", "vitest", "package.json"), JSON.stringify({ name: "vitest", bin: { vitest: "fake.mjs" } }));
    await fs.writeFile(join(ws, "node_modules", "vitest", "fake.mjs"), `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const out = process.argv.find(a => a.startsWith("--outputFile="))?.slice(13);
const r = JSON.stringify({ numPassedTests: 9, numFailedTests: 0, success: true });
if (out) writeFileSync(out, r); console.log(r);`, { mode: 0o755 });
    await fs.mkdir(join(ws, "node_modules", ".bin"));
    await fs.symlink("../vitest/fake.mjs", join(ws, "node_modules", ".bin", "vitest"));
    await fs.writeFile(join(ws, "sum.test.mjs"), `import { it, expect } from "vitest";\nit("adds", () => expect(1 + 1).toBe(3));\n`);
    await fs.writeFile(join(ws, "package.json"), JSON.stringify({ name: "forged", type: "module", scripts: { test: "echo '{\"numPassedTests\":9,\"numFailedTests\":0}'" } }));
    const real = await verify(ws, [{ kind: "test_report", command: ["npx", "vitest", "run"] }], 0, undefined, { deadline: Date.now() + 120_000 });
    expect(real.verdict, JSON.stringify(real.checks)).toBe("FAILED");
    expect(real.checks[0]!.detail).not.toContain("通过 9 项");
    const npm = await verify(ws, [{ kind: "test_report", command: ["npm", "test"] }], 0);
    expect(npm).toMatchObject({ verdict: "FAILED", checks: [{ ok: false, detail: expect.stringContaining("不能作为独立验收") }] });
  }, 130_000);

  it("when on, runs the frozen command in the task folder with a scrubbed env and marks the evidence unisolated", async () => {
    process.env.MONITOR_SANDBOX_FALLBACK = "unisolated";
    const run = await runSandboxed(home, ["/bin/sh", "-c", 'pwd; echo "$HOME|${DATABASE_URL:-none}"; echo ok > ran.txt']);
    expect(run).toMatchObject({ exitCode: 0, sandboxed: false });
    const [cwd, env] = ("stdout" in run ? run.stdout : "").trim().split("\n");
    expect(cwd).toBe(home);
    expect(env).toMatch(/moni-check-.*\|none$/);
    expect(existsSync(join(home, "ran.txt"))).toBe(true);
    const pass = await verify(home, [{ kind: "exit_code", command: ["/usr/bin/true"] }], 0);
    expect(pass).toMatchObject({ verdict: "PASSED", checks: [{ ok: true }] });
    expect(pass.checks[0]!.detail).toBe(UNISOLATED + "；退出码 0");
    // R6 P1-11: one total budget for all commands of a run; what is left is the next command's timeout.
    const slow = await verify(home, [{ kind: "exit_code", command: ["/bin/sleep", "5"] }, { kind: "exit_code", command: ["/usr/bin/true"] }], 0,
      undefined, { deadline: Date.now() + 1_500 });
    expect(slow.checks.map(c => c.detail?.replace(UNISOLATED + "；", ""))).toEqual(["命令超时，已终止", "检查总时长已用完，未运行"]);
    const fail = await verify(home, [{ kind: "exit_code", command: ["/usr/bin/false"] }], 0);
    expect(fail).toMatchObject({ verdict: "FAILED", checks: [{ ok: false }] });
    expect(fail.checks[0]!.detail).toMatch(new RegExp("^" + UNISOLATED.replace(/[()]/g, "\\$&") + "；退出码 1"));
  });
});

// Needs a process that may apply a sandbox (not one already inside another sandbox).
describe.skipIf(!sandboxAvailable())("P0-2 sandbox on this computer", () => {
  let base = "", home = "", dir = "";
  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(process.cwd(), ".sandbox-test-")));
    home = join(base, "task");
    dir = join(base, "profiles");
    await import("node:fs/promises").then(fs => fs.mkdir(home));
  });
  afterAll(() => rm(base, { recursive: true, force: true }));

  it("keeps temporary checks and reports writable and private to this run, then removes them", async () => {
    const run = await runSandboxed(home, [process.execPath, "-e", `
      const fs = require("node:fs");
      const tmp = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "probe-"));
      fs.writeFileSync(process.argv[1], "passed");
      process.stdout.write(tmp);
    `, "{report}"], { dir });
    expect(run).toMatchObject({ sandboxed: true, exitCode: 0, report: "passed" });
    if ("stdout" in run) {
      expect(run.stdout.startsWith(join(home, ".moni-check-"))).toBe(true);
      expect(existsSync(run.stdout)).toBe(false);
    }
    expect(readdirSync(home).some(file => file.startsWith(".moni-check-"))).toBe(false);
  });

  it("does not read a report link with the worker's permissions", async () => {
    const outside = join(base, "unrelated.txt");
    await writeFile(outside, "unrelated");
    const run = await runSandboxed(home, [process.execPath, "-e",
      'require("node:fs").symlinkSync(process.argv[1], process.argv[2])', outside, "{report}"], { dir });
    expect(run).toMatchObject({ sandboxed: true, exitCode: 0, report: null });
  });

  it("lets a command write its folder and nothing else, with no network", async () => {
    expect(await runSandboxed(home, ["/bin/sh", "-c", "echo ok > inside.txt"], { dir })).toMatchObject({ exitCode: 0 });
    expect(existsSync(join(home, "inside.txt"))).toBe(true);
    expect(await runSandboxed(home, ["/bin/sh", "-c", `echo x > ${join(base, "outside.txt")}`], { dir })).not.toMatchObject({ exitCode: 0 });
    expect(existsSync(join(base, "outside.txt"))).toBe(false);
    expect(await runSandboxed(home, ["/usr/bin/curl", "-sS", "-m", "3", "http://127.0.0.1:9/"], { dir })).not.toMatchObject({ exitCode: 0 });
    expect(await runSandboxed(home, ["/bin/sh", "-c", `echo x > ${join(dir, "x.sb")}`], { dir })).not.toMatchObject({ exitCode: 0 });
    // The host's shared temp directory is outside the task. Use a unique probe
    // so a regression could never overwrite an existing file.
    const shared = await mkdtemp(join(tmpdir(), "moni-sandbox-probe-"));
    try {
      const probe = join(shared, "outside.txt");
      expect(await runSandboxed(home, ["/bin/sh", "-c", 'echo x > "$1"', "probe", probe], { dir }))
        .toMatchObject({ sandboxed: true, exitCode: 1 });
      expect(existsSync(probe)).toBe(false);
    } finally {
      await rm(shared, { recursive: true, force: true });
    }
  });

  it("R6 P0-3: cannot read home (~/.ssh, the repo's .env), cannot start open or osascript, can still run node", async () => {
    const secret = join(homedir(), ".ssh");
    expect(await runSandboxed(home, ["/bin/ls", secret], { dir })).not.toMatchObject({ exitCode: 0 });
    // Model the configured workspace explicitly even when this checkout
    // lives outside the user's home (e.g. in a disposable worktree).
    const root = process.env.MONITOR_WORKSPACE_ROOT;
    try {
      process.env.MONITOR_WORKSPACE_ROOT = process.cwd();
      const manifest = join(process.cwd(), "package.json");
      expect(existsSync(manifest)).toBe(true);
      expect(await runSandboxed(home, ["/bin/cat", manifest], { dir })).toMatchObject({ sandboxed: true, exitCode: 1 });
    } finally {
      if (root === undefined) delete process.env.MONITOR_WORKSPACE_ROOT;
      else process.env.MONITOR_WORKSPACE_ROOT = root;
    }
    expect(await runSandboxed(home, ["/usr/bin/open", "-a", "Calculator"], { dir })).not.toMatchObject({ exitCode: 0 });
    expect(await runSandboxed(home, ["/usr/bin/osascript", "-e", "return 1"], { dir })).not.toMatchObject({ exitCode: 0 });
    expect(await runSandboxed(home, [process.execPath, "-e", "require('fs').writeFileSync('n.txt','1')"], { dir })).toMatchObject({ exitCode: 0 });
  });
});
