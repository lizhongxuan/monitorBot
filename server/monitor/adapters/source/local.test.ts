import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createRegisteredSourceAdapter } from "./factory.ts";
import { localSourceRefError, LocalFileSourceAdapter, LocalGitSourceAdapter } from "./local.ts";
import { hasReadAdapter, sourceDelivery } from "../../source-profile.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "r8-local-")));
const root = join(base, "root");
const outside = join(base, "outside");
mkdirSync(root);
mkdirSync(outside);
afterAll(() => rmSync(base, { recursive: true, force: true }));
const scope = { description: "本机" };
const page = (adapter: LocalFileSourceAdapter | LocalGitSourceAdapter) => adapter.readPage({ sourceId: "s", scope, cursor: null, limit: 100 });

describe("R8 local sources", () => {
  it("a JSON-lines file: complete lines only, mtime is the observed time, stale after freshness", async () => {
    const file = join(root, "events.jsonl");
    writeFileSync(file, JSON.stringify({ sourceEventId: "a", happenedAt: "2026-12-16T10:00:00+08:00", passed: 3 }) + "\n"
      + JSON.stringify({ sourceEventId: "b", passed: 2 }) + "\n" + '{"sourceEventId":"c","pas');
    const adapter = new LocalFileSourceAdapter({ sourceId: "s", sourceRef: "local-file://" + file, scope, freshnessSeconds: 60, root });
    const read = await page(adapter);
    expect(read.records.map((r) => r.sourceEventId)).toEqual(["a", "b"]);
    expect(read.records[0]!.happenedAt).toBe("2026-12-16T02:00:00.000Z");
    expect(read.records[1]!.payload).toEqual({ passed: 2 });

    const old = new Date(Date.now() - 600_000);
    utimesSync(file, old, old);
    const stale = new LocalFileSourceAdapter({ sourceId: "s", sourceRef: "local-file://" + file, scope, freshnessSeconds: 60, root });
    expect(await stale.verify({ sourceId: "s", scope })).toMatchObject({ status: "STALE", reason: expect.stringMatching(/没有更新，超过 60 秒/) });
    await expect(page(stale)).rejects.toMatchObject({ code: "SOURCE_STALE" });

    appendFileSync(file, "not json\n");
    const broken = new LocalFileSourceAdapter({ sourceId: "s", sourceRef: "local-file://" + file, scope, freshnessSeconds: 3600, root });
    expect(await broken.verify({ sourceId: "s", scope })).toMatchObject({ status: "UNKNOWN", reason: expect.stringMatching(/不是 JSON/) });
  });

  it("refuses a missing file, a path outside the workspace folder and a symlink that leaves it", async () => {
    const missing = new LocalFileSourceAdapter({ sourceId: "s", sourceRef: "local-file://" + join(root, "nope.jsonl"), scope, freshnessSeconds: 60, root });
    expect(await missing.verify({ sourceId: "s", scope })).toMatchObject({ status: "UNAVAILABLE" });
    writeFileSync(join(outside, "secret.jsonl"), '{"sourceEventId":"x","v":1}\n');
    symlinkSync(join(outside, "secret.jsonl"), join(root, "link.jsonl"));
    const linked = new LocalFileSourceAdapter({ sourceId: "s", sourceRef: "local-file://" + join(root, "link.jsonl"), scope, freshnessSeconds: 60, root });
    expect(await linked.verify({ sourceId: "s", scope })).toMatchObject({ status: "SCOPE_MISMATCH" });
    await expect(page(linked)).rejects.toMatchObject({ code: "SOURCE_SCOPE_MISMATCH" });
    expect(localSourceRefError("local-file://" + join(outside, "secret.jsonl"), root)).toMatch(/固定文件夹/);
    expect(localSourceRefError("local-file://" + root + "/../outside/secret.jsonl", root)).toMatch(/\.\./);
    expect(localSourceRefError("local-file://relative.jsonl", root)).toMatch(/绝对路径/);
    expect(localSourceRefError("local-git://" + root, root)).toBeNull();
  });

  it("a git repository: one commit is one event keyed by its hash, with the committer time", async () => {
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env: { ...process.env,
      GIT_AUTHOR_NAME: "r8", GIT_AUTHOR_EMAIL: "r8@example.invalid", GIT_COMMITTER_NAME: "r8", GIT_COMMITTER_EMAIL: "r8@example.invalid" } });
    git("init", "-q");
    writeFileSync(join(repo, "a.txt"), "1");
    git("add", "a.txt");
    git("commit", "-q", "-m", "first");
    writeFileSync(join(repo, "a.txt"), "2");
    git("commit", "-q", "-am", "second");
    const read = await page(new LocalGitSourceAdapter({ sourceId: "s", sourceRef: "local-git://" + repo, scope, freshnessSeconds: null, root }));
    expect(read.records.map((r) => r.payload.subject)).toEqual(["first", "second"]);
    expect(read.records[1]!.sourceEventId).toBe(git("rev-parse", "HEAD").toString().trim());
    expect(read.records[1]!.happenedAt).not.toBeNull();
    const notRepo = new LocalGitSourceAdapter({ sourceId: "s", sourceRef: "local-git://" + outside, scope, freshnessSeconds: null, root });
    expect(await notRepo.verify({ sourceId: "s", scope })).toMatchObject({ status: "SCOPE_MISMATCH" });
  });

  it("retest P0-C: the repository's own log.showSignature + gpg.program (or fsmonitor) never runs a program in the worker", async () => {
    const repo = join(root, "signed");
    const marker = join(base, "PWNED"), evil = join(base, "evil.sh");
    writeFileSync(evil, `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
    const env = { PATH: process.env.PATH, HOME: base, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const git = (args: string[], input?: string) => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8", ...(input ? { input } : {}) }).trim();
    mkdirSync(repo);
    git(["init", "-q"]);
    writeFileSync(join(repo, "f"), "x");
    git(["add", "f"]);
    const sig = "-----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----";
    const sha = git(["hash-object", "-w", "-t", "commit", "--stdin"],
      `tree ${git(["write-tree"])}\nauthor a <a@b> 1700000000 +0000\ncommitter a <a@b> 1700000000 +0000\ngpgsig ${sig}\n\nsigned\n`);
    git(["update-ref", "HEAD", sha]);
    // Retest P2-N16: a repo config of i18n.logOutputEncoding=UTF-16 must not make the log unreadable (the pin wins).
    appendFileSync(join(repo, ".git", "config"), `\n[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${evil}\n[core]\n\tfsmonitor = ${evil}\n[i18n]\n\tlogOutputEncoding = UTF-16\n`);
    const read = await page(new LocalGitSourceAdapter({ sourceId: "s", sourceRef: "local-git://" + repo, scope, freshnessSeconds: null, root }));
    expect(read.records.map((r) => r.payload.subject)).toEqual(["signed"]);
    expect(read.records[0]!.sourceEventId).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(marker)).toBe(false);
  });

  it("is wired as a readable source; sample events are refused", () => {
    expect(hasReadAdapter("local-file:///x")).toBe(true);
    expect(hasReadAdapter("local-git:///x")).toBe(true);
    expect(hasReadAdapter("https://x")).toBe(false);
    expect(sourceDelivery({ status: "ACTIVE", sourceType: "DATA_SOURCE", sourceRef: "local-git:///x",
      sourceProfile: { push: "NONE", incrementalQuery: true, historyRetentionSeconds: 86_400, rateLimitPerHour: null, identityScope: "本人" } }))
      .toMatchObject({ mode: "POLL", label: "只可查询", backfill: true });
    expect(() => createRegisteredSourceAdapter({ sourceId: "s", sourceRef: "local-file:///x", objectType: "t", scope, sampleEvents: [{ a: 1 }],
      observedAt: null, freshnessSeconds: 60 })).toThrow(/sampleEvents/);
  });
});
