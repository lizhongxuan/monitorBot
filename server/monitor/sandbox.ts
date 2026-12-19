import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";

// P0-2 / P0-3: tests and builds that run code written by a sub-Bot run inside
// macOS sandbox-exec. The profile lets the process write only the task's own
// folder (including its private temporary directory), gives it no network, and (R6 P0-3)
// no file contents under the home folder or the fixed folder except the task
// folder, the toolchains on PATH and the task's frozen check files. It cannot
// start `open`/`osascript`/`launchctl`, send Apple Events, reach LaunchServices,
// signal or inspect processes outside its own sandbox. Profiles live outside
// the fixed folder, in a directory no sandboxed process may write, so a run
// cannot loosen the next one.
//
// shortcut: macOS only (sandbox-exec). Elsewhere sandboxAvailable() is false and
// callers fall back to a per-task action grant; add a Linux backend (bwrap) when needed.

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
// Tests only (simulated sandbox): a stand-in for sandbox-exec, set from code, never from the environment.
let testExec: string | undefined;
export function simulateSandboxForTests(exec: string | undefined) { testExec = exec; }
const sandboxExec = () => testExec ?? SANDBOX_EXEC;

export function sandboxDir(): string {
  return resolve(process.env.MONITOR_SANDBOX_DIR || join(homedir(), ".monitorbot", "sandbox"));
}

let available: boolean | undefined;
/**
 * True only when a sandbox can really be applied: the binary exists and a
 * probe run succeeds (a process already inside another sandbox cannot nest one).
 */
export function sandboxAvailable(): boolean {
  if (testExec) return true;
  if (process.env.MONITOR_SANDBOX === "off") return false;
  return available ??= process.platform === "darwin" && existsSync(SANDBOX_EXEC) &&
    spawnSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore", timeout: 5_000 }).status === 0;
}

const quote = (p: string) => JSON.stringify(p); // SBPL strings use the same escapes as JSON
const real = (p: string) => { try { return realpathSync.native(p); } catch { return resolve(p); } };
const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

// Never readable from a sandbox, even when a PATH entry lives inside them.
const SECRET_HOME_DIRS = [".ssh", ".aws", ".gnupg", ".kiro", ".codex", ".claude", ".config", ".docker", ".kube", ".netrc", ".monitorbot",
  ".npmrc", ".pypirc", ".git-credentials", "Library/Keychains", "Library/Application Support", "Library/Cookies", "Library/Containers",
  "Library/Group Containers", "Library/Mail", "Library/Messages", "Library/Safari"];
// Toolchain folders a test or build needs to read (node, python, rust, go, ...).
const TOOLCHAIN_HOME_DIRS = [".nvm", ".volta", ".fnm", ".asdf", ".pyenv", ".rustup", ".cargo", "go", ".bun", ".deno", ".local/share/pnpm",
  ".local/share/mise", "Library/pnpm", "Library/Python", ".local/lib", ".local/bin"];

/** Folders under home a sandboxed run may read: toolchains and what PATH points at, never a secret folder. */
export function toolchainReads(home = real(homedir()), path = process.env.PATH ?? "", execPath = process.execPath): string[] {
  const secrets = SECRET_HOME_DIRS.map(d => join(home, d));
  const ok = (p: string) => inside(p, home) && p !== home && !secrets.some(s => inside(p, s) || inside(s, p));
  const out = new Set<string>();
  for (const d of TOOLCHAIN_HOME_DIRS) { const p = join(home, d); if (ok(p)) out.add(p); }
  // A bin folder's install root (~/x/node-v26/bin -> ~/x/node-v26) holds its libraries.
  for (const bin of [...path.split(delimiter), dirname(execPath)].filter(Boolean).map(real)) {
    if (!inside(bin, home)) continue;
    const parent = dirname(bin);
    if (ok(parent)) out.add(parent); else if (ok(bin)) out.add(bin);
  }
  return [...out].sort();
}

/** Where the task's frozen check files live (written by the server, read-only to the sandbox). */
export function frozenChecksDir(taskHome: string, dir = sandboxDir()): string {
  return join(dir, "frozen", createHash("sha256").update(taskHome).digest("hex").slice(0, 32));
}

export interface ProfileOptions { home?: string; root?: string | null; reads?: string[] }

/** The SBPL profile for one task folder (already canonical). */
export function sandboxProfile(taskHome: string, dir = sandboxDir(), options: ProfileOptions = {}): string {
  // SBPL matches canonical paths (notably /tmp -> /private/tmp on macOS).
  // Resolve the same directory for both the narrow read grant and the write denial.
  dir = real(dir);
  const home = options.home ?? real(homedir());
  const root = options.root === undefined ? (process.env.MONITOR_WORKSPACE_ROOT?.trim() ? real(process.env.MONITOR_WORKSPACE_ROOT.trim()) : null) : options.root;
  const secrets = [join(process.cwd(), ".env")];
  const reads = [taskHome, frozenChecksDir(taskHome, dir), ...(options.reads ?? toolchainReads(home))];
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    // Retest ⑩: the task may write only its own folder (TMPDIR is set to it when the command runs, so the run's
    // own temp files land here) and the harmless device files. The whole of /private/tmp and /private/var/folders
    // used to be writable, letting a task touch other processes' temp files outside its scope.
    `(allow file-write* (subpath ${quote(taskHome)})`,
    `  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (regex #"^/dev/tty"))`,
    // R6 P0-3: no file contents under home or the fixed folder (other tasks, the
    // fixed folder's own package.json) except what the run needs. Metadata
    // stays readable, so path resolution (realpath, module lookup) still works.
    `(deny file-read-data (subpath ${quote(home)})${root ? ` (subpath ${quote(root)})` : ""})`,
    `(allow file-read-data ${reads.map(p => `(subpath ${quote(p)})`).join(" ")})`,
    // No way out of the sandbox through another process.
    `(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/usr/bin/osacompile") (literal "/bin/launchctl")` +
      ` (literal "/usr/bin/automator") (literal "/usr/bin/shortcuts"))`,
    "(deny appleevent-send)",
    `(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.quarantine-resolver"))`,
    "(deny signal)",
    "(allow signal (target same-sandbox))",
    // Other processes' arguments and environment (ps eww) stay hidden.
    "(deny process-info* (target others))",
    "(allow process-info* (target same-sandbox))",
    `(deny sysctl-read (sysctl-name "kern.procargs2") (sysctl-name "kern.procargs"))`,
    // Last match wins: the profiles themselves and the verifier's results stay read-only even when they sit under a temp dir.
    `(deny file-write* (subpath ${quote(dir)}))`,
    ...secrets.map(s => `(deny file-read* (literal ${quote(s)}))`),
    "",
  ].join("\n");
}

/** Where the profile for this task folder lives. Pure. */
export function sandboxProfilePath(taskHome: string, dir = sandboxDir()): string {
  return join(dir, createHash("sha256").update(taskHome).digest("hex").slice(0, 32) + ".sb");
}

/**
 * Write the profile next to it and rename it into place (R6 P1-9): the file is
 * 0400, so writing it in place failed with EACCES as soon as its text changed
 * (a new rule, the repo moved), and every sandboxed run failed with it.
 */
export function writeProfile(path: string, text: string) {
  let current: string | undefined;
  try { current = readFileSync(path, "utf8"); } catch { /* not written yet */ }
  if (current === text) return;
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o400, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

/** Write (if needed) and return the profile path, or null when no sandbox is available. */
export function ensureSandbox(taskHome: string, dir = sandboxDir(), extraReads: string[] = []): string | null {
  if (!sandboxAvailable()) return null;
  // Retest D P1-22: a check run with the server's own test runner may read that runner's install (extraReads).
  const path = extraReads.length ? sandboxProfilePath(taskHome, dir).replace(/\.sb$/, "-runner.sb") : sandboxProfilePath(taskHome, dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeProfile(path, sandboxProfile(taskHome, dir, extraReads.length ? { reads: [...toolchainReads(), ...extraReads] } : {}));
  return path;
}

/**
 * R5 line H: MONITOR_SANDBOX_FALLBACK=unisolated lets the verifier run its
 * frozen command without the sandbox when none can be applied (for example a
 * worker that is itself inside a sandbox). Off by default; such a run is
 * returned with sandboxed: false and its evidence says so.
 */
export function sandboxFallback(): boolean {
  return process.env.MONITOR_SANDBOX_FALLBACK?.trim() === "unisolated";
}

export interface SandboxRun { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; sandboxed: boolean; aborted?: boolean; report?: string | null }
const MAX_OUTPUT = 1024 * 1024;
/** Name of the report file a test runner is told to write (`--outputFile`), inside the run's own temporary folder. */
export const REPORT_FILE = "moni-report.json";

// The task controls this path. The unsandboxed worker must not follow
// links, block on pipes, or allocate an unbounded report.
function readSandboxReport(path: string): string | null {
  try {
    if (realpathSync.native(path) !== path) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 20 * MAX_OUTPUT) return null;
      const data = Buffer.alloc(stat.size);
      for (let offset = 0; offset < data.length;) {
        const n = readSync(fd, data, offset, data.length - offset, offset);
        if (!n) return null;
        offset += n;
      }
      return data.toString("utf8");
    } finally { closeSync(fd); }
  } catch { return null; }
}

// R6 P2-14: every run is its own process group, killed as a whole on timeout,
// abort (lease lost) and when this process exits, so no child is left running.
const groups = new Set<number>();
const killGroup = (pid: number) => { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } };
let exitHook = false;

/**
 * Run argv (no shell) in the task folder under the sandbox. HOME points at a
 * fresh temporary directory, and only PATH and locale come from this process.
 * Without a sandbox it returns unavailable, unless sandboxFallback() is on:
 * then the same command runs the same way, only without sandbox-exec.
 * argv elements equal to "{report}" are replaced with the report file path;
 * its content comes back as report (null when the command did not write it).
 */
export async function runSandboxed(taskHome: string, argv: string[], options: { timeoutMs?: number; dir?: string; signal?: AbortSignal; reads?: string[] } = {}): Promise<SandboxRun | { unavailable: string }> {
  const profile = ensureSandbox(taskHome, options.dir, options.reads);
  if (!profile && !sandboxFallback()) return { unavailable: "这台电脑没有可用的沙箱（sandbox-exec）" };
  if (!argv[0]) return { unavailable: "命令为空" };
  if (options.signal?.aborted) return { unavailable: "任务已不归这次检查处理" };
  // The profile deliberately denies writes to the shared OS temp directory.
  const home = mkdtempSync(join(taskHome, ".moni-check-"));
  const reportPath = join(home, REPORT_FILE);
  const wantsReport = argv.some(a => a.includes("{report}"));
  const args0 = argv.map(a => a.replaceAll("{report}", reportPath));
  const [command, args] = profile ? [sandboxExec(), ["-f", profile, ...args0]] : [args0[0]!, args0.slice(1)];
  if (!exitHook) { exitHook = true; process.once("exit", () => { for (const pid of groups) killGroup(pid); }); }
  try {
    const run = await new Promise<SandboxRun>((done, fail) => {
      const child = spawn(command, args, {
        cwd: taskHome, stdio: ["ignore", "pipe", "pipe"], detached: true,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: home, LANG: process.env.LANG ?? "C.UTF-8", CI: "1" },
      });
      const pid = child.pid;
      if (pid) groups.add(pid);
      let stdout = "", stderr = "", timedOut = false, aborted = false;
      child.stdout.on("data", d => { if (stdout.length < MAX_OUTPUT) stdout += d; });
      child.stderr.on("data", d => { if (stderr.length < MAX_OUTPUT) stderr += d; });
      const stopAll = () => { if (pid) killGroup(pid); else child.kill("SIGKILL"); };
      const timer = setTimeout(() => { timedOut = true; stopAll(); }, Math.max(1_000, Math.min(600_000, options.timeoutMs ?? 120_000)));
      const onAbort = () => { aborted = true; stopAll(); };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const end = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort); if (pid) { killGroup(pid); groups.delete(pid); } };
      child.on("error", e => { end(); fail(e); });
      child.on("close", code => { end(); done({ exitCode: code, stdout, stderr, timedOut, sandboxed: !!profile, ...(aborted ? { aborted } : {}) }); });
    });
    if (wantsReport) run.report = readSandboxReport(reportPath);
    return run;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
