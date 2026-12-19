// A proposed source reads one public default-branch HEAD. No arbitrary URL,
// credentials, command or repository content comes from a model or a task file.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Manifest } from "./plugins.ts";

export const HEAD_OBJECT = "github_default_head";
export const HEAD_INTERVAL = 300;
// Older public polls recorded this exact diagnostic for both 403 and 429.
export const HEAD_RESTRICTED = "GitHub 限制了本次公开读取，请稍后重试或核对仓库访问权限。";
export const validSha = (value:string|null) => value && /^[0-9a-f]{40}$/i.test(value) ? value : null;

export function validRepository(value: unknown): value is string {
  return typeof value === "string" && /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(value)
    && ![".", ".."].includes(value.split("/")[1]!);
}

// Check a structured selection against the full source text. A quoted prefix
// of another owner or repository must never direct the trial to a different URL.
export function quotesRepository(text: string, repo: string): boolean {
  if (!validRepository(repo)) return false;
  for (let at = text.indexOf(repo); at >= 0; at = text.indexOf(repo, at + 1)) {
    if (!/[a-z0-9_.-]/i.test(text[at - 1] ?? "") && !/[a-z0-9_.-]/i.test(text[at + repo.length] ?? "")) return true;
  }
  return false;
}

export function headManifest(repository: string): Manifest {
  if (!validRepository(repository)) throw new Error("Invalid GitHub repository");
  return {
    id: "github-" + createHash("sha256").update(repository.toLowerCase()).digest("hex").slice(0, 24),
    name: "GitHub", version: 1, kind: "source", adapter: "http_poll", needs: [],
    provides: { objects: [HEAD_OBJECT], fields: ["repository", "sha"], idField: "repository", mode: "snapshot",
      freshnessSeconds: HEAD_INTERVAL, minIntervalSeconds: HEAD_INTERVAL },
    endpoints: [{ method: "GET", url: `https://api.github.com/repos/${repository}/commits`, params: { per_page: 1 }, rateLimitPerMinute: 1 }],
  };
}

export function headRepository(m: Manifest): string | undefined {
  const repo = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/commits$/.exec(m.endpoints[0]?.url ?? "")?.[1];
  return validRepository(repo) && isDeepStrictEqual(m, headManifest(repo)) ? repo : undefined;
}

export function headScope(repository: string) {
  return { plugin: headManifest(repository).id, description: repository };
}

export function headTarget(objectType: unknown, scope: Record<string, unknown>): string | undefined {
  const repo = scope.description;
  return objectType === HEAD_OBJECT && validRepository(repo) && isDeepStrictEqual(scope, headScope(repo)) ? repo : undefined;
}

// Used for draft creation and verification before offering the public read controls.
export function headChecks(repository: string) {
  return [
    { id: "head-changed", field: "transition.hasPrevious", operator: "equals", value: true, outcome: "RISK", reason: `${repository} 默认分支最新提交发生变化。` },
    { id: "first-head", field: "transition.hasPrevious", operator: "equals", value: false, outcome: "PASS", reason: "首次采集，记下当前提交作为基准。" },
  ];
}
