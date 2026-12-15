import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

// P0-2 / P0-3: tests and builds that run code written by a sub-Bot run inside
// macOS sandbox-exec. The profile lets the process read the machine but write
// only the task's own folder and the temporary directories, and it has no
// network. Profiles live outside the fixed folder, in a directory no sandboxed
// process may write, so a run cannot loosen the next one.
//
// shortcut: macOS only (sandbox-exec). Elsewhere sandboxAvailable() is false and
// callers fall back to a per-task action grant; add a Linux backend (bwrap) when needed.

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export function sandboxDir(): string {
  return resolve(process.env.MONITOR_SANDBOX_DIR || join(homedir(), ".monitorbot", "sandbox"));
}

let available: boolean | undefined;
/**
 * True only when a sandbox can really be applied: the binary exists and a
 * probe run succeeds (a process already inside another sandbox cannot nest one).
 */
export function sandboxAvailable(): boolean {
  if (process.env.MONITOR_SANDBOX === "off") return false;
  return available ??= process.platform === "darwin" && existsSync(SANDBOX_EXEC) &&
    spawnSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore", timeout: 5_000 }).status === 0;
}

const quote = (p: string) => JSON.stringify(p); // SBPL strings use the same escapes as JSON

/** The SBPL profile for one task folder (already canonical). */
export function sandboxProfile(taskHome: string, dir = sandboxDir()): string {
  const secrets = [join(process.cwd(), ".env")];
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    `(allow file-write* (subpath ${quote(taskHome)}) (subpath "/private/tmp") (subpath "/private/var/folders")`,
    `  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (regex #"^/dev/tty"))`,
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

/** Write (if needed) and return the profile path, or null when no sandbox is available. */
export function ensureSandbox(taskHome: string, dir = sandboxDir()): string | null {
  if (!sandboxAvailable()) return null;
  const path = sandboxProfilePath(taskHome, dir);
  const text = sandboxProfile(taskHome, dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let current: string | undefined;
  try { current = readFileSync(path, "utf8"); } catch { /* not written yet */ }
  if (current !== text) writeFileSync(path, text, { mode: 0o400, flag: current === undefined ? "wx" : "w" });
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

export interface SandboxRun { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; sandboxed: boolean }
const MAX_OUTPUT = 1024 * 1024;

/**
 * Run argv (no shell) in the task folder under the sandbox. HOME points at a
 * fresh temporary directory, and only PATH and locale come from this process.
 * Without a sandbox it returns unavailable, unless sandboxFallback() is on:
 * then the same command runs the same way, only without sandbox-exec.
 */
export async function runSandboxed(taskHome: string, argv: string[], options: { timeoutMs?: number; dir?: string } = {}): Promise<SandboxRun | { unavailable: string }> {
  const profile = ensureSandbox(taskHome, options.dir);
  if (!profile && !sandboxFallback()) return { unavailable: "这台电脑没有可用的沙箱（sandbox-exec）" };
  if (!argv[0]) return { unavailable: "命令为空" };
  const [command, args] = profile ? [SANDBOX_EXEC, ["-f", profile, ...argv]] : [argv[0], argv.slice(1)];
  const home = mkdtempSync(join(tmpdir(), "moni-check-"));
  try {
    return await new Promise<SandboxRun>((done, fail) => {
      const child = spawn(command, args, {
        cwd: taskHome, stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: home, LANG: process.env.LANG ?? "C.UTF-8", CI: "1" },
      });
      let stdout = "", stderr = "", timedOut = false;
      child.stdout.on("data", d => { if (stdout.length < MAX_OUTPUT) stdout += d; });
      child.stderr.on("data", d => { if (stderr.length < MAX_OUTPUT) stderr += d; });
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, Math.max(1_000, Math.min(600_000, options.timeoutMs ?? 120_000)));
      child.on("error", e => { clearTimeout(timer); fail(e); });
      child.on("close", code => { clearTimeout(timer); done({ exitCode: code, stdout, stderr, timedOut, sandboxed: !!profile }); });
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
