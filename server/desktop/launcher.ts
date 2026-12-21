import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import { mkdir, open, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Pool } from "pg";

import { loadConfig, type AppConfig } from "../config.ts";
import { verifyPostgres18 } from "../db.ts";
import { localScope } from "../monitor/personal.ts";
import { MonitorDatabase } from "../monitor/store/database.ts";
import { applyMigrations } from "../monitor/store/migrations.ts";
import { LAUNCH_LINK_REPLY, LAUNCH_LINK_REQUEST } from "../monitor/auth.ts";
import { migrateLegacyWork } from "./legacy-work.ts";

/**
 * PA-18 launcher: one command that brings up the local stack and opens the
 * workbench. Order: single-instance lock -> free disk -> PostgreSQL (start it
 * when MONITOR_PG_DATA is set) -> migrations + legacy sessions -> server and
 * worker -> /readyz -> OpenMausBot reachability (reported, never required) ->
 * browser. It then supervises both children; see exit codes below.
 *
 * Commands: start (default) | stop | status | uninstall.
 * Environment: the app's own variables (.env), plus
 *   MONITOR_HOME          launcher state, lock and logs (default ~/Library/Application Support/MonitorBot)
 *   MONITOR_PG_DATA       a PostgreSQL data folder to start with pg_ctl when the database is down
 *   MONITOR_PG_BIN        folder holding pg_ctl (default: from PATH)
 *   MONITOR_MIN_FREE_MB   refuse to start below this much free disk (default 200)
 *   MONITOR_OPEN_BROWSER  0 = do not open a browser (the LaunchAgent sets this)
 *   MONITOR_BROWSER_COMMAND  command that opens the URL, read as one line on stdin (default: osascript `open location`)
 */

export const EXIT = { OK: 0, CHILD_FAILED: 1, UPGRADE_FAILED: 70, UNAVAILABLE: 75, CONFIG: 78 } as const;
/** Tool final audit P2-13: a dead server or worker is restarted in place at most this often. */
export const CHILD_RESTARTS = 3;
export const CHILD_RESTART_WINDOW_MS = 10 * 60_000;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export class LauncherError extends Error {
  readonly code: "DISK_FULL" | "DATABASE_DOWN" | "UPGRADE_FAILED" | "PORT_BUSY" | "PORT_BLOCKED" | "START_FAILED";
  readonly exitCode: number;
  constructor(code: LauncherError["code"], message: string, exitCode: number = EXIT.UNAVAILABLE) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface LauncherPaths { home: string; lock: string; upgrade: string; logs: string }
export function launcherPaths(env: NodeJS.ProcessEnv = process.env): LauncherPaths {
  const home = resolve(env.MONITOR_HOME?.trim() || join(homedir(), "Library", "Application Support", "MonitorBot"));
  return { home, lock: join(home, "launcher.lock"), upgrade: join(home, "upgrade.json"), logs: join(home, "logs") };
}

const log = (line: string) => process.stdout.write(`[monitorbot] ${line}\n`);

// --- single instance -------------------------------------------------------

export interface LockInfo { pid: number; startedAt: string; url?: string; server?: number; worker?: number; cmd?: string }

/** This launcher's own command line, as `ps` prints it, recorded in the lock so a live holder can be recognised
 * whatever started it (a packaged app's command line does not contain desktop/launcher.ts). */
function selfCommand(): string {
  const ps = spawnSync("ps", ["-o", "command=", "-p", String(process.pid)], { encoding: "utf8", timeout: 5_000 });
  return (ps.stdout ?? "").trim() || [process.execPath, ...process.argv.slice(1)].join(" ").trim();
}

/**
 * Retest G2 P1-16: after a power loss the lock's pid may belong to an unrelated process; it was sent SIGUSR1/SIGTERM.
 * A pid counts as the holder only while it runs this launcher (its command still matches the one the lock recorded), and a
 * process of another user (EPERM) never does. A pid that is gone, foreign or reused makes the lock stale.
 */
function alive(pid: number | undefined, expect?: string): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch { return false; }
  if (pid === process.pid) return true;
  const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 });
  // shortcut: where ps itself cannot run (a sandboxed shell), the pid alone decides, as before.
  if (ps.error || (ps.status !== 0 && !ps.stdout)) return !ps.error ? false : true;
  const cmd = (ps.stdout ?? "").trim();
  // Retest P2-N3: a packaged app started from Applications has no desktop/launcher.ts on its command line. The
  // lock records the holder's own command, so a live holder still matches it (and a reused pid running something
  // else does not). Old locks without it, and compiled bundles, fall back to the launcher file name.
  if (expect && expect.trim()) return cmd === expect.trim();
  return /launcher\.(?:ts|js|mjs|cjs)\b/.test(cmd);
}

export async function readLock(path: string): Promise<LockInfo | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as LockInfo; } catch { return undefined; }
}

/**
 * Take the lock file, or return the live holder. A lock whose pid is gone
 * (kill -9, power loss) is stale and replaced. shortcut: two launchers that
 * find the same stale lock at the same instant could both remove it; the
 * re-read after writing makes the later one yield. Upgrade to an OS file lock
 * if the launcher ever starts from several places at once.
 */
export async function acquireLock(path: string, info: LockInfo = { pid: process.pid, startedAt: new Date().toISOString(), cmd: selfCommand() }):
  Promise<{ ok: true } | { ok: false; holder: LockInfo }> {
  for (let i = 0; i < 3; i++) {
    try {
      const file = await open(path, "wx", 0o600);
      try { await file.writeFile(JSON.stringify(info)); } finally { await file.close(); }
      await new Promise(r => setTimeout(r, 30));
      const now = await readLock(path);
      if (now?.pid === info.pid) return { ok: true };
      if (now && alive(now.pid, now.cmd)) return { ok: false, holder: now };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = await readLock(path);
      if (holder && alive(holder.pid, holder.cmd) && holder.pid !== info.pid) return { ok: false, holder };
      await rm(path, { force: true });
    }
  }
  const holder = await readLock(path);
  return holder ? { ok: false, holder } : { ok: false, holder: { pid: 0, startedAt: "" } };
}

export async function updateLock(path: string, info: LockInfo) {
  if ((await readLock(path))?.pid === info.pid) await writeFile(path, JSON.stringify(info), { mode: 0o600 });
}

export async function releaseLock(path: string, pid = process.pid) {
  if ((await readLock(path))?.pid === pid) await rm(path, { force: true });
}

// --- checks before start ---------------------------------------------------

export async function checkDisk(folders: string[], minFreeMb: number) {
  for (const folder of folders) {
    const stats = await statfs(folder);
    const freeMb = Math.floor(Number(stats.bavail) * Number(stats.bsize) / 1024 / 1024);
    if (freeMb < minFreeMb) {
      throw new LauncherError("DISK_FULL",
        `磁盘空间不足：${folder} 只剩 ${freeMb} MB，至少需要 ${minFreeMb} MB。没有改动任何数据，清理空间后重新打开即可。`);
    }
  }
}

// UI acceptance P2-9: browsers (and Node's own fetch) refuse these ports, so
// the workbench would never open and /readyz would only time out after 30 s.
// The Fetch standard's "bad port" list (https://fetch.spec.whatwg.org/#port-blocking).
// shortcut: copied by hand; recheck when the standard adds a port.
const BAD_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103,
  104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531,
  532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

/** Refuse a PORT the browser will not open, with a plain message instead of a 30-second timeout. */
export function checkBrowserPort(port: number) {
  if (BAD_PORTS.has(port)) {
    throw new LauncherError("PORT_BLOCKED",
      `端口 ${port} 被浏览器禁用，工作台打不开。请在 .env 里把 PORT 改成别的端口（例如 4170）后重新打开。没有改动任何数据。`, EXIT.CONFIG);
  }
}

const execFileAsync = promisify(execFile);

async function canConnect(databaseUrl: string): Promise<string | undefined> {
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 3_000, application_name: "monitorbot-launcher" });
  try { await verifyPostgres18(pool); return undefined; } catch (error) {
    return error instanceof Error ? (error as NodeJS.ErrnoException).code ?? error.message : "unknown";
  } finally { await pool.end().catch(() => undefined); }
}

/** Connect, or start the configured data folder once and connect again. */
export async function ensurePostgres(config: Pick<AppConfig, "databaseUrl">, env: NodeJS.ProcessEnv, logs: string) {
  const first = await canConnect(config.databaseUrl);
  if (!first) return { started: false };
  const data = env.MONITOR_PG_DATA?.trim();
  if (!data) throw new LauncherError("DATABASE_DOWN", `连不上本机数据库（${first}）。请先启动 PostgreSQL 18，或设置 MONITOR_PG_DATA 让启动器自动启动。`);
  const pgCtl = env.MONITOR_PG_BIN?.trim() ? join(env.MONITOR_PG_BIN.trim(), "pg_ctl") : "pg_ctl";
  const port = new URL(config.databaseUrl).port || "5432";
  try {
    await execFileAsync(pgCtl, ["-D", data, "-l", join(logs, "postgres.log"), "-o", `-p ${port} -h 127.0.0.1`, "-w", "-t", "30", "start"]);
  } catch (error) {
    throw new LauncherError("DATABASE_DOWN", `启动本机数据库失败：${(error as { stderr?: string }).stderr?.trim().slice(0, 300) || (error as Error).message}`);
  }
  const second = await canConnect(config.databaseUrl);
  if (second) throw new LauncherError("DATABASE_DOWN", `数据库已启动但仍连不上（${second}）。`);
  return { started: true };
}

// --- upgrade ---------------------------------------------------------------

function diskFull(error: unknown) {
  const e = error as { code?: string; message?: string };
  return e?.code === "53100" || e?.code === "ENOSPC" || /no space left|could not extend file/i.test(e?.message ?? "");
}

/**
 * Apply migrations and mark legacy sessions. applyMigrations runs in one
 * transaction, so a kill or a full disk in the middle leaves the database as
 * it was before; upgrade.json remembers that it was interrupted, and the next
 * start says so and simply runs it again.
 */
export async function upgrade(config: Pick<AppConfig, "databaseUrl" | "migrationDatabaseUrl" | "personal">, statePath: string, directory?: string) {
  const previous = await readFile(statePath, "utf8").then(t => JSON.parse(t) as { status?: string; startedAt?: string; at?: string }, () => undefined);
  const interrupted = previous?.status === "running" || previous?.status === "failed";
  if (interrupted) log(`上次升级没有完成（${previous?.startedAt ?? previous?.at ?? "时间未知"}），数据库仍是升级前的状态，现在重新执行。`);
  await writeFile(statePath, JSON.stringify({ status: "running", startedAt: new Date().toISOString(), pid: process.pid }));
  // Tool final audit P1-8: migrations run as the owner; the server and worker connect as the app role (DATABASE_URL).
  const pool = new Pool({ connectionString: config.migrationDatabaseUrl ?? config.databaseUrl, max: 2, application_name: "monitorbot-launcher" });
  try {
    const result = await applyMigrations(pool, directory);
    // PA-18: sessions, old tasks and old monitors (idempotent; the children repeat it at start).
    const legacy = config.personal
      ? await new MonitorDatabase(pool).transaction(localScope(config.personal), tx => migrateLegacyWork(tx))
      : undefined;
    await writeFile(statePath, JSON.stringify({ status: "done", at: new Date().toISOString(), applied: result.applied }));
    return { applied: result.applied, alreadyApplied: result.alreadyApplied.length, legacy, recoveredFromInterrupt: interrupted };
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : "unknown";
    await writeFile(statePath, JSON.stringify({ status: "failed", at: new Date().toISOString(), error: message })).catch(() => undefined);
    if (diskFull(error)) {
      throw new LauncherError("DISK_FULL", `升级时磁盘写满：${message}。数据库仍是升级前的状态，清理空间后重新打开即可。`, EXIT.UNAVAILABLE);
    }
    throw new LauncherError("UPGRADE_FAILED", `升级没有完成：${message}。数据库仍是升级前的状态，可以修复后重新打开。`, EXIT.UPGRADE_FAILED);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

// --- children --------------------------------------------------------------

async function portFree(host: string, port: number) {
  return new Promise<boolean>(done => {
    const probe = createServer().once("error", () => done(false)).once("listening", () => probe.close(() => done(true)));
    probe.listen(port, host);
  });
}

/** After a kill -9 the old children stop on their own (parent-watch); give them a moment. */
async function waitPortFree(host: string, port: number, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!(await portFree(host, port))) {
    if (Date.now() > deadline) throw new LauncherError("PORT_BUSY", `端口 ${host}:${port} 被其他程序占用。请关闭它或修改 PORT 后重新打开。`);
    await new Promise(r => setTimeout(r, 250));
  }
}

// R4 integration with line D (P0-1): the server prints its one-time launch link
// (?launch=<token>) on stdout. The launcher reads the server's stdout through a
// pipe, keeps the link in memory only, and writes the log line with the token
// hidden, so no file on disk holds it. R5 line S: the launcher then asks the
// server for a fresh link over IPC (requestLaunchLink), which also retires the
// printed one; the printed link is only the fallback.
const LAUNCH_TOKEN = /([?&]launch=)[A-Za-z0-9_-]+/;
/** The log line with the launch token hidden, and the link it carried (if any). Pure. */
export function redactLaunchLine(line: string): { line: string; link?: string } {
  const m = /https?:\/\/\S+[?&]launch=[A-Za-z0-9_-]+/.exec(line);
  return m ? { line: line.replace(LAUNCH_TOKEN, "$1<已隐藏>"), link: m[0] } : { line };
}

function startChild(name: "server" | "worker", logs: string, env: NodeJS.ProcessEnv, onLink?: (link: string) => void): ChildProcess {
  const entry = join(REPO, "server", name === "server" ? "main.ts" : "worker.ts");
  const watch = pathToFileURL(join(REPO, "server", "desktop", "parent-watch.ts")).href;
  const fd = openSync(join(logs, `${name}.log`), "a", 0o600);
  // Retest G2 P2: a spawn that fails later (EAGAIN, EMFILE) emits "error"; unhandled, it crashed the launcher.
  // The child then reports exit like any other and the supervisor decides.
  const onError = (e: Error) => log(`${name} 启动失败：${e.message}`);
  if (!onLink) {
    try {
      return spawn(process.execPath, ["--experimental-strip-types", "--import", watch, entry],
        { cwd: REPO, env, stdio: ["ignore", fd, fd, "ipc"] }).on("error", onError);
    } finally { closeSync(fd); }
  }
  const child = spawn(process.execPath, ["--experimental-strip-types", "--import", watch, entry],
    { cwd: REPO, env, stdio: ["ignore", "pipe", fd, "ipc"] }).on("error", onError);
  let rest = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    for (const raw of lines) {
      const { line, link } = redactLaunchLine(raw);
      if (link) onLink(link);
      try { writeSync(fd, line + "\n"); } catch { /* log full: keep running */ }
    }
  });
  child.stdout!.on("close", () => { try { if (rest) writeSync(fd, redactLaunchLine(rest).line + "\n"); closeSync(fd); } catch { /* closed */ } });
  return child;
}

async function waitReady(url: string, children: ChildProcess[], ms = 30_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const dead = children.find(c => c.exitCode !== null || c.signalCode !== null);
    if (dead) throw new LauncherError("START_FAILED", `后台进程启动后立即退出（${dead.spawnargs.at(-1)}），详见日志。`, EXIT.CHILD_FAILED);
    const ok = await fetch(url, { signal: AbortSignal.timeout(1_000) }).then(r => r.ok, () => false);
    if (ok) return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new LauncherError("START_FAILED", `服务 ${ms / 1000} 秒内没有就绪，详见日志。`, EXIT.CHILD_FAILED);
}

/** Reachability only: no key, no message, no Bot call. A miss never blocks start. */
export async function checkOpenMausBot(origin: string | undefined): Promise<"online" | "offline" | "not_configured"> {
  if (!origin) return "not_configured";
  return fetch(origin, { method: "GET", signal: AbortSignal.timeout(2_000), redirect: "manual" }).then(() => "online" as const, () => "offline" as const);
}

/**
 * Open the workbench. R5 line S (P1-1): the URL may carry the one-time launch
 * token, so it never goes on a command line (`ps` shows every argv). It is
 * written to the opener's standard input instead: by default osascript reads
 * `open location "<url>"` from stdin and hands the URL to the default browser;
 * MONITOR_BROWSER_COMMAND, when set, is run without arguments and gets the URL
 * as one line on stdin. The token is spent by the page's first claim, so the
 * copy the browser keeps in its history no longer works.
 */
export async function openBrowser(url: string, env: NodeJS.ProcessEnv = process.env, force = false) {
  if (env.MONITOR_OPEN_BROWSER === "0" && !force) return false;
  // Only our own loopback URLs reach here; refuse anything that could break out of the AppleScript string.
  if (!/^http:\/\/[A-Za-z0-9.:[\]-]+\/[A-Za-z0-9/?&=#_.-]*$/.test(url)) { log("打不开浏览器：地址格式不对。"); return false; }
  const custom = env.MONITOR_BROWSER_COMMAND?.trim();
  // shortcut: macOS only (osascript); add xdg-open with stdin-safe delivery if Linux is ever supported.
  const [command, input] = custom ? [custom, url + "\n"] : ["osascript", `open location "${url}"\n`];
  await new Promise<void>(done => {
    const child = spawn(command, [], { stdio: ["pipe", "ignore", "pipe"] });
    let error = "";
    child.stderr!.setEncoding("utf8").on("data", (d: string) => { error += d; });
    child.once("error", e => { log(`打不开浏览器：${e.message}`); done(); });
    child.once("exit", code => { if (code) log(`打不开浏览器：${error.trim().slice(0, 200) || "退出码 " + code}`); done(); });
    child.stdin!.on("error", () => undefined);
    child.stdin!.end(input);
  });
  return true;
}

/**
 * Ask the running server (over the IPC channel the launcher spawned it with)
 * for a fresh one-time launch link. The server makes a new token each time and
 * the previous one stops working. Resolves undefined when the server does not
 * answer in time.
 */
export function requestLaunchLink(server: ChildProcess | undefined, ms = 3_000): Promise<string | undefined> {
  if (!server?.connected) return Promise.resolve(undefined);
  const id = Math.random().toString(36).slice(2);
  return new Promise(done => {
    const finish = (link?: string) => { clearTimeout(timer); server.off("message", onMessage); done(link); };
    const onMessage = (m: unknown) => {
      const reply = m as { type?: string; id?: string; link?: string };
      if (reply?.type === LAUNCH_LINK_REPLY && reply.id === id && typeof reply.link === "string") finish(reply.link);
    };
    const timer = setTimeout(() => finish(), ms);
    server.on("message", onMessage);
    try { server.send({ type: LAUNCH_LINK_REQUEST, id }); } catch { finish(); }
  });
}

function stopChild(child: ChildProcess, ms = 15_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(done => {
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.once("exit", () => { clearTimeout(timer); done(); });
    child.kill("SIGTERM");
  });
}

// --- commands --------------------------------------------------------------

export async function start(env: NodeJS.ProcessEnv = process.env, desktop?: {
  open: typeof openBrowser;
  signal: AbortSignal;
}): Promise<number> {
  const show = desktop?.open ?? openBrowser;
  // A blocked browser port is refused before loadConfig writes anything (the kept session secret), so a refusal
  // leaves MONITOR_HOME untouched.
  const rawPort = Number(env.PORT ?? "4170");
  if (Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65_535) {
    try { checkBrowserPort(rawPort); } catch (error) { log((error as LauncherError).message); return EXIT.CONFIG; }
  }
  let config: AppConfig;
  try { config = loadConfig(env); } catch (error) {
    log(`配置无效：${(error as Error).message}`);
    return EXIT.CONFIG;
  }
  try { checkBrowserPort(config.port); } catch (error) { log((error as LauncherError).message); return EXIT.CONFIG; }
  const paths = launcherPaths(env);
  await mkdir(paths.logs, { recursive: true, mode: 0o700 });
  const url = `http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${config.port}/`;
  const info: LockInfo = { pid: process.pid, startedAt: new Date().toISOString(), url, cmd: selfCommand() };
  // The link the server printed at start (read from its stdout pipe), used
  // only if the server cannot hand out a fresh one over IPC.
  let printedLink: string | undefined;
  const children: ChildProcess[] = [];
  // R5 line S (P1-1): every open gets a fresh one-time link from the server;
  // a spent or older token is never reused. Falls back to the plain address
  // (it can view, not confirm or write).
  const freshLink = async () => {
    if (!config.personal) return undefined;
    const link = await requestLaunchLink(children[0]) ?? printedLink;
    printedLink = undefined;
    return link;
  };
  // A second launch: open the workbench with a new launch link, even under the LaunchAgent (MONITOR_OPEN_BROWSER=0).
  // Installed before the lock is visible: SIGUSR1 with no handler would end this process.
  const onReopen = () => { void freshLink().then(link => show(link ?? url, env, true)); };
  process.on("SIGUSR1", onReopen);
  const lock = await acquireLock(paths.lock, info);
  if (!lock.ok) {
    process.off("SIGUSR1", onReopen);
    // Second launch (or the window was closed): do not start twice, just show it.
    // Only the running launcher holds the launch link, so ask it to open the
    // browser (SIGUSR1); the plain address is the fallback (it can view, not confirm).
    log(`MonitorBot 已在运行（pid ${lock.holder.pid}），打开工作台。`);
    // Only a holder that is really a launcher gets the signal (never pid 0, which is the whole process group: retest G2 P2).
    if (!alive(lock.holder.pid, lock.holder.cmd)) { await show(lock.holder.url ?? url, env); return EXIT.OK; }
    try { process.kill(lock.holder.pid, "SIGUSR1"); } catch { await show(lock.holder.url ?? url, env); }
    return EXIT.OK;
  }
  let stopping = desktop?.signal.aborted ?? false;
  const onSignal = () => { stopping = true; };
  desktop?.signal.addEventListener("abort", onSignal);
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  try {
    await checkDisk([paths.home, ...(env.MONITOR_PG_DATA?.trim() ? [env.MONITOR_PG_DATA.trim()] : [])],
      Number.isFinite(Number(env.MONITOR_MIN_FREE_MB ?? 200)) ? Number(env.MONITOR_MIN_FREE_MB ?? 200) : 200); // retest G2 P2: "200MB" was NaN, which turned the check off
    const pg = await ensurePostgres(config, env, paths.logs);
    if (pg.started) log("已启动本机数据库。");
    const upgraded = await upgrade(config, paths.upgrade);
    log(`数据库就绪：新应用 ${upgraded.applied.length} 个迁移，已有 ${upgraded.alreadyApplied} 个` +
      (upgraded.legacy ? `；旧会话只读 ${upgraded.legacy.sessions.legacy} 个（本次新标 ${upgraded.legacy.sessions.marked} 个）` +
        `，旧任务只读 ${upgraded.legacy.goalRuns.legacy} 个（本次 ${upgraded.legacy.goalRuns.marked} 个）` +
        `，旧监控 ${Object.values(upgraded.legacy.monitors).reduce((n, m) => n + m.legacy, 0)} 项` +
        `（本次 ${Object.values(upgraded.legacy.monitors).reduce((n, m) => n + m.marked, 0)} 项，照常运行）` : "") + "。");
    await waitPortFree(config.host, config.port);
    if (stopping) return EXIT.OK;
    // R6 P1-12: the server keeps the browser session under MONITOR_HOME, so a restart does not leave open pages view-only.
    const childEnv: NodeJS.ProcessEnv = { ...env, MONITOR_HOME: paths.home };
    // Only the launcher runs migrations. Never give its owner credentials to the API or worker.
    delete childEnv.MONITOR_MIGRATION_DATABASE_URL;
    delete childEnv.MONITOR_APP_DB_PASSWORD;
    children.push(startChild("server", paths.logs, childEnv, link => { printedLink = link; }), startChild("worker", paths.logs, childEnv));
    await updateLock(paths.lock, { ...info, server: children[0]!.pid!, worker: children[1]!.pid! });
    await waitReady(new URL("/readyz", url).href, children);
    if (stopping) return EXIT.OK;
    const bot = await checkOpenMausBot(config.localTaskOrigin ?? config.openMausBotBaseUrl);
    log(`ready ${JSON.stringify({ url, server: children[0]!.pid, worker: children[1]!.pid, openMausBot: bot })}`);
    if (bot === "offline") log("OpenMausBot 不在线：可以查看记录和监控，交办任务会排队，等它上线后再执行。");
    // Personal mode prints the launch link once it listens; give the pipe a moment.
    for (let i = 0; i < 20 && !printedLink && config.personal; i++) await new Promise(r => setTimeout(r, 100));
    const launchLink = config.personal ? await freshLink() : undefined;
    if (config.personal && !launchLink) log("没有拿到本机链接：页面可以查看，但不能确认或修改。请重新运行启动器。");
    if (stopping) return EXIT.OK; // retest G2 P2: a stop during start-up does not go on to open the browser
    await show(launchLink ?? url, env);
    // Supervise: a quit signal stops cleanly (exit 0). Tool final audit P2-13: a child that dies is started again
    // here (it said "整体重启" and then only a LaunchAgent restarted anything; started by hand, MonitorBot stayed down).
    // Past CHILD_RESTARTS within CHILD_RESTART_WINDOW_MS the launcher exits 1: the LaunchAgent starts everything again,
    // and by hand the log says so.
    const code = await new Promise<number>(done => {
      const restarts: number[] = [];
      // Retest G2 P1-15: a child that exited during start-up (before this listener existed) is handled at once;
      // waiting for an "exit" already emitted left a dead worker behind a page that looked fine.
      const watch = (i: 0 | 1) => {
        const child = children[i]!;
        if (child.exitCode !== null || child.signalCode !== null) onExit(i, child.exitCode, child.signalCode);
        else child.once("exit", (c, s) => onExit(i, c, s));
      };
      const onExit = (i: 0 | 1, c: number | null, s: NodeJS.Signals | null) => {
        if (stopping) return;
        const name = i === 0 ? "server" : "worker";
        const now = Date.now();
        while (restarts.length && now - restarts[0]! > CHILD_RESTART_WINDOW_MS) restarts.shift();
        if (restarts.length >= CHILD_RESTARTS) {
          log(`${name} 意外退出（${s ?? c}），${CHILD_RESTART_WINDOW_MS / 60_000} 分钟内已重启 ${restarts.length} 次，不再重启。` +
            "由开机自启（LaunchAgent）运行时会整体重启；手动运行的请重新打开启动器。");
          done(EXIT.CHILD_FAILED);
          return;
        }
        restarts.push(now);
        log(`${name} 意外退出（${s ?? c}），正在重启它。`);
        try {
          children[i] = i === 0 ? startChild("server", paths.logs, childEnv, link => { printedLink = link; }) : startChild("worker", paths.logs, childEnv);
        } catch (e) {
          // Retest G2 P2: the log folder gone or the disk full while restarting: stop cleanly (exit 1), never crash.
          log(`${name} 重启失败：${(e as Error).message}`);
          done(EXIT.CHILD_FAILED);
          return;
        }
        void updateLock(paths.lock, { ...info, server: children[0]!.pid!, worker: children[1]!.pid! }).catch(() => undefined);
        watch(i);
      };
      watch(0);
      watch(1);
      const poll = setInterval(() => { if (stopping) { clearInterval(poll); done(EXIT.OK); } }, 100);
    });
    return code;
  } catch (error) {
    if (error instanceof LauncherError) { log(error.message); return error.exitCode; }
    log(`启动失败：${(error as Error).message}`);
    return EXIT.CHILD_FAILED;
  } finally {
    stopping = true;
    await Promise.all(children.map(c => stopChild(c)));
    await releaseLock(paths.lock);
    desktop?.signal.removeEventListener("abort", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    process.off("SIGUSR1", onReopen);
  }
}

export async function stop(env: NodeJS.ProcessEnv = process.env, ms = 30_000): Promise<number> {
  const { lock } = launcherPaths(env);
  const holder = await readLock(lock);
  if (!holder || !alive(holder.pid, holder.cmd)) { await rm(lock, { force: true }); log("MonitorBot 没有在运行。"); return EXIT.OK; }
  process.kill(holder.pid, "SIGTERM");
  const deadline = Date.now() + ms;
  while (alive(holder.pid, holder.cmd) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
  if (alive(holder.pid, holder.cmd)) { log(`pid ${holder.pid} 在 ${ms / 1000} 秒内没有退出。`); return EXIT.CHILD_FAILED; }
  log("MonitorBot 已完全退出。");
  return EXIT.OK;
}

export async function status(env: NodeJS.ProcessEnv = process.env) {
  const holder = await readLock(launcherPaths(env).lock);
  return { running: !!holder && alive(holder.pid, holder.cmd), ...(holder ?? {}) };
}

/** Rollback: stop, remove the LaunchAgent, remove launcher state and logs. The database is left alone. */
export async function uninstall(env: NodeJS.ProcessEnv = process.env, agent: { label?: string; dir?: string } = {}) {
  const { uninstallAgent, agentOptions } = await import("./launch-agent.ts");
  if ((await stop(env)) !== EXIT.OK) return EXIT.CHILD_FAILED;
  await uninstallAgent(agentOptions({ ...agent, env }));
  // Retest G2 P2: only the launcher's own files go; a MONITOR_HOME set to ~, / or ~/Documents is never removed whole.
  const paths = launcherPaths(env);
  const home = homedir();
  if (paths.home === "/" || paths.home === home || home.startsWith(paths.home + "/") || dirname(paths.home) === home) {
    for (const p of [paths.lock, paths.upgrade, paths.logs, join(paths.home, "browser-session.json")]) await rm(p, { recursive: true, force: true });
    log(`MONITOR_HOME（${paths.home}）不是 MonitorBot 自己的文件夹，只删了启动器的锁、升级记录和日志。`);
  } else await rm(paths.home, { recursive: true, force: true });
  log("已卸载启动器和登录启动项。数据库内容没有删除。");
  return EXIT.OK;
}

function flag(args: string[], name: string) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command = "start", ...rest] = process.argv.slice(2);
  const agent = { ...(flag(rest, "--label") ? { label: flag(rest, "--label")! } : {}), ...(flag(rest, "--dir") ? { dir: flag(rest, "--dir")! } : {}) };
  const run = command === "start" ? start()
    : command === "stop" ? stop()
      : command === "status" ? status().then(s => { process.stdout.write(JSON.stringify(s) + "\n"); return s.running ? 0 : 3; })
        : command === "uninstall" ? uninstall(process.env, agent)
          : Promise.resolve((log(`未知命令 ${command}；可用 start | stop | status | uninstall`), EXIT.CONFIG));
  // Retest G2 P2: a configuration error (78) never fixes itself; under the LaunchAgent (KeepAlive on a non-zero exit) it
  // exited every 10 s forever. There it ends with 0 after the logged reason; the next login (or a fixed .env) tries again.
  run.then(code => { process.exitCode = code === EXIT.CONFIG && process.env.MONITOR_LAUNCH_AGENT === "1" ? EXIT.OK : code; }, error => { log(`失败：${(error as Error).message}`); process.exitCode = EXIT.CHILD_FAILED; });
}
