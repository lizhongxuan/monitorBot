import { mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { decide } from "../authorization.ts";

// PA-02 hand-off point. PA-02b (feat/pa02, in parallel) owns the fixed folder,
// scoped grants and revocation. Until its signatures land, sub-Bot creation
// asks this module, and only this module, what a task may touch.
//
// shortcut: the authorized scope is one fixed root (MONITOR_MANAGED_ROOT) and
// a fixed tool list; replace authorizedScope/taskWorkspace with PA-02's grant
// lookup and task working-directory function when it merges. Widening is never
// automatic here: anything outside asks PA-02's decide("scope.expand"), which
// always answers "ask", so the spec is refused.

export interface AuthorizedScope { folders: string[]; tools: string[] }

// Native file and shell tools. Agents and browser tools are never granted.
export const DEFAULT_TOOLS = ["native:*"];

export async function authorizedScope(root: string): Promise<AuthorizedScope> {
  // Resolve symlinks once so "inside the folder" means the same on disk.
  const real = await realpath(root).catch(() => resolve(root));
  return { folders: [real], tools: DEFAULT_TOOLS };
}

/** The task's working directory: <root>/tasks/<receipt>, created on first use. */
export async function taskWorkspace(root: string, receipt: string): Promise<string> {
  if (!/^T-\d{6,}$/.test(receipt)) throw new Error("TASK_RECEIPT_INVALID");
  const real = await realpath(root).catch(() => resolve(root));
  const dir = join(real, "tasks", receipt);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** A separate directory per trial or sample run, never a task's workspace. */
export async function sampleWorkspace(root: string, runId: string): Promise<string> {
  const real = await realpath(root).catch(() => resolve(root));
  const dir = join(real, ".moni-samples", runId);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** Wider than the authorized scope: PA-02 decides, and it only ever asks. */
export function mayWiden(taskId: string, revision: number) {
  return decide({ kind: "scope.expand" }, { id: taskId, revision }) === "auto";
}
