import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import { appendAudit } from "./store/repositories.ts";
import { entry } from "./tools/registry.ts";
import { revokeTaskKeys } from "./tools/gateway.ts";
import { isBlockedByConstraint, listActiveConstraints, type OwnerConstraintView } from "./owner-constraints.ts";
import { ensureSandbox } from "./sandbox.ts";
import { requestDigest } from "../routes/monitor/shared.ts";
import type { ChatAction } from "../../web/monitor/src/chat-contract.ts";
import type { TaskConfirmationBody, TaskConfirmationCategory } from "../../web/monitor/src/task-contract.ts";

// PA-02: the single place that decides whether an action inside a task may be
// answered automatically. Callers must treat anything but "auto" as "ask".
//
// Default scope: the task's own folder under the fixed workspace root (read
// and write). A grant widens one task revision for one executor, by path,
// project or action category after scope.expand. The owner may also approve
// an exact read on its task card. ALWAYS_CONFIRM actions are never automatic.
export type AuthorizationDecision = "auto" | "ask";

// These always need the owner's explicit, per-use confirmation on this machine.
// No grant, preference or earlier confirmation may turn them into "auto".
export const ALWAYS_CONFIRM = Object.freeze([
  "scope.expand",           // 扩权
  "alert.criteria.change",  // 改告警标准
  "alert.recipient.change", // 改告警接收人
  "code.merge",             // 代码合并
  "production.release",     // 生产发布
  "bot.tools.widen",        // 给子 Bot 加 MonitorBot 工具（工具补全线终测 P2-17）
] as const);
export type AlwaysConfirmAction = typeof ALWAYS_CONFIRM[number];

// 查询、采集、巡检、重试、补采、开发、测试: may run without asking inside the scope.
// D4: repair.result_preserving is an automatic repair that classifyChange()
// (config-combinations.ts) proved leaves every sample's verdict and the
// notification targets as they were.
export const SCOPED_ACTIONS = Object.freeze(["query", "collect", "inspect", "retry", "backfill", "develop", "test", "repair.result_preserving"] as const);
export type ScopedAction = typeof SCOPED_ACTIONS[number];

export type PathAccess = "read" | "write";
export interface AuthorizationAction {
  /** A ScopedAction, "file.read", "file.write", an ALWAYS_CONFIRM action, or anything else (always asks). */
  kind: string;
  tool?: string;
  input?: string;
  /** Absolute paths the action touches. Every one must be inside the scope. */
  paths?: { path: string; access: PathAccess }[];
  /** A monitored project the action works on; needs a project grant. */
  project?: string;
  branch?: string;
  /**
   * The action runs code that lives in the workspace (a test or build). A
   * folder check cannot confine running code, so it also needs an action
   * grant for its kind ("test" or "develop").
   */
  executes?: boolean;
  /** The sandbox-exec profile the command was wrapped in (P0-2). */
  sandbox?: string;
}
export interface AuthorizationTask {
  id: string;
  revision: number;
  workspacePath?: string | null;
  /** monitor_task_executor(): managed_bot_id:v<version> for a sub-Bot, else bot_id; a grant only holds for the executor it was approved for. */
  executor?: string | null;
}
export type GrantKind = "path" | "project" | "action";
export type GrantMode = "once" | "continuous";
export type GrantScope =
  | { path: string; access: PathAccess; branch?: string }
  | { project: string; branch?: string }
  | { action: ScopedAction; branch?: string; sources?: string[] }
  | { action: "inspect"; readKey: string; target: string; branch?: never };
export interface LiveGrant {
  id: string; taskId: string; revision: number; executor: string | null;
  kind: GrantKind; scope: GrantScope; expiresAt: Date;
  mode?: GrantMode; maxUses?: number | null; usedCount?: number;
  cadenceSeconds?: number | null; accountRef?: string | null; resourceRef?: string | null;
  purpose?: string | null; version?: number;
}
export interface AuthorizationContext {
  /** The fixed workspace root. Without it the task has no default folder. */
  root?: string | null;
  grants: readonly LiveGrant[];
  now?: Date;
  /**
   * P0-2: the sandbox profile written for this task's folder, or null when no
   * sandbox can be applied on this computer. Workspace code runs without a
   * grant only inside this profile.
   */
  sandbox?: string | null;
  /** Active owner constraints (OPT-01) loaded for this member. */
  activeConstraints?: readonly OwnerConstraintView[];
}
export interface Evaluation { decision: AuthorizationDecision; reason: string; grantIds: string[] }

export function alwaysConfirm(kind: string): kind is AlwaysConfirmAction {
  return (ALWAYS_CONFIRM as readonly string[]).includes(kind);
}
const scopedAction = (kind: string): kind is ScopedAction => (SCOPED_ACTIONS as readonly string[]).includes(kind);

// ---------------------------------------------------------------------------
// Paths

/**
 * The real, absolute, NFC path, resolving every symbolic link that exists.
 * A path that does not exist yet keeps its missing tail under the real
 * existing parent. Relative paths, "~", NUL or line breaks, and a dangling
 * symbolic link anywhere on the way are refused (null).
 */
export function canonicalPath(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > 4096 || /[\0\r\n]/.test(raw)) return null;
  const nfc = raw.normalize("NFC");
  if (!isAbsolute(nfc)) return null;
  let head = resolve(nfc);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(head), ...tail.reverse()).normalize("NFC");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
      // realpath fails on a link whose target is missing; writing through it would escape.
      try { lstatSync(head); return null; } catch { /* really missing */ }
      const parent = dirname(head);
      if (parent === head) return null;
      tail.push(basename(head));
      head = parent;
    }
  }
}

/** Both arguments must already be canonical. */
export function insidePath(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The task's own folder under the fixed root. Pure: it does not touch the disk. */
export function taskWorkspace(root: string, taskId: string): string {
  if (!TASK_ID.test(taskId)) throw new Error("TASK_ID_INVALID");
  if (!isAbsolute(root)) throw new Error("WORKSPACE_ROOT_INVALID");
  return join(resolve(root.normalize("NFC")), taskId);
}

/**
 * Create (0700) and return the real path of the task's folder. Refuses a
 * folder that is a symbolic link or that resolves outside the root.
 */
export async function ensureTaskWorkspace(root: string, taskId: string): Promise<string> {
  const dir = taskWorkspace(root, taskId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const real = canonicalPath(dir);
  const realRoot = canonicalPath(resolve(root));
  if (!real || !realRoot || (await lstat(dir)).isSymbolicLink() || real === realRoot || !insidePath(real, realRoot))
    throw new Error("TASK_WORKSPACE_ESCAPES_ROOT");
  return real;
}

/** The sandbox profile for a task folder, or null when this computer cannot apply one. */
export function taskSandbox(folder: string): string | null {
  const real = canonicalPath(folder);
  if (!real) return null;
  try { return ensureSandbox(real); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Decision (pure apart from reading the file system to resolve links)

const ask = (reason: string): Evaluation => ({ decision: "ask", reason, grantIds: [] });

/**
 * D4: an automatic repair outside any task (a patrol fix, a revoke, a restore).
 * `kind` comes from repairActionKind(classifyChange(...)), never from a model.
 * Only repair.result_preserving runs without asking; ALWAYS_CONFIRM stays per use.
 */
export function authorizeRepair(kind: string): Evaluation {
  if (alwaysConfirm(kind)) return ask("这类操作必须每次由你确认");
  if (kind === "repair.result_preserving") return { decision: "auto", reason: "改动前后同一批样本的结论和通知对象都不变", grantIds: [] };
  return ask("不在可自动执行的操作类别内");
}

export function decide(action: AuthorizationAction, task: AuthorizationTask | null, ctx?: AuthorizationContext): AuthorizationDecision {
  return evaluate(action, task, ctx).decision;
}

export function evaluate(action: AuthorizationAction, task: AuthorizationTask | null, ctx?: AuthorizationContext): Evaluation {
  if (alwaysConfirm(action.kind)) return ask("这类操作必须每次由你确认");
  if (!task || !ctx) return ask("没有可用的授权范围");
  const file = action.kind === "file.read" || action.kind === "file.write";
  if (!file && !scopedAction(action.kind)) return ask("不在可自动执行的操作类别内");
  const now = ctx.now ?? new Date();
  const blockedConstraint = ctx.activeConstraints?.find(c => {
    if (c.status !== "active" || c.kind !== "no_execute") return false;
    if (c.expiresAt && new Date(c.expiresAt) <= now) return false;
    if (c.scopeType === "global") return !c.scopeRef || c.scopeRef === action.tool;
    if (c.scopeType === "task") return c.scopeRef === task.id;
    if (c.scopeType === "project") return action.project !== undefined && (c.scopeRef === "" || c.scopeRef === action.project);
    if (c.scopeType === "topic") return action.tool !== undefined && (c.scopeRef === action.tool || c.subject === action.tool);
    return false;
  });
  if (blockedConstraint) return ask("主人已明确禁止此操作：" + blockedConstraint.subject);
  // A generic permission card carries no authenticated connector account or item ID.
  const live = ctx.grants.filter(g => !g.accountRef && !g.resourceRef && g.taskId === task.id && g.revision === task.revision &&
    (g.executor ?? null) === (task.executor ?? null) && g.expiresAt > now &&
    (g.mode !== "once" || (g.usedCount ?? 0) < 1) &&
    (g.maxUses == null || (g.usedCount ?? 0) < g.maxUses) &&
    (g.scope.branch === undefined || g.scope.branch === action.branch));
  const used = new Set<string>();
  const paths = action.paths ?? [];
  if (file && !paths.length) return ask("没有可核对的路径");
  // The default scope is the whole fixed folder (user decision 2026-12-15):
  // reading, writing and running tests inside it never ask.
  const realRoot = ctx.root ? canonicalPath(ctx.root) : null;
  const home = ctx.root ? canonicalPath(task.workspacePath ?? taskWorkspace(ctx.root, task.id)) : null;
  if (home && (!realRoot || home === realRoot || !insidePath(home, realRoot))) return ask("任务文件夹不在固定文件夹内");
  // A remembered read is never a directory grant or a generic inspection
  // grant. Re-resolve links on every call, including after a worker restart.
  if (live.some(g => "readKey" in g.scope)) {
    const read = taskRead(action);
    const match = read && live.find(g => g.kind === "action" && "readKey" in g.scope && g.scope.readKey === read.key);
    if (match) return { decision: "auto", reason: "本任务已允许相同读取", grantIds: [match.id] };
  }
  let outside = false;
  for (const { path, access } of paths) {
    const real = canonicalPath(path);
    if (!real) return ask("路径无效：" + String(path).slice(0, 200));
    if (realRoot && insidePath(real, realRoot)) {
      if (access === "write" && !action.executes) {
        const why = writeRefusal(path, real, realRoot, home);
        if (why) return ask(why);
      }
      continue;
    }
    outside = true;
    const grant = live.find(g => g.kind === "path" && "path" in g.scope && (access === "read" || g.scope.access === "write") &&
      (() => { const granted = canonicalPath((g.scope as { path: string }).path); return !!granted && insidePath(real, granted); })());
    if (!grant) return ask("超出授权范围：" + real.slice(0, 200));
    used.add(grant.id);
  }
  if (action.project !== undefined) {
    const grant = live.find(g => g.kind === "project" && "project" in g.scope && g.scope.project === action.project);
    if (!grant) return ask("项目未授权：" + action.project.slice(0, 200));
    used.add(grant.id);
  }
  // P0-2: running workspace code (a test, a build, git) is automatic only in
  // the task's own folder and inside this task's sandbox profile, which can
  // write nothing but that folder and temp, and has no network. Without the
  // sandbox it needs an action grant: one approval per task revision.
  const cwd = paths[0] ? canonicalPath(paths[0].path) : null;
  const sandboxed = !!action.sandbox && !!ctx.sandbox && canonicalPath(action.sandbox) === canonicalPath(ctx.sandbox) &&
    !!home && !!cwd && insidePath(cwd, home) && !outside;
  if (action.sandbox && !sandboxed) return ask("沙箱配置不是这个任务的，或不在任务文件夹里运行");
  if (sandboxed) return { decision: "auto", reason: "在任务沙箱内", grantIds: [...used] };
  if (action.executes || (!paths.length && action.project === undefined)) {
    const grant = live.find(g => g.kind === "action" && "action" in g.scope && g.scope.action === action.kind && !("readKey" in g.scope));
    if (!grant) return ask(!action.executes ? "这类操作未授权"
      : ctx.sandbox ? `请在任务沙箱里运行：sandbox-exec -f ${ctx.sandbox} <命令>；否则需要先授权`
      : "这台电脑没有可用的沙箱，运行工作区里的代码需要先授权（每个任务一次）");
    used.add(grant.id);
  }
  return { decision: "auto", reason: used.size ? "在已确认的授权范围内" : "在任务文件夹内", grantIds: [...used] };
}

const SERVER_DIRS = new Set([".moni-samples"]);
// Folders right under the fixed folder that module and package lookups from any task reach.
const SHARED_TOP = new Set(["node_modules", ".npmrc", ".pnpmfile.cjs", ".yarnrc.yml", "__pycache__", ".venv"]);
/**
 * Why a write inside the fixed folder still asks: another task's folder (or
 * another trial's), a path that passes through a symbolic link (it could be
 * swapped after this check), or a file with more than one hard link.
 */
const SENSITIVE_WRITE = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519)[^/]*|\.npmrc|\.netrc|\.github\/workflows\/[^/]+|\.gitlab-ci\.yml|\.husky\/[^/]+|\.pre-commit-config\.yaml)$/i;
function writeRefusal(raw: string, real: string, realRoot: string, home: string | null): string | undefined {
  const rel = real.slice(realRoot.length + 1).split(sep);
  if ((TASK_ID.test(rel[0] ?? "") || SERVER_DIRS.has(rel[0] ?? "")) && !(home && insidePath(real, home)))
    return "不能写别的任务的文件夹：" + real.slice(0, 200);
  // R6 P1-4: the fixed folder's own top level (its package.json, node_modules, any file
  // right in it) is shared by every task: npm and node look upwards and would pick it up.
  if (!(home && insidePath(real, home)) && (rel.length === 1 || SHARED_TOP.has(rel[0] ?? "")))
    return "固定文件夹根目录是所有任务共用的，写这里需要确认：" + real.slice(0, 200);
  // Tool final audit P0-1: git runs what .git holds (hooks, config); writing there is never automatic.
  if (rel.some(seg => seg.toLowerCase() === ".git")) return "写 .git 目录（git 会执行里面的钩子和配置）需要确认：" + real.slice(0, 200);
  // Design 5 (code_write, sensitive_change): secrets and CI/hook configuration are never written without the owner.
  if (SENSITIVE_WRITE.test(rel.join("/"))) return "这是敏感改动（密钥、CI 或钩子配置），需要确认：" + real.slice(0, 200);
  // Walk the path as written up to the root: no step below the root may be a link.
  for (let p = resolve(raw.normalize("NFC")); ;) {
    const c = canonicalPath(p);
    if (!c) return "路径无效：" + real.slice(0, 200);
    if (c === realRoot || !insidePath(c, realRoot)) break;
    try { if (lstatSync(p).isSymbolicLink()) return "路径经过符号链接，需要确认：" + real.slice(0, 200); } catch { /* not created yet */ }
    const parent = dirname(p);
    if (parent === p) break;
    p = parent;
  }
  try { const info = lstatSync(real); if (info.isFile() && info.nlink > 1) return "文件有多个硬链接，需要确认：" + real.slice(0, 200); } catch { /* not created yet */ }
  return undefined;
}

// ---------------------------------------------------------------------------
// Executor permission cards -> AuthorizationAction

const READ_TOOLS = new Set(["read", "read_file", "fs_read", "view", "glob", "grep", "list", "ls", "list_directory", "file_search", "grep_search"]);
// R10 (real base, kiro-cli): kiro names its in-place edit "Replace in File" ({path, oldStr, newStr}).
const WRITE_TOOLS = new Set(["write", "write_file", "fs_write", "edit", "edit_file", "multiedit", "str_replace", "create_file", "replace_in_file"]);
const SHELL_TOOLS = new Set(["bash", "shell", "execute_bash", "run_command", "terminal"]);
const PATH_KEYS = new Set(["path", "file_path", "filepath", "filename", "file", "target_file", "dir", "directory", "dir_path", "root"]);
const PATH_LIST_KEYS = new Set(["paths", "files"]);
const CWD_KEYS = new Set(["cwd", "workdir", "working_directory", "workingdirectory"]);
// Free text written into a file or describing the call; never a location.
const CONTENT_KEYS = new Set(["content", "file_text", "text", "new_str", "old_str", "new_string", "old_string", "newstring", "oldstring", "newstr", "oldstr",
  "description", "summary", "explanation", "command"]);
// A free string elsewhere must not look like a location.
const locationLike = (v: string) => /(^|[\\/])\.\.([\\/]|$)/.test(v) || /^[~/\\]/.test(v) || /^[a-z]:[\\/]/i.test(v) || /^[a-z][\w+.-]*:\/\//i.test(v);

type Parsed = { paths: string[]; cwd?: string; command?: string; bad?: string };

function collect(value: unknown, out: Parsed, depth = 0): void {
  if (depth > 4 || out.bad) { out.bad ??= "参数层级过深"; return; }
  if (Array.isArray(value)) { for (const v of value) collect(v, out, depth + 1); return; }
  if (!value || typeof value !== "object") return;
  for (const [rawKey, v] of Object.entries(value)) {
    const key = rawKey.toLowerCase();
    if (PATH_KEYS.has(key)) { if (typeof v === "string") out.paths.push(v); else if (v != null) out.bad = "路径参数无效"; continue; }
    if (PATH_LIST_KEYS.has(key)) {
      if (Array.isArray(v) && v.every(x => typeof x === "string")) out.paths.push(...v as string[]); else out.bad = "路径参数无效";
      continue;
    }
    if (CWD_KEYS.has(key)) { if (typeof v === "string") out.cwd = v; else out.bad = "工作目录无效"; continue; }
    if (key === "command") { if (typeof v === "string") out.command = v; else out.bad = "命令无效"; continue; }
    if (CONTENT_KEYS.has(key) || typeof v === "number" || typeof v === "boolean" || v === null) continue;
    if (typeof v === "string") { if (locationLike(v)) out.bad = "参数里有额外的路径：" + rawKey; continue; }
    collect(v, out, depth + 1); // e.g. fs_read {operations:[{mode,path}]}, MultiEdit {edits:[…]}
  }
}

const absolute = (p: string, cwd?: string) => isAbsolute(p) ? p : cwd && isAbsolute(cwd) && !/^~/.test(p) ? join(cwd, p) : null;

// Read-only commands are inspection. Test and build commands run workspace
// code; git merge/push and publishing are per-use actions.
const SHELL_META = /[;&|`$<>(){}[\]*?!~\\'"#\n\r\t\0]/;
// git options that come before the subcommand, with the ones that take a separate value.
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
/** The git subcommand after any global options (`git -C x -c k=v merge` -> merge), or undefined when it is not git. */
export function gitSubcommand(words: string[]): string | undefined {
  if (words[0] !== "git") return;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (GIT_VALUE_OPTIONS.has(w)) { i++; continue; }
    if (w.startsWith("-")) continue;
    return w;
  }
}
const SANDBOX_PREFIX = /^(?:\/usr\/bin\/)?sandbox-exec +-f +(\/\S+) +/;
/**
 * Retest P0-B / P1-C / P2-C: `sort --compress-program x`, `sort -o<path>` and `sort -T <dir>` passed as read-only.
 * A read-only look runs automatically only with options from its own table: `flags` are single letters without a
 * value (they may be combined, -la); `valued` letters take one value, attached or next, which must match `value`
 * and is never a path; `long` options are taken as written (no =value). Any other option asks. sort is not here
 * (its -o, -T and --compress-program write or run). shortcut: GNU long forms (--lines=5) ask; add them per command.
 */
const NUM = /^\d{1,9}$/, WORDISH = /^[^/]{1,40}$/;
// `count`: the old -50 form of -n 50 (head, tail).
const INSPECT_OPTIONS: Record<string, { flags: string; valued?: Record<string, RegExp>; long?: string[]; count?: true }> = {
  ls: { flags: "1aAdFhilnrRsStG" }, pwd: { flags: "LP" }, cat: { flags: "bensuvtAET" },
  head: { flags: "qv", valued: { n: NUM, c: NUM }, count: true }, tail: { flags: "qr", valued: { n: NUM, c: NUM }, count: true },
  wc: { flags: "clmwL" }, od: { flags: "bcdosxv", valued: { A: /^[doxn]$/, t: /^[a-z0-9]{1,8}$/, N: NUM, j: NUM } },
  hexdump: { flags: "bcCdovx", valued: { n: NUM, s: NUM } }, stat: { flags: "Lnrsx" },
  // Retest P2-N15: no -r/-R here. GNU grep's recursive flags follow symlinks (BSD grep does not), so on Linux an
  // auto-allowed `grep -R x .` could read outside the task folder through a link. A non-recursive grep still auto-runs;
  // a recursive one just asks once more, losing no capability.
  grep: { flags: "cEFhHiIlLnoqsvwxZ", valued: { m: NUM, A: NUM, B: NUM, C: NUM, e: WORDISH }, long: ["--color=never"] },
  cut: { flags: "ns", valued: { b: /^[\d,-]{1,40}$/, c: /^[\d,-]{1,40}$/, f: /^[\d,-]{1,40}$/, d: /^.$/ } },
  diff: { flags: "abBiNqrsuw", valued: { U: NUM } }, cmp: { flags: "ls" },
  nl: { flags: "", valued: { b: /^[atn]$/, n: /^(ln|rn|rz)$/, w: NUM, s: WORDISH } },
  md5: { flags: "qr" }, shasum: { flags: "bct", valued: { a: /^(1|224|256|384|512)$/ } }, sha256sum: { flags: "bct" },
};
/** The operands (files) of an allowed read-only look, or undefined when any option is not in its table. */
export function inspectOperands(command: string, args: string[]): string[] | undefined {
  const table = INSPECT_OPTIONS[command];
  if (!table) return;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w === "--") { out.push(...args.slice(i + 1)); break; }
    if (!w.startsWith("-") || w === "-") { if (w !== "-") out.push(w); continue; }
    if (w.startsWith("--")) { if (!table.long?.includes(w)) return; continue; }
    if (table.count && /^-\d{1,9}$/.test(w)) continue;
    for (let j = 1; j < w.length; j++) {
      const c = w[j]!;
      const want = table.valued?.[c];
      if (want) {
        const value = j + 1 < w.length ? w.slice(j + 1) : args[++i];
        if (value === undefined || !want.test(value)) return;
        break;
      }
      if (!table.flags.includes(c)) return;
    }
  }
  return out;
}
function shellAction(command: string, cwd: string | undefined): Omit<AuthorizationAction, "tool" | "input"> | null {
  if (SHELL_META.test(command) || command.length > 1000) return null;
  // P0-2: `sandbox-exec -f <profile> <command>` runs the command in the task's sandbox.
  const wrapped = SANDBOX_PREFIX.exec(command.trim());
  const words = command.trim().slice(wrapped ? wrapped[0].length : 0).split(/ +/);
  const [a = "", b = ""] = words;
  const two = a + " " + b;
  let kind: string; let executes = false; let skip = 1; let access: PathAccess = "read";
  // R6 P2-13: `git -C x merge`, `git -c k=v push` and any gh call (gh api .../merges) are code merges too.
  if (a === "gh" || ["merge", "push", "rebase", "pull", "am", "cherry-pick"].includes(gitSubcommand(words) ?? "")) return { kind: "code.merge" };
  if (a === "git" && gitSubcommand(words) !== b) return null; // global options before a read-only subcommand: ask
  if (["npm publish", "pnpm publish", "yarn publish", "cargo publish"].includes(two)) return { kind: "production.release" };
  // git runs programs named in the repository's own config (core.fsmonitor,
  // diff.external, core.pager), so even "read-only" git is only automatic inside the sandbox.
  if (["git status", "git diff", "git log", "git show"].includes(two)) { if (!wrapped) return null; kind = "inspect"; skip = 2; }
  // Tool final audit P1-10: more read-only looks. Retest P0-B: each one only with the options in its own table.
  else if (Object.hasOwn(INSPECT_OPTIONS, a)) {
    const operands = inspectOperands(a, words.slice(1));
    if (!operands) return null; // an option outside this command's table: ask
    if (!cwd || !isAbsolute(cwd)) {
      // R10 (real base, kiro-cli): no cwd. A look whose every argument is a flag cluster or an absolute path
      // reads only those paths wherever it runs; any bare token (a relative name, an option's value) asks.
      const abs: { path: string; access: PathAccess }[] = [];
      for (const word of words.slice(1)) {
        if (/^-[A-Za-z]+$/.test(word)) continue;
        if (!isAbsolute(word) || /(^|\/)\.\.(\/|$)/.test(word)) return null;
        abs.push({ path: word, access: "read" });
      }
      return abs.length ? { kind: "inspect", paths: abs, executes: false, ...(wrapped ? { sandbox: wrapped[1]! } : {}) } : null;
    }
    const paths: { path: string; access: PathAccess }[] = [{ path: cwd, access: "read" }];
    for (const word of operands) {
      if (/(^|\/)\.\.(\/|$)/.test(word)) return null;
      // Every operand of an inspection is a file it may read (a bare name can be a link).
      const p = absolute(word, cwd);
      if (!p) return null;
      paths.push({ path: p, access: "read" });
    }
    return { kind: "inspect", paths, executes: false, ...(wrapped ? { sandbox: wrapped[1]! } : {}) };
  }
  else if (["npm test", "pnpm test", "yarn test", "go test", "cargo test", "make test"].includes(two) || a === "pytest" ||
    ((a === "python" || a === "python3") && b === "-m" && words[2] === "pytest") || (a === "npx" && b === "vitest") ||
    (a === "node" && b === "--test")) { kind = "test"; executes = true; access = "write"; }
  else if (["npm run", "pnpm run", "yarn run", "go build", "go vet", "cargo build"].includes(two) || (a === "npx" && b === "tsc") || a === "make") {
    kind = "develop"; executes = true; access = "write";
  // R10 (real base): a sub-Bot checks its own work with a script it wrote (`node check.mjs`, `node --check app.js`).
  // That runs workspace code, so like a test it is automatic only inside the task's sandbox (wrapped is checked by evaluate).
  } else if (wrapped && ["node", "python3", "python"].includes(a) && !!b && (!b.startsWith("-") || (a === "node" && b === "--check"))) {
    kind = "test"; executes = true; access = "write";
  } else return null;
  // Where it runs must be known, never assumed. R10 (real base, kiro-cli): kiro's run_command carries no cwd,
  // and its first look is `ls -la <task folder>`. A look whose every argument is an option or an absolute
  // path reads only those paths wherever it runs, so it is checked on them alone.
  const noCwd = !cwd || !isAbsolute(cwd);
  if (noCwd && (kind !== "inspect" || !words.slice(skip).some(w => isAbsolute(w)))) return null;
  const paths: { path: string; access: PathAccess }[] = noCwd ? [] : [{ path: cwd!, access }];
  for (const word of words.slice(skip)) {
    if (noCwd && /^-[A-Za-z]+$/.test(word)) continue; // a flag cluster such as -la names no file

    // Inspection must stay read-only: no option may name an output file.
    if (kind === "inspect" && word.startsWith("-") && (word.includes("=") || /^(-o|--output)$/.test(word))) return null;
    // --opt=value, and a short option with its value attached (make -C/elsewhere, -f./x).
    const value = word.startsWith("--") ? word.split("=").slice(1).join("=")
      : word.startsWith("-") ? (word.includes("=") ? word.split("=").slice(1).join("=") : word.slice(2)) : word;
    if (!value) continue;
    if (/(^|\/)\.\.(\/|$)/.test(value)) return null;
    // Every argument of an inspection is a file it may read (a bare name can be a link).
    if (kind === "inspect" || value.includes("/") || value.startsWith(".")) {
      const p = absolute(value, cwd);
      if (!p) return null;
      paths.push({ path: p, access: executes ? "write" : "read" });
    }
  }
  return { kind, paths, executes, ...(wrapped ? { sandbox: wrapped[1]! } : {}) };
}

/**
 * R5 merge (real base, kiro-cli): coding engines look before they write with
 * one chained line, e.g. `cd <task folder> && ls -la && cat -A in.csv | head -50`.
 * Such a line is an inspection when it only joins `cd <dir>` and read-only
 * commands with `&&` or `|`: each part is checked alone (no other shell syntax),
 * `cd` moves the folder the later parts read, and every folder and file is a
 * read path. Anything else (`||`, `;`, a test or build, git, a sandbox wrapper)
 * is not handled here and asks as before.
 */
function chainedInspection(command: string, cwd: string | undefined): Omit<AuthorizationAction, "tool" | "input"> | null {
  if (!/&&|\|/.test(command) || /\|\|/.test(command) || command.length > 1000) return null;
  let dir = cwd;
  const paths: { path: string; access: PathAccess }[] = [];
  for (const part of command.split(/&&|\|/).map(s => s.trim())) {
    if (!part) return null;
    const cd = /^cd +(\S+)$/.exec(part);
    if (cd) {
      const target = cd[1]!;
      if (SHELL_META.test(target) || /(^|\/)\.\.(\/|$)/.test(target)) return null;
      const next = absolute(target, dir);
      if (!next) return null;
      dir = next;
      paths.push({ path: dir, access: "read" });
      continue;
    }
    const one = shellAction(part, dir);
    if (!one || one.kind !== "inspect" || one.sandbox || !one.paths) return null;
    paths.push(...one.paths);
  }
  return paths.length ? { kind: "inspect", paths, executes: false } : null;
}

/** R7 (real base): the executor cuts a long tool input and ends it with this line. */
export const PREVIEW_CUT = "\n[… preview shortened]";
// R10: kiro's "Replace in File" puts oldStr right after the path.
const PREVIEW_WRITE = /^\{\s*"(?:path|file_path)"\s*:\s*("(?:[^"\\\n]|\\.)*")\s*,\s*"(?:text|content|file_text|oldStr|old_str)"\s*:\s*"/;
/**
 * R7 (real base, kiro-cli): a long file write's input is cut ("{"path": "...", "text": "<!DOCTYPE …"
 * + PREVIEW_CUT), so it is not JSON and the write always asked, and kiro's later "Review changes" card had
 * no path at all. The path comes first and is whole; the cut falls inside the content. Returns that
 * absolute path, or undefined for anything else (another first key, a cut path, a relative path).
 * shortcut: keys after the cut content are not seen; a write tool writes only to its path.
 */
export function previewWritePath(input: unknown): string | undefined {
  if (typeof input !== "string" || !input.endsWith(PREVIEW_CUT)) return;
  const m = PREVIEW_WRITE.exec(input);
  if (!m) return;
  try { const p = JSON.parse(m[1]!) as string; return isAbsolute(p) && !/[\0\r\n]/.test(p) ? p : undefined; } catch { return; }
}

// Some engines put the complete shell invocation in the tool name. Treat it
// as transport only when both copies agree and there are no other arguments.
// Do not unquote general shell syntax or infer a working directory.
function engineCommand(tool: string, args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  const input = args as Record<string, unknown>;
  if (input.command !== tool || typeof input.cwd !== "string" || !isAbsolute(input.cwd) ||
      Object.keys(input).some(k => k !== "command" && k !== "cwd")) return;
  const inner = /^\/bin\/(?:zsh|bash|sh) -(?:lc|c) '([^'\r\n]+)'$/u.exec(tool)?.[1];
  if (!inner || SHELL_META.test(inner)) return;
  const parsed = shellAction(inner, input.cwd);
  // Unwrapped scripts/builds still need a real decision. The normal evaluator
  // verifies paths and the exact task sandbox, including the working directory.
  if (parsed?.sandbox || parsed?.kind === "inspect" || (parsed && alwaysConfirm(parsed.kind))) return parsed;
}

/** Classify from the tool and full input. Unrecognised requests stay manual. */
export function permissionAction(tool: string, input: string): AuthorizationAction {
  // Engines name the same tool differently: "write_file", "Write File" (kiro-cli), "write-file".
  const name = tool.toLowerCase().replace(/^remote\//, "").trim().replace(/[\s-]+/g, "_");
  const base = { tool, input };
  const unknown = { ...base, kind: "tool.permission" };
  if (input.endsWith(PREVIEW_CUT)) {
    const path = WRITE_TOOLS.has(name) ? previewWritePath(input) : undefined;
    return path ? { ...base, kind: "file.write", paths: [{ path, access: "write" }] } : unknown;
  }
  let args: unknown;
  try { args = JSON.parse(input); } catch { args = undefined; }
  const engine = engineCommand(tool, args);
  if (engine) return { ...base, ...engine };
  const parsed: Parsed = { paths: [] };
  if (args && typeof args === "object" && !Array.isArray(args)) collect(args, parsed);
  else if (READ_TOOLS.has(name) || WRITE_TOOLS.has(name)) parsed.paths.push(input);
  else if (SHELL_TOOLS.has(name)) parsed.command = input;
  if (parsed.bad) return unknown;
  if (SHELL_TOOLS.has(name)) {
    const shell = parsed.command && !parsed.paths.length ? chainedInspection(parsed.command, parsed.cwd) ?? shellAction(parsed.command, parsed.cwd) : null;
    return shell ? { ...base, ...shell } : unknown;
  }
  const access: PathAccess | undefined = READ_TOOLS.has(name) ? "read" : WRITE_TOOLS.has(name) ? "write" : undefined;
  // Kiro's fs_write names its mode in "command" (create, str_replace, append); anything longer is not a mode.
  if (!access || !parsed.paths.length || (parsed.command !== undefined && !/^[a-z_]{1,20}$/.test(parsed.command))) return unknown;
  const paths: { path: string; access: PathAccess }[] = [];
  for (const raw of parsed.paths) {
    const p = absolute(raw, parsed.cwd);
    if (!p) return unknown;
    paths.push({ path: p, access });
  }
  if (parsed.cwd) paths.push({ path: parsed.cwd, access: "read" });
  return { ...base, kind: access === "read" ? "file.read" : "file.write", paths };
}

// Permission input is a wire value, not a caption. Only normalize lossless
// JSON. Keep array order and all values, including the working directory.
export function operationKey(card: { tool: string; input: string }): string {
  let args: unknown = card.input;
  try {
    const parsed = JSON.parse(card.input);
    if (parsed && typeof parsed === "object" && (JSON.stringify(parsed) === card.input ||
        JSON.stringify(parsed, null, 2) === card.input)) args = parsed;
    return requestDigest(["operation", card.tool, args]);
  } catch { return cardContentDigest(card); }
}

// Only a server-classified local read with fully known operands is eligible.
// A gateway call has its own live token and scoped grant checks. A sandbox
// mismatch, arbitrary execution, writes and held cards stay single-use.
function taskRead(action: AuthorizationAction) {
  const { kind, tool, input, paths } = action;
  if ((kind !== "file.read" && kind !== "inspect") || !tool || !input || action.executes || action.sandbox ||
      action.project !== undefined || action.branch !== undefined || /^remote\//i.test(tool) ||
      !paths?.length || paths.some(p => p.access !== "read")) return;
  const targets = paths.map(p => canonicalPath(p.path));
  if (!targets.every(t => t !== null)) return;
  const key = requestDigest(["task-read-v1", kind, operationKey({ tool, input }), targets.slice().sort()]);
  return { key, targets, hours: GRANT_TTL_MS.default / 3_600_000 };
}

export function taskReadOffer(card: ChatAction) {
  if (card.kind === "permission" && card.canAllow && !card.singleUse)
    return taskRead(permissionAction(card.tool, card.input));
}

// This classification may only decline an optional read. It is never evidence to allow it.
export function optionalTaskRead(card: ChatAction) {
  if (card.kind !== "permission" || !card.canAllow || card.singleUse) return false;
  const def = entry(card.tool.replace(/^remote\//, ""));
  if (def) return def.kind === "tool" && def.roles.includes("sub") && def.risk === "read" && def.effect === "none" && !def.confirm;
  // A read-only inspection inside a sandbox can be skipped even though
  // the wrapper makes it ineligible for a reusable read grant.
  const action = permissionAction(card.tool, card.input);
  return !!taskRead(action) || (action.kind === "inspect" && !!action.sandbox && !action.executes &&
    !!action.paths?.length && action.paths.every(p => p.access === "read"));
}

export async function existingAccessOnly(tx: StoreTransaction, taskId: string, revision?: number) {
  return !!(await tx.query(`SELECT 1 FROM monitor_tasks t JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=t.revision
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4
      AND ($5::int IS NULL OR t.revision=$5) AND r.existing_access_only`, [...owner(tx), taskId, revision ?? null])).rowCount;
}

// ---------------------------------------------------------------------------
// Confirmations

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";

export const CONFIRMATION_CATEGORY: Record<string, TaskConfirmationCategory> = {
  "tool.permission": "permission", question: "question", "scope.expand": "expand_scope",
  "alert.criteria.change": "alert_rule", "alert.recipient.change": "alert_recipient",
  "code.merge": "code_merge", "production.release": "prod_release", "bot.tools.widen": "expand_scope",
};

/** One short line naming what an executor card would touch. */
export function cardTarget(action: ChatAction): string {
  if (action.kind === "question") return action.title.slice(0, 200);
  const parsed = permissionAction(action.tool, action.input);
  // The resolved location, so a link that leads outside shows where it really goes.
  const what = parsed.paths?.length ? parsed.paths.map(p => canonicalPath(p.path) ?? p.path).join("、") : action.input;
  return (action.tool + "：" + what).slice(0, 200);
}

export interface ConfirmationTarget {
  taskId: string;
  revision: number;
  action: string;
  actionDigest: string;
  targetDigest: string;
}

// Standalone approvals don't transition the task. Publish both opening and
// answering through the same per-member change cursor as executor decisions.
async function publishConfirmationChange(tx: StoreTransaction, taskId: string, revision: number) {
  await tx.query(`UPDATE monitor_tasks SET updated_at=clock_timestamp() WHERE ${scoped} AND id=$4 AND revision=$5`,
    [...owner(tx), taskId, revision]);
}

/**
 * Open (or return the already open) confirmation for one action on one task
 * revision. An open one that has expired is closed as EXPIRED first, so the
 * owner is asked again with a fresh card and the old answer can never apply.
 */
export async function requestConfirmation(tx: StoreTransaction, input: ConfirmationTarget & { ttlMs: number; request?: object; contentDigest?: string }): Promise<string> {
  const ttl = Math.max(1_000, Math.min(86_400_000, Math.trunc(input.ttlMs)));
  await tx.query(`UPDATE monitor_confirmations SET state='EXPIRED' WHERE ${scoped} AND task_id=$4 AND task_revision=$5
      AND action_digest=$6 AND target_digest=$7 AND state IN ('PENDING','APPROVED') AND expires_at<=clock_timestamp()`,
    [...owner(tx), input.taskId, input.revision, input.actionDigest, input.targetDigest]);
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO monitor_confirmations
       (organization_id,project_id,user_id,id,task_id,task_revision,action,action_digest,target_digest,expires_at,request,content_digest)
     SELECT $1,$2,$3,$4,t.id,$6,$7,$8,$9,clock_timestamp()+make_interval(secs=>$10::double precision/1000),$11::jsonb,$12
       FROM monitor_tasks t WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$5 AND t.revision=$6
     ON CONFLICT (task_id,task_revision,action_digest,target_digest) WHERE state IN ('PENDING','APPROVED') DO NOTHING
     RETURNING id`,
    [...owner(tx), randomUUID(), input.taskId, input.revision, input.action, input.actionDigest, input.targetDigest, ttl,
      input.request ? JSON.stringify(input.request) : null, input.contentDigest ?? null]);
  if (inserted.rows[0]) {
    if (input.request) await publishConfirmationChange(tx, input.taskId, input.revision);
    return inserted.rows[0].id;
  }
  const open = await tx.query<{ id: string }>(
    `SELECT id FROM monitor_confirmations WHERE ${scoped}
       AND task_id=$4 AND task_revision=$5 AND action_digest=$6 AND target_digest=$7 AND state IN ('PENDING','APPROVED')`,
    [...owner(tx), input.taskId, input.revision, input.actionDigest, input.targetDigest]);
  if (!open.rows[0]) throw Object.assign(new Error("任务版本已变化，无法请求确认。"), { statusCode: 409 });
  return open.rows[0].id;
}

/** Record the owner's answer once. Expired or already decided confirmations cannot change. */
export async function answerConfirmation(tx: StoreTransaction, id: string, approve: boolean): Promise<boolean> {
  const result = await tx.query(
    `UPDATE monitor_confirmations SET state=CASE WHEN $5 THEN 'APPROVED' ELSE 'DENIED' END, decided_at=clock_timestamp()
      WHERE ${scoped} AND id=$4 AND state='PENDING' AND expires_at>clock_timestamp()`,
    [...owner(tx), id, approve]);
  return result.rowCount === 1;
}

/**
 * Use an approval exactly once, only for the same task revision, action and
 * target, before it expires. A new revision, another target, a replay, a
 * denial or an expiry all return false.
 */
export async function consumeConfirmation(tx: StoreTransaction, input: ConfirmationTarget): Promise<boolean> {
  const result = await tx.query(
    `UPDATE monitor_confirmations c SET state='CONSUMED', consumed_at=clock_timestamp()
       FROM monitor_tasks t
      WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3
        AND t.organization_id=c.organization_id AND t.project_id=c.project_id AND t.user_id=c.user_id AND t.id=c.task_id
        AND c.task_id=$4 AND c.task_revision=$5 AND t.revision=$5 AND c.action=$6 AND c.action_digest=$7 AND c.target_digest=$8
        AND c.state='APPROVED' AND c.expires_at>clock_timestamp()`,
    [...owner(tx), input.taskId, input.revision, input.action, input.actionDigest, input.targetDigest]);
  return result.rowCount === 1;
}

/** Void the open executor-card confirmations of a task, except the one still on screen. */
export async function voidCardConfirmations(tx: StoreTransaction, taskId: string, keepActionDigest: string | null, reason: string) {
  await tx.query(`UPDATE monitor_confirmations SET state='REVOKED',decided_at=clock_timestamp(),void_reason=$6
    WHERE ${scoped} AND task_id=$4 AND action IN ('tool.permission','question') AND state='PENDING'
      AND action_digest IS DISTINCT FROM $5`, [...owner(tx), taskId, keepActionDigest, reason]);
}

// ---------------------------------------------------------------------------
// Grants and per-use confirmations requested by the server

interface TaskBinding { id: string; revision: number; executor: string | null; workspace_path: string | null }
async function lockTask(tx: StoreTransaction, taskId: string): Promise<TaskBinding> {
  const task = (await tx.query<TaskBinding>(`SELECT id,revision,monitor_task_executor(managed_bot_id,managed_version,bot_id) AS executor,workspace_path
    FROM monitor_tasks WHERE ${scoped} AND id=$4 FOR UPDATE`, [...owner(tx), taskId])).rows[0];
  if (!task) reject(404, "任务不存在或不可见。");
  return task;
}
function reject(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}

const GRANT_TTL_MS = { min: 60_000, default: 8 * 3_600_000, max: 7 * 86_400_000 };
const REQUEST_TTL_MS = 30 * 60_000;
const BRANCH = /^[\w./-]{1,200}$/;

/** Validate and normalise what a grant would cover. Throws 400 on anything unsafe. */
export function normalizeGrantScope(kind: unknown, raw: unknown): GrantScope {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) reject(400, "授权范围无效。");
  const s = raw as Record<string, unknown>;
  const allowed = kind === "path" ? ["path", "access", "branch"] : kind === "project" ? ["project", "branch"] : kind === "action" ? ["action", "branch", "sources"] : null;
  if (!allowed) reject(400, "授权类别无效。");
  if (Object.keys(s).some(k => !allowed.includes(k))) reject(400, "授权范围有不支持的字段。");
  const branch = s.branch === undefined ? {} : typeof s.branch === "string" && BRANCH.test(s.branch) && !s.branch.includes("..")
    ? { branch: s.branch } : reject(400, "分支名无效。");
  if (kind === "path") {
    const path = canonicalPath(s.path);
    if (!path || path === resolve("/") || dirname(path) === path) reject(400, "路径必须是绝对路径，且不能是根目录。");
    if (s.access !== "read" && s.access !== "write") reject(400, "访问方式只能是 read 或 write。");
    return { path, access: s.access, ...branch };
  }
  if (kind === "project") {
    if (typeof s.project !== "string" || !/^[\w.:/@-]{1,200}$/.test(s.project)) reject(400, "项目标识无效。");
    return { project: s.project, ...branch };
  }
  if (typeof s.action !== "string" || alwaysConfirm(s.action) || !scopedAction(s.action))
    reject(400, "这类操作不能被授权，必须每次确认。");
  // Tool final audit P2-8: a query grant can name the data sources it covers (design 8.1); without it, every source.
  if (s.sources !== undefined && (s.action !== "query" || !Array.isArray(s.sources) || !s.sources.length || s.sources.length > 10
    || s.sources.some(x => typeof x !== "string" || !/^[\w.:/@-]{1,200}$/.test(x)))) reject(400, "数据源列表无效（只用于 query，1–10 个）。");
  return { action: s.action, ...branch, ...(s.sources ? { sources: [...new Set(s.sources as string[])].sort() } : {}) };
}

// R8 (real base): the card read "操作 test，8 小时"; say what the action does.
const ACTION_TEXT: Record<ScopedAction, string> = {
  query: "查询数据", collect: "采集数据", inspect: "巡检", retry: "重试", backfill: "补采数据", develop: "在任务文件夹里开发",
  test: "在没有沙箱隔离的情况下运行验收用的检查命令",
  "repair.result_preserving": "做不改告警结果的自动修理",
};
function grantTarget(scope: GrantScope, ttlMs: number): string {
  const hours = ttlMs < 3_600_000 ? 0 : Math.round(ttlMs / 360_000) / 10;
  const what = "path" in scope ? (scope.access === "write" ? "读写 " : "只读 ") + scope.path
    : "project" in scope ? "项目 " + scope.project : (ACTION_TEXT[scope.action as ScopedAction] ?? "操作 " + scope.action)
      + (scope.action === "query" ? (scope.sources ? "（只限数据源 " + scope.sources.join("、") + "）" : "（全部数据源）") : "");
  return what + (scope.branch ? "（分支 " + scope.branch + "）" : "") + (hours ? `，${hours} 小时` : `，${Math.round(ttlMs / 60_000)} 分钟`);
}

export interface GrantBounds {
  mode?: GrantMode;
  maxUses?: number | null;
  cadenceSeconds?: number | null;
  accountRef?: string | null;
  resourceRef?: string | null;
  purpose?: string | null;
}

export interface ConfirmationRequest {
  target?: string;
  grant?: { kind: GrantKind; scope: GrantScope; expiresInMs: number } & GrantBounds;
}

// The 200-character audit preview is part of the existing request binding.
// For display, use the actual saved scope without resolving the path again.
export function confirmationTarget(action: string, request: ConfirmationRequest): string {
  const grant = action === "scope.expand" && request.grant;
  if (!grant) return request.target ?? "";
  return [grantTarget(grant.scope,grant.expiresInMs),grant.mode === "once" ? "仅一次" : grant.maxUses ? `最多 ${grant.maxUses} 次` : "",
    grant.cadenceSeconds ? `至少间隔 ${grant.cadenceSeconds} 秒` : "", grant.accountRef && "账号 "+grant.accountRef,
    grant.resourceRef && "仅限 "+grant.resourceRef, grant.purpose].filter(Boolean).join(" · ");
}
const bindingDigest = (task: TaskBinding, request: object) => requestDigest([task.id, task.revision, task.executor, request]);

export interface ConfirmationRequestView {
  id: string; taskId: string; revision: number; category: TaskConfirmationCategory; target: string; expiresAt: string;
}
async function openRequest(tx: StoreTransaction, task: TaskBinding, action: string, request: Record<string, unknown>): Promise<ConfirmationRequestView> {
  const id = await requestConfirmation(tx, { taskId: task.id, revision: task.revision, action,
    actionDigest: requestDigest([action, request]), targetDigest: bindingDigest(task, request), ttlMs: REQUEST_TTL_MS,
    request: { ...request, executor: task.executor } });
  const row = (await tx.query<{ expires_at: Date }>(`SELECT expires_at FROM monitor_confirmations WHERE ${scoped} AND id=$4`, [...owner(tx), id])).rows[0]!;
  await appendAudit(tx, { action: "confirmation.requested", objectType: "task", objectId: task.id, outcome: "SUCCEEDED",
    details: { confirmationId: id, action, revision: task.revision, target: request.target } });
  return { id, taskId: task.id, revision: task.revision, category: CONFIRMATION_CATEGORY[action]!, target: String(request.target),
    expiresAt: row.expires_at.toISOString() };
}

type GrantInput = { taskId: string; kind: unknown; scope: unknown; expiresInMs?: number } & GrantBounds;
async function prepareGrant(tx: StoreTransaction, input: GrantInput) {
  const scope = normalizeGrantScope(input.kind, input.scope);
  const kind = input.kind as GrantKind;
  const ttl = input.expiresInMs ?? GRANT_TTL_MS.default;
  if (!Number.isInteger(ttl) || ttl < GRANT_TTL_MS.min || ttl > GRANT_TTL_MS.max) reject(400, "有效期需在 1 分钟到 7 天之间。");
  const mode: GrantMode = input.mode ?? "continuous";
  if (mode !== "once" && mode !== "continuous") reject(400, "授权模式只能是 once 或 continuous。");
  const maxUses = input.maxUses === undefined ? null : input.maxUses;
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses <= 0)) reject(400, "最大使用次数必须是正整数。");
  const cadenceSeconds = input.cadenceSeconds === undefined ? null : input.cadenceSeconds;
  if (cadenceSeconds !== null && (!Number.isInteger(cadenceSeconds) || cadenceSeconds <= 0)) reject(400, "执行频率必须是正整数秒。");
  const accountRef = input.accountRef === undefined ? null : input.accountRef;
  if (accountRef !== null && (typeof accountRef !== "string" || accountRef.length > 200 || /[\0\r\n]/.test(accountRef))) reject(400, "账号标识无效。");
  const resourceRef = input.resourceRef === undefined ? null : input.resourceRef;
  if (resourceRef !== null && (typeof resourceRef !== "string" || resourceRef.length > 300 || /[\0\r\n]/.test(resourceRef))) reject(400, "资源标识无效。");
  const purpose = input.purpose === undefined ? null : input.purpose;
  if (purpose !== null && (typeof purpose !== "string" || purpose.length > 240 || /[\0\r\n]/.test(purpose))) reject(400, "授权用途无效。");
  const task = await lockTask(tx, input.taskId);
  const bounds: GrantBounds = {
    ...(mode !== "continuous" ? { mode } : {}),
    ...(maxUses !== null ? { maxUses } : {}),
    ...(cadenceSeconds !== null ? { cadenceSeconds } : {}),
    ...(accountRef !== null ? { accountRef } : {}),
    ...(resourceRef !== null ? { resourceRef } : {}),
    ...(purpose !== null ? { purpose } : {}),
  };
  const request = { category: "expand_scope", target: grantTarget(scope, ttl).slice(0, 200), grant: { kind, scope, expiresInMs: ttl, ...bounds } };
  return { task, request };
}

/** Callers that need a new confirmation must not mistake an active grant for a new card. */
export async function requestGrant(tx: StoreTransaction, input: GrantInput) {
  const result = await ensureTaskGrant(tx, input, "owner");
  if (!result.card) reject(409, "任务已有这项授权。");
  return result.card;
}

function coversScope(current: GrantScope, needed: GrantScope): boolean {
  if (isDeepStrictEqual(current, needed)) return true;
  if (current.branch !== needed.branch) return false;
  if ("path" in current && "path" in needed) {
    const granted = canonicalPath(current.path);
    return !!granted && (needed.access === "read" || current.access === "write") && insidePath(needed.path, granted);
  }
  if (!("action" in current) || !("action" in needed) ||
      current.action !== "query" || needed.action !== "query") return false;
  return !current.sources || !!needed.sources?.every(s => current.sources!.includes(s));
}

/** The Bot needs access for the current task, not a new lease on each retry.
 * Serialize with owner decisions. Never combine scopes, renew, or re-open a refusal. */
export async function ensureTaskGrant(tx: StoreTransaction, input: GrantInput, initiator: "bot" | "owner" = "bot") {
  const { task, request } = await prepareGrant(tx, input);
  const { kind, scope } = request.grant;
  const grants = await taskGrants(tx, task.id);
  const sameBounds = (g: GrantBounds) => (g.mode ?? "continuous") === (request.grant.mode ?? "continuous") &&
    (["maxUses","cadenceSeconds","accountRef","resourceRef","purpose"] as const).every(k => (g[k] ?? null) === (request.grant[k] ?? null));
  const live = grants.find(g => g.kind === kind && g.state === "active" && sameBounds(g) && coversScope(g.scope, scope));
  if (live) return { grant: live };
  // The original duration, target and purpose stay on the existing card. A
  // narrower retry may wait on it, but cannot approve it or change its scope.
  const previous = (await tx.query<{ id: string; state: string; target: string; scope: GrantScope; bounds: GrantBounds; expires_at: Date }>(`
    SELECT id,state,request->>'target' AS target,request->'grant'->'scope' AS scope,request->'grant' AS bounds,expires_at FROM monitor_confirmations
    WHERE ${scoped} AND task_id=$4 AND task_revision=$5 AND action='scope.expand'
      AND request->>'executor' IS NOT DISTINCT FROM $6 AND request->'grant'->>'kind'=$7
      AND (state='DENIED' OR (state='PENDING' AND expires_at>clock_timestamp()))
    ORDER BY created_at DESC,id DESC`, [...owner(tx), task.id, task.revision, task.executor, kind])).rows;
  const pending = previous.find(c => c.state === "PENDING" && sameBounds(c.bounds) && coversScope(c.scope, scope));
  if (pending) return { card: { id: pending.id, taskId: task.id, revision: task.revision, category: "expand_scope" as const,
    target: pending.target, expiresAt: pending.expires_at.toISOString() }, reused: true };
  if (initiator === "bot" && (previous.some(c => c.state === "DENIED" && coversScope(c.scope, scope))
    || grants.some(g => g.state === "revoked" && g.kind === kind && coversScope(g.scope, scope))))
    return { refused: true };
  const read = ("action" in scope && (scope.action === "query" || scope.action === "inspect")) ||
    ("access" in scope && scope.access === "read");
  if (initiator === "bot" && read && await existingAccessOnly(tx, task.id, task.revision)) return { restricted: true };
  return { card: await openRequest(tx, task, "scope.expand", request) };
}

/** A per-use action (merge, release, alert criteria or recipient). Each use needs its own approval. */
export async function requestActionConfirmation(tx: StoreTransaction, input: { taskId: string; action: AlwaysConfirmAction; target: string; branch?: string }) {
  if (!alwaysConfirm(input.action) || input.action === "scope.expand") reject(400, "操作类别无效。");
  const target = input.target.trim();
  if (!target || target.length > 200 || /[\0\r\n]/.test(target)) reject(400, "确认对象无效。");
  if (input.branch !== undefined && !BRANCH.test(input.branch)) reject(400, "分支名无效。");
  const task = await lockTask(tx, input.taskId);
  return openRequest(tx, task, input.action, { category: CONFIRMATION_CATEGORY[input.action], target, ...(input.branch ? { branch: input.branch } : {}) });
}

/**
 * Use one approved per-use confirmation. It only matches the same task
 * revision, executor, target and branch; a replay, another branch, a new
 * revision or a reassignment returns false.
 */
export async function consumeActionConfirmation(tx: StoreTransaction, input: { taskId: string; action: AlwaysConfirmAction; target: string; branch?: string }) {
  const task = await lockTask(tx, input.taskId);
  if (!alwaysConfirm(input.action) || input.action === "scope.expand" || input.target.trim().length > 200) return false;
  const request = { category: CONFIRMATION_CATEGORY[input.action], target: input.target.trim(), ...(input.branch ? { branch: input.branch } : {}) };
  return consumeConfirmation(tx, { taskId: task.id, revision: task.revision, action: input.action,
    actionDigest: requestDigest([input.action, request]), targetDigest: bindingDigest(task, request) });
}

/** P12: true when the owner already answered this card (in this window or another); a second answer is refused. */
export async function answeredAlready(tx: StoreTransaction, taskId: string, id: string): Promise<boolean> {
  return !!(await tx.query(`SELECT 1 FROM monitor_confirmations WHERE ${scoped} AND task_id=$4 AND id=$5
    AND state IN ('APPROVED','DENIED','CONSUMED') AND decision IS NOT NULL`, [...owner(tx), taskId, id])).rowCount;
}
export const ANSWERED_ALREADY = "这张已经答过了，不用再答。";

/** The action a confirmation is for, or undefined if it is not this task's. */
export async function confirmationAction(tx: StoreTransaction, taskId: string, id: string): Promise<string | undefined> {
  return (await tx.query<{ action: string }>(`SELECT action FROM monitor_confirmations WHERE ${scoped} AND task_id=$4 AND id=$5`,
    [...owner(tx), taskId, id])).rows[0]?.action;
}

/**
 * The owner answers a server-requested confirmation (not an executor card).
 * scope.expand + allow writes the grant and uses the confirmation up in the
 * same transaction; a per-use action is only APPROVED and is used by
 * consumeActionConfirmation. A replay, an expiry, a new revision or another
 * executor is 409 and changes nothing.
 */
export async function answerTaskConfirmation(tx: StoreTransaction, taskId: string, id: string, body: TaskConfirmationBody) {
  const task = await lockTask(tx, taskId);
  const c = (await tx.query<{ action: string; state: string; live: boolean; task_revision: number; target_digest: string;
    request: Record<string, unknown> | null }>(`SELECT action,state,expires_at>clock_timestamp() AS live,task_revision,target_digest,request
    FROM monitor_confirmations WHERE ${scoped} AND task_id=$4 AND id=$5 FOR UPDATE`, [...owner(tx), taskId, id])).rows[0];
  if (!c || !c.request || !alwaysConfirm(c.action)) reject(409, "确认不存在或不是这个任务的。");
  if (c.state !== "PENDING" || !c.live) reject(409, "确认已失效、已使用或已过期。");
  const { executor: _executor, ...request } = c.request;
  if (c.task_revision !== task.revision || c.target_digest !== bindingDigest(task, request)) reject(409, "任务已变化，确认已失效。");
  if (body.behavior === "answer") reject(409, "这张确认只能同意或拒绝。");
  const allow = body.behavior === "allow";
  let grantId: string | undefined;
  if (allow && c.action === "scope.expand") {
    const g = request.grant as { kind: GrantKind; scope: GrantScope; expiresInMs: number } & GrantBounds;
    grantId = randomUUID();
    await tx.query(`UPDATE monitor_confirmations SET state='CONSUMED',decided_at=clock_timestamp(),consumed_at=clock_timestamp(),decision=$5::jsonb
      WHERE ${scoped} AND id=$4`, [...owner(tx), id, JSON.stringify(body)]);
    await tx.query(`INSERT INTO monitor_grants
        (organization_id,project_id,user_id,id,task_id,task_revision,executor,kind,scope,source_confirmation_id,expires_at,
         mode,max_uses,cadence_seconds,account_ref,resource_ref,purpose)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,clock_timestamp()+make_interval(secs=>$11::double precision/1000),
              $12,$13,$14,$15,$16,$17)`,
      [...owner(tx), grantId, taskId, task.revision, task.executor, g.kind, JSON.stringify(g.scope), id, g.expiresInMs,
        g.mode ?? "continuous", g.maxUses ?? null, g.cadenceSeconds ?? null, g.accountRef ?? null, g.resourceRef ?? null, g.purpose ?? null]);
  } else {
    // A later revision or reassignment can set decided_at to the time of revocation.
    // Keep the original decision time with this single-use approval.
    await tx.query(`UPDATE monitor_confirmations SET state=$5,decided_at=statement_timestamp(),
      decision=$6::jsonb || jsonb_build_object('answeredAt',statement_timestamp()) WHERE ${scoped} AND id=$4`,
      [...owner(tx), id, allow ? "APPROVED" : "DENIED", JSON.stringify(body)]);
  }
  await publishConfirmationChange(tx, taskId, task.revision);
  await appendAudit(tx, { action: grantId ? "grant.created" : "confirmation.answered", objectType: "task", objectId: taskId,
    outcome: allow ? "ALLOWED" : "DENIED", authorizationRef: id,
    details: { confirmationId: id, action: c.action, revision: task.revision, behavior: body.behavior, ...(grantId ? { grantId } : {}) } });
  return { grantId };
}

export type GrantState = "active" | "revoked" | "expired" | "stale";
export interface GrantView {
  id: string; taskId: string; revision: number; kind: GrantKind; scope: GrantScope; state: GrantState; reason?: string;
  sourceConfirmationId: string; createdAt: string; expiresAt: string; revokedAt: string | null;
  mode: GrantMode; maxUses: number | null; usedCount: number; cadenceSeconds: number | null;
  accountRef: string | null; resourceRef: string | null; purpose: string | null; version: number;
}
interface GrantRow {
  id: string; task_id: string; task_revision: number; executor: string | null; kind: GrantKind; scope: GrantScope;
  source_confirmation_id: string; created_at: Date; expires_at: Date; revoked_at: Date | null; revoke_reason: string | null;
  current_revision: number; current_executor: string | null; expired: boolean;
  mode?: GrantMode; max_uses?: number | null; used_count?: number; cadence_seconds?: number | null;
  account_ref?: string | null; resource_ref?: string | null; purpose?: string | null; version?: number;
}
const GRANT_SQL = `SELECT g.*,t.revision AS current_revision,monitor_task_executor(t.managed_bot_id,t.managed_version,t.bot_id) AS current_executor,
    g.expires_at<=clock_timestamp() AS expired
  FROM monitor_grants g JOIN monitor_tasks t ON t.organization_id=g.organization_id AND t.project_id=g.project_id
    AND t.user_id=g.user_id AND t.id=g.task_id
  WHERE g.organization_id=$1 AND g.project_id=$2 AND g.user_id=$3`;

function grantView(r: GrantRow): GrantView {
  const mode: GrantMode = r.mode ?? "continuous";
  const usedCount = r.used_count ?? 0;
  const maxUses = r.max_uses ?? null;
  const exhausted = (mode === "once" && usedCount >= 1) || (maxUses !== null && usedCount >= maxUses);
  const [state, reason]: [GrantState, string?] = r.revoked_at ? ["revoked", r.revoke_reason ?? "已撤销"]
    : r.expired ? ["expired", "已过期"]
    : exhausted ? ["expired", "授权次数已用完"]
    : r.task_revision !== r.current_revision ? ["stale", "任务需求已改为第 " + r.current_revision + " 版"]
    : r.executor !== r.current_executor ? ["stale", "任务已改派给其他执行者"] : ["active"];
  return { id: r.id, taskId: r.task_id, revision: r.task_revision, kind: r.kind, scope: r.scope, state, ...(reason ? { reason } : {}),
    sourceConfirmationId: r.source_confirmation_id, createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(),
    revokedAt: r.revoked_at?.toISOString() ?? null,
    mode, maxUses, usedCount, cadenceSeconds: r.cadence_seconds ?? null,
    accountRef: r.account_ref ?? null, resourceRef: r.resource_ref ?? null, purpose: r.purpose ?? null, version: r.version ?? 1 };
}

export async function listGrants(tx: StoreTransaction, taskId?: string): Promise<{ items: GrantView[] }> {
  const rows = await tx.query<GrantRow>(GRANT_SQL + ` AND ($4::uuid IS NULL OR g.task_id=$4) ORDER BY g.created_at DESC,g.id DESC LIMIT 200`,
    [...owner(tx), taskId ?? null]);
  return { items: rows.rows.map(grantView) };
}

/** Policy checks must never depend on the 200-row history shown by listGrants. */
export async function taskGrants(tx: StoreTransaction, taskId: string): Promise<GrantView[]> {
  const rows = await tx.query<GrantRow>(GRANT_SQL + ` AND g.task_id=$4 AND g.task_revision=t.revision
    AND g.executor IS NOT DISTINCT FROM monitor_task_executor(t.managed_bot_id,t.managed_version,t.bot_id)
    AND (g.revoked_at IS NOT NULL OR g.expires_at>clock_timestamp()) ORDER BY g.created_at DESC,g.id DESC`,
    [...owner(tx), taskId]);
  return rows.rows.map(grantView);
}

/** The executor's one-call permission cannot broaden the task's data scope.
 * Check before prompting and again at the actual read, including expiry and revocation. */
export async function queryAccess(tx: StoreTransaction, taskId: string, source: unknown, objectRef?: unknown) {
  const allowed = new Set<string>();
  for (const grant of await taskGrants(tx, taskId)) {
    const scope = grant.scope;
    // data_query cannot constrain the result to a branch. Such a grant is
    // never sufficient for a source-wide read, even for a repeated call.
    if (grant.state !== "active" || grant.kind !== "action" || !("action" in scope) ||
        scope.action !== "query" || scope.branch !== undefined) continue;
    if (grant.accountRef || (grant.resourceRef && grant.resourceRef !== objectRef)) continue;
    if (!scope.sources || (typeof source === "string" && scope.sources.includes(source))) return { grantId: grant.id };
    for (const id of scope.sources) allowed.add(id);
  }
  if (!allowed.size && await existingAccessOnly(tx, taskId))
    return { refusal: "本版任务仅使用已有权限，未授权读取监控记录。请使用已有材料，无法核实时报告缺口，不要申请新权限。" };
  return { refusal: allowed.size
    ? "这项任务只授权查这些数据源：" + [...allowed].join("、") + "。请指定其中一个。"
    : "这项任务没有查数据的授权。请先由主 Bot 申请所需监控记录的只读权限。" };
}

export async function queryRefusal(tx: StoreTransaction, taskId: string, source: unknown) {
  return (await queryAccess(tx, taskId, source)).refusal;
}

/**
 * Atomically consume one use of a grant, enforcing mode ('once' allows at most 1 use)
 * and max_uses bounds for continuous grants.
 */
export async function consumeGrantUse(tx: StoreTransaction, grantId: string): Promise<
  { consumed: true; grantId: string; mode: GrantMode; usedCount: number; maxUses: number | null; version: number } | { consumed: false }
> {
  const updated = (await tx.query<{ id: string; task_id: string; mode: GrantMode; used_count: number; max_uses: number | null; version: number }>(
    `UPDATE monitor_grants
        SET used_count = used_count + 1, version = version + 1, last_used_at=clock_timestamp()
      WHERE ${scoped} AND id = $4
        AND revoked_at IS NULL AND expires_at > clock_timestamp()
        AND (last_used_at IS NULL OR cadence_seconds IS NULL OR last_used_at + cadence_seconds * interval '1 second' <= clock_timestamp())
        AND EXISTS (SELECT 1 FROM monitor_tasks t WHERE t.id=monitor_grants.task_id AND t.organization_id=$1
          AND t.project_id=$2 AND t.user_id=$3 AND t.revision=monitor_grants.task_revision
          AND t.status IN ('QUEUED','RUNNING','NEEDS_CONFIRM')
          AND monitor_grants.executor IS NOT DISTINCT FROM monitor_task_executor(t.managed_bot_id,t.managed_version,t.bot_id))
        AND ((mode = 'once' AND used_count < 1) OR (mode = 'continuous' AND (max_uses IS NULL OR used_count < max_uses)))
      RETURNING id, task_id, mode, used_count, max_uses, version`,
    [...owner(tx), grantId],
  )).rows[0];
  if (!updated) return { consumed: false };
  await appendAudit(tx, {
    action: "grant.used",
    objectType: "task",
    objectId: updated.task_id,
    outcome: "ALLOWED",
    authorizationRef: updated.id,
    details: { grantId: updated.id, mode: updated.mode, usedCount: updated.used_count, maxUses: updated.max_uses, version: updated.version },
  });
  return { consumed: true, grantId: updated.id, mode: updated.mode, usedCount: updated.used_count, maxUses: updated.max_uses, version: updated.version };
}

/** Revoke a grant (idempotent) and void the task's open confirmations with it. */
export async function revokeGrant(tx: StoreTransaction, id: string, reason = "授权已撤销"): Promise<GrantView> {
  const text = reason.trim().slice(0, 200) || "授权已撤销";
  const revoked = await tx.query<{ task_id: string }>(`UPDATE monitor_grants SET revoked_at=clock_timestamp(),revoke_reason=$5,version=version+1
    WHERE ${scoped} AND id=$4 AND revoked_at IS NULL RETURNING task_id`, [...owner(tx), id, text]);
  if (revoked.rows[0]) {
    await tx.query(`UPDATE monitor_confirmations SET state='REVOKED',decided_at=clock_timestamp(),void_reason=$5
      WHERE ${scoped} AND task_id=$4 AND state IN ('PENDING','APPROVED')`, [...owner(tx), revoked.rows[0].task_id, text]);
    await appendAudit(tx, { action: "grant.revoked", objectType: "task", objectId: revoked.rows[0].task_id, outcome: "SUCCEEDED",
      authorizationRef: id, details: { grantId: id, reason: text } });
  }
  const row = (await tx.query<GrantRow>(GRANT_SQL + " AND g.id=$4", [...owner(tx), id])).rows[0];
  if (!row) reject(404, "授权不存在或不可见。");
  return grantView(row);
}

/**
 * Atomically revoke a grant, bump its version, void open confirmations, revoke task keys via gateway.ts,
 * and cancel any queued jobs for that task/grant so queued actions never launch after revocation.
 */
export async function revokeGrantAndCancelQueued(
  tx: StoreTransaction,
  scope: StoreScope,
  grantId: string,
  reason = "授权已撤销",
): Promise<{ grant: GrantView; revokedKeys: number; cancelledJobs: number }> {
  const keys = [scope.organizationId, scope.projectId, scope.userId] as const;
  const text = reason.trim().slice(0, 200) || "授权已撤销";
  const revoked = await tx.query<{ task_id: string; version: number }>(
    `UPDATE monitor_grants SET revoked_at=clock_timestamp(), revoke_reason=$5, version=version+1
      WHERE ${scoped} AND id=$4 AND revoked_at IS NULL
      RETURNING task_id, version`,
    [...keys, grantId, text],
  );
  const row = (await tx.query<GrantRow>(GRANT_SQL + " AND g.id=$4", [...keys, grantId])).rows[0];
  if (!row) reject(404, "授权不存在或不可见。");
  const taskId = row.task_id;
  if (!revoked.rowCount || row.task_revision !== row.current_revision || row.executor !== row.current_executor)
    return {grant:grantView(row),revokedKeys:0,cancelledJobs:0};

  await tx.query(
    `UPDATE monitor_confirmations SET state='REVOKED', decided_at=clock_timestamp(), void_reason=$5
      WHERE ${scoped} AND task_id=$4 AND state IN ('PENDING','APPROVED')`,
    [...keys, taskId, text],
  );

  const revokedKeys = await revokeTaskKeys(tx, taskId, "grant_revoked");

  const cancelled = await tx.query(
    `UPDATE jobs
        SET status='FAILED', version=version+1, updated_at=now(),
            last_error=jsonb_build_object('code', 'GRANT_REVOKED', 'reason', $5::text)
      WHERE organization_id=$1 AND project_id=$2 AND status='QUEUED'
        AND (aggregate_id=$4::uuid OR payload->>'taskId'=$4::text)
        AND payload->>'grantId'=$6::text
        AND (payload->>'userId' IS NULL OR payload->>'userId'=$3)`,
    [...keys, taskId, text, grantId],
  );
  const cancelledJobs = cancelled.rowCount ?? 0;

  if (revoked.rows[0] || revokedKeys > 0 || cancelledJobs > 0) {
    await appendAudit(tx, {
      action: "grant.revoked",
      objectType: "task",
      objectId: taskId,
      outcome: "SUCCEEDED",
      authorizationRef: grantId,
      details: { grantId, reason: text, version: row.version ?? 1, revokedKeys, cancelledJobs },
    });
  }

  return { grant: grantView(row), revokedKeys, cancelledJobs };
}

/** Only an acknowledged, explicitly task-scoped choice can create this
 * grant. A cancelled or reassigned task cannot acquire it from a late reply.
 * The executor itself still gets a one-call decision, never "always". */
export async function rememberTaskRead(tx: StoreTransaction, taskId: string, id: string, read: NonNullable<ReturnType<typeof taskRead>>,
  binding: { revision: number; executor: string }) {
  const task = await lockTask(tx, taskId);
  if (task.revision !== binding.revision || task.executor !== binding.executor) return;
  const grantId = randomUUID();
  const scope: GrantScope = { action: "inspect", readKey: read.key, target: read.targets.join("、") };
  const saved = await tx.query(`INSERT INTO monitor_grants
    (organization_id,project_id,user_id,id,task_id,task_revision,executor,kind,scope,source_confirmation_id,expires_at)
    SELECT $1,$2,$3,$5,$4,$6,$7,'action',$8::jsonb,id,clock_timestamp()+make_interval(secs=>$9::double precision/1000)
    FROM monitor_confirmations WHERE ${scoped} AND task_id=$4 AND task_revision=$6 AND id=$10
      AND state='CONSUMED' AND action='tool.permission' AND decision->>'behavior'='allow'
      AND decision->>'outcome'='allowed-once' AND decision->>'readKey'=$11
    ON CONFLICT (source_confirmation_id) DO NOTHING`,
    [...owner(tx), taskId, grantId, task.revision, task.executor, JSON.stringify(scope), GRANT_TTL_MS.default, id, read.key]);
  if (saved.rowCount) await appendAudit(tx, { action: "grant.created", objectType: "task", objectId: taskId, outcome: "ALLOWED",
    authorizationRef: id, details: { grantId, revision: task.revision, kind: "exact-read" } });
}

/** The task binding and its live grants, read in the caller's transaction. */
export async function authorizationContext(tx: StoreTransaction, root: string | null | undefined, taskId: string):
  Promise<{ task: AuthorizationTask; ctx: AuthorizationContext } | undefined> {
  const task = (await tx.query<TaskBinding>(`SELECT id,revision,monitor_task_executor(managed_bot_id,managed_version,bot_id) AS executor,workspace_path
    FROM monitor_tasks WHERE ${scoped} AND id=$4`, [...owner(tx), taskId])).rows[0];
  if (!task) return;
  const rows = await tx.query<GrantRow>(GRANT_SQL + ` AND g.task_id=$4 AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()
    AND (g.mode <> 'once' OR g.used_count < 1) AND (g.max_uses IS NULL OR g.used_count < g.max_uses)
    AND g.task_revision=t.revision AND g.executor IS NOT DISTINCT FROM monitor_task_executor(t.managed_bot_id,t.managed_version,t.bot_id)`, [...owner(tx), taskId]);
  const now = (await tx.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
  const activeConstraints = await listActiveConstraints(tx, tx.scope, { kind: "no_execute", now });
  return {
    task: { id: task.id, revision: task.revision, workspacePath: task.workspace_path, executor: task.executor },
    ctx: { root: root ?? null, now, sandbox: root ? taskSandbox(task.workspace_path ?? taskWorkspace(root, task.id)) : null,
      activeConstraints,
      grants: rows.rows.map(r => ({ id: r.id, taskId: r.task_id, revision: r.task_revision,
        executor: r.executor, kind: r.kind, scope: r.scope, expiresAt: r.expires_at,
        mode: r.mode ?? "continuous", maxUses: r.max_uses ?? null, usedCount: r.used_count ?? 0,
        cadenceSeconds: r.cadence_seconds ?? null, accountRef: r.account_ref ?? null,
        resourceRef: r.resource_ref ?? null, purpose: r.purpose ?? null, version: r.version ?? 1 })) },
  };
}

/**
 * Decide an executor's permission card for a task inside the caller's
 * transaction; an automatic answer is written to the audit log first.
 */
/** The card's own content (tool and full input), so the same request in one revision is recognised. */
export const cardContentDigest = (card: { tool: string; input: string }) => requestDigest(["card", card.tool.trim(), card.input]);

export async function authorizeCard(tx: StoreTransaction, root: string | null | undefined, key: { taskId: string; revision: number },
  card: Extract<ChatAction, { kind: "permission" }>, grantedReadsOnly = false): Promise<Evaluation> {
  const loaded = await authorizationContext(tx, root, key.taskId);
  if (!loaded || loaded.task.revision !== key.revision) return ask("任务版本已变化");
  if (!card.canAllow || card.singleUse) return ask("需要单独确认");
  const action = permissionAction(card.tool, card.input);
  const constraintBlock = await isBlockedByConstraint(tx, tx.scope, {
    kind: "no_execute",
    taskId: key.taskId,
    ...(action.project !== undefined ? { project: action.project } : {}),
    topic: card.tool,
  });
  if (constraintBlock.blocked) return ask("主人已明确禁止此操作：" + (constraintBlock.constraint?.subject ?? "执行已禁止"));
  const result = evaluate(action, loaded.task, loaded.ctx);
  if (grantedReadsOnly && (!result.grantIds.length || !taskRead(action))) return ask("本轮自动操作已达上限");
  if (result.decision === "auto" && result.grantIds.length) {
    await tx.query("SAVEPOINT consume_card_grants");
    for (const id of [...new Set(result.grantIds)].sort()) {
      if (!(await consumeGrantUse(tx,id)).consumed) {
        await tx.query("ROLLBACK TO SAVEPOINT consume_card_grants");
        await tx.query("RELEASE SAVEPOINT consume_card_grants");
        return ask("授权已变化、次数用完或未到下次可执行时间");
      }
    }
    await tx.query("RELEASE SAVEPOINT consume_card_grants");
  }
  if (result.decision === "auto")
    await appendAudit(tx, { action: "task.permission.auto", objectType: "task", objectId: key.taskId, outcome: "ALLOWED",
      authorizationRef: result.grantIds.join(","), details: { revision: key.revision, actionId: card.id, tool: card.tool.startsWith("/bin/") ? "run_command" : card.tool, kind: action.kind,
        paths: (action.paths ?? []).map(p => p.path), grantIds: result.grantIds, reason: result.reason } });
  return result;
}
