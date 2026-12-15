import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runSandboxed, sandboxAvailable, sandboxProfile, sandboxProfilePath } from "./sandbox.ts";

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
