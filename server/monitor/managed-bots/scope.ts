import { lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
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
  const parent = join(real, ".moni-samples");
  if (!/^[a-z0-9-]{1,80}$/i.test(runId)) throw new Error("试跑目录编号无效");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  // A previous task may have left a symlink or a directory of the same name. Never reuse its contents.
  if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== parent)
    throw new Error("试跑目录不在独立工作区");
  const dir = join(parent, runId);
  await mkdir(dir, { mode: 0o700 });
  if (await realpath(dir) !== dir) throw new Error("试跑目录已变化");
  return dir;
}

/**
 * R6 (real base): the main Bot wrote checks for files it guessed (node --test calc/test/calc.test.js for a project
 * whose test is sum.test.js), and a frozen check that names a missing file can never pass. The plan now lists the
 * files under the absolute paths the request names, only inside the fixed folder, two levels deep, at most 40.
 */
export async function sourceListing(root: string, spec: string, max = 40): Promise<string[]> {
  const realRoot = await realpath(root).catch(() => resolve(root));
  const out: string[] = [];
  const walk = async (dir: string, depth: number) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (out.length >= max || e.name === "node_modules" || e.name.startsWith(".")) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (depth < 2) await walk(p, depth + 1); } else if (e.isFile()) out.push(p);
    }
  };
  for (const raw of new Set(spec.match(/\/[^\s，。；：,;:'"`（）()]+/g) ?? [])) {
    const real = await realpath(raw).catch(() => undefined);
    if (!real || !(real === realRoot || real.startsWith(realRoot + "/")) || real === realRoot) continue;
    const info = await stat(real).catch(() => undefined);
    if (info?.isDirectory()) await walk(real, 0); else if (info?.isFile() && out.length < max) out.push(real);
  }
  return [...new Set(out)].slice(0, max);
}

/**
 * Final review P1-1: the text a plan's file_contains may quote besides the requirement: the files the request
 * names (as sourceListing lists them) and those already in the task folder. Bounded: files over 256 KB, and
 * anything past 2 MB in all, are left out (a text quoted only from those must use a check script instead).
 */
export async function inputText(root: string, spec: string, workspace: string): Promise<string> {
  const files = new Set([...await sourceListing(root, spec), ...await sourceListing(root, workspace)]);
  const parts: string[] = [];
  let total = 0;
  for (const file of files) {
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile() || info.size > 256 * 1024 || total + info.size > 2 * 1024 * 1024) continue;
    total += info.size;
    parts.push(await readFile(file, "utf8").catch(() => ""));
  }
  return parts.join("\n");
}

/** Wider than the authorized scope: PA-02 decides, and it only ever asks. */
export function mayWiden(taskId: string, revision: number) {
  return decide({ kind: "scope.expand" }, { id: taskId, revision }) === "auto";
}
