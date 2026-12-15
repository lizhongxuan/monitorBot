import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runSandboxed, sandboxAvailable, sandboxFallback, sandboxProfile, sandboxProfilePath } from "./sandbox.ts";
import { UNISOLATED, verify } from "./managed-bots/acceptance.ts";

describe("P0-2 sandbox profile", () => {
  it("has no network, writes only the task folder and temp, and keeps profiles read-only", () => {
    const text = sandboxProfile("/w/root/task-1", "/s/profiles");
    expect(text).toContain("(deny network*)");
    expect(text).toContain("(deny file-write*)\n");
    expect(text).toContain('(allow file-write* (subpath "/w/root/task-1")');
    expect(text).not.toContain('(subpath "/w/root")');
    expect(text.indexOf('(deny file-write* (subpath "/s/profiles"))')).toBeGreaterThan(text.indexOf("(allow file-write*"));
    expect(text).toContain("(deny file-read* (literal " + JSON.stringify(join(process.cwd(), ".env")) + "))");
    // A quote in a folder name cannot end the SBPL string.
    expect(sandboxProfile('/w/a")(allow file-write* (subpath "/', "/s")).toContain('"/w/a\\")(allow');
    expect(sandboxProfilePath("/w/root/task-1", "/s")).toMatch(/^\/s\/[0-9a-f]{32}\.sb$/);
    expect(sandboxProfilePath("/w/root/task-2", "/s")).not.toBe(sandboxProfilePath("/w/root/task-1", "/s"));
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

  it("lets a command write its folder and nothing else, with no network", async () => {
    expect(await runSandboxed(home, ["/bin/sh", "-c", "echo ok > inside.txt"], { dir })).toMatchObject({ exitCode: 0 });
    expect(existsSync(join(home, "inside.txt"))).toBe(true);
    expect(await runSandboxed(home, ["/bin/sh", "-c", `echo x > ${join(base, "outside.txt")}`], { dir })).not.toMatchObject({ exitCode: 0 });
    expect(existsSync(join(base, "outside.txt"))).toBe(false);
    expect(await runSandboxed(home, ["/usr/bin/curl", "-sS", "-m", "3", "http://127.0.0.1:9/"], { dir })).not.toMatchObject({ exitCode: 0 });
    expect(await runSandboxed(home, ["/bin/sh", "-c", `echo x > ${join(dir, "x.sb")}`], { dir })).not.toMatchObject({ exitCode: 0 });
    expect(await runSandboxed(home, ["/bin/sh", "-c", `echo x > ${join(tmpdir(), "moni-sandbox-probe")}`], { dir })).toMatchObject({ exitCode: 0 });
  });
});
