import { mkdtemp, mkdir, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { policyVersion } from "../assistant-policy.ts";
import { checkName } from "./acceptance.ts";
import { checkItems, fitTemplates, requirementFacts } from "./lessons.ts";
import { methodPrompt, readMethodReview, reviewedBrief } from "./method-review.ts";
import { sampleWorkspace } from "./scope.ts";
import type { Check } from "./spec.ts";

describe("reviewed methods are suggestions within the frozen contract", () => {
  const cap = "export";
  const rows = ["v1:file_exists", "v1:json_field"].map((check_key, i) => ({
    id: String(i),
    check_key,
    content_version: 1,
    state_version: 5,
  }));
  const checks: Check[] = [
    { kind: "file_exists", path: "report.json" },
    { kind: "json_field", path: "report.json", field: "count", equals: 3 },
  ];
  const fresh = () => fitTemplates(rows, requirementFacts("", checks));
  it("allows selection and ordering only, never permissions, code or new acceptance conditions", () => {
    const {
      manifest: { carried },
    } = fresh();
    const request = methodPrompt(cap, "按当前份数导出", fresh());
    expect(request).toContain("按约定的相对路径");
    expect(request).not.toContain("report.json");
    for (const raw of [
      { apply: ["json.value", "json.value"] },
      { apply: ["invented"] },
      { apply: [], checks: [] },
      { apply: ["json.value"], grant: "write" },
      { apply: "file.location" },
    ])
      expect(readMethodReview(cap, carried, JSON.stringify(raw)).apply).toBeNull();
    const review = readMethodReview(cap, carried, '{"apply":["json.value"]}');
    const decided = reviewedBrief(cap, fresh(), review);
    expect(decided.manifest).toMatchObject({
      policyVersion,
      carried: [{ template: "json.value" }],
      skipped: [{ id: "0" }],
    });
    expect(decided.lines).toEqual([fresh().lines[1]]);
    expect(checks).toHaveLength(2);
    expect(reviewedBrief("other", fresh(), review).lines).toEqual(fresh().lines);
    expect(reviewedBrief(cap, fresh(), { ...review, policyVersion: "old" }).lines).toEqual(fresh().lines);
    const restored = fitTemplates(
      rows.map((r) => ({ ...r, state_version: 7 })),
      requirementFacts("", checks),
    );
    expect(reviewedBrief(cap, restored, review).lines).toEqual(fresh().lines);
  });
  it("counts the later failing command even if both display names are truncated to the same text", () => {
    const commands = ["a", "b"].map((s) => ({ kind: "exit_code" as const, command: ["node", "q".repeat(90) + s] }));
    const results = commands.map((c, i) => ({ name: checkName(c), ok: i === 0 }));
    expect(results[0]!.name).toBe(results[1]!.name);
    expect(checkItems(commands, results).get("v1:exit_code")).toBe(false);
  });
  it("keeps each trial in a fresh directory and refuses symlink redirects into real work", async () => {
    const root = await mkdtemp(join(tmpdir(), "trial-isolation-"));
    try {
      const owner = join(root, "owner");
      await mkdir(owner);
      const parent = join(root, ".moni-samples");
      await symlink(owner, parent, "dir");
      await expect(sampleWorkspace(root, "candidate")).rejects.toThrow();
      await expect(sampleWorkspace(root, "../owner")).rejects.toThrow();
      expect(await readdir(owner)).toEqual([]);
      await rm(parent);
      const first = await sampleWorkspace(root, "candidate");
      expect(await readdir(first)).toEqual([]);
      await expect(sampleWorkspace(root, "candidate")).rejects.toThrow();
      expect(await sampleWorkspace(root, "other")).not.toEqual(first);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
