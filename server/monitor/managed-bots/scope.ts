import { mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { decide, ensureTaskWorkspace } from "../authorization.ts";

// What a sub-Bot may touch, from PA-02. The root is the one fixed folder
// (config.workspaceRoot): by default everything inside it may be read, written
// and tested. Widening is never automatic here: anything outside asks
// decide("scope.expand"), which always answers "ask", so the spec is refused.
//
// shortcut: the scope is the fixed folder and a fixed tool list; a sub-Bot spec
// does not read the task's PA-02 grants, so a granted outside folder still
// cannot be a sub-Bot folder. Read authorizationContext() here when that is needed.

export interface AuthorizedScope { folders: string[]; tools: string[] }

// Native file and shell tools. Agents and browser tools are never granted.
export const DEFAULT_TOOLS = ["native:*"];

export async function authorizedScope(root: string): Promise<AuthorizedScope> {
  // Resolve symlinks once so "inside the folder" means the same on disk.
  const real = await realpath(root).catch(() => resolve(root));
  return { folders: [real], tools: DEFAULT_TOOLS };
}

/** The task's working directory: PA-02's <root>/<taskId> (0700), created on first use. */
export async function taskWorkspace(root: string, taskId: string): Promise<string> {
  return ensureTaskWorkspace(root, taskId);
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
