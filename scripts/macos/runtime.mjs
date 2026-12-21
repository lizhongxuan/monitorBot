// Shipped alongside server/ in the app. No .env, developer database, login item or cloud account.
import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, openSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { Pool } from "pg";
import { acquireLock, checkDisk, releaseLock, start } from "./server/desktop/launcher.ts";

process.umask(0o077);
const run = promisify(execFile);
const root = import.meta.dirname;
const pg = resolve(root, "../postgres/bin");
const engine = resolve(root, "../engine");
const home = join(homedir(), "Library/Application Support/MonitorBot/desktop");
const logs = join(home, "logs");
const data = join(home, "database");
const lock = join(home, "runtime.lock");
const configPath = join(home, "local.json");
const shutdown = new AbortController();
const { signal } = shutdown;
const services = [];
const stop = () => shutdown.abort();
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
// The Swift parent owns the write end. Quitting or losing the window process closes it.
process.stdin.once("end", stop).resume();
const host = "127.0.0.1";

async function probe(port) {
  const socket = createServer();
  await new Promise((ok, fail) => socket.once("error", fail).listen(port, host, ok));
  const address = socket.address();
  await new Promise(ok => socket.close(ok));
  return address.port;
}

async function freePort(used = []) {
  for (;;) {
    const port = await probe(0);
    if (!used.includes(port)) return port;
  }
}

async function localConfig() {
  // The Bot bindings and browser storage include the origin. Keep these two ports across restarts.
  if (existsSync(configPath)) {
    const config = JSON.parse(await readFile(configPath, "utf8"));
    const ports = [config.web, config.bot];
    if (ports.every(p => Number.isInteger(p) && p >= 1024 && p <= 65535) && config.web !== config.bot &&
      [config.owner, config.app].every(p => typeof p === "string" && /^[0-9a-f]{64}$/.test(p))) return config;
    throw Error("本机配置无法读取，保留原有资料。");
  }
  if (existsSync(data)) throw Error("本机配置缺失，保留原有资料。");
  const web = await freePort();
  const config = { web, bot: await freePort([web]), owner: randomBytes(32).toString("hex"), app: randomBytes(32).toString("hex") };
  await writeFile(configPath + ".new", JSON.stringify(config), { mode: 0o600 });
  await rename(configPath + ".new", configPath);
  return config;
}

async function prepareDatabase(owner) {
  if (!existsSync(data)) {
    const tmp = await mkdtemp(join(home, "init-"));
    try {
      const pw = join(tmp, "owner");
      await writeFile(pw, owner + "\n", { mode: 0o600 });
      await run(join(pg, "initdb"), ["-D", join(tmp, "database"), "-U", "monitor_owner",
        "-A", "scram-sha-256", "--pwfile", pw, "--locale=C", "-E", "UTF8", "--no-instructions"], { signal });
      await rename(join(tmp, "database"), data);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }
  if ((await readFile(join(data, "PG_VERSION"), "utf8")).trim() !== "18") throw Error("数据库版本不兼容。");
  // Snapshot a stopped cluster once before applying new migrations, never overwrite a previous copy.
  const schema = (await readdir(join(root, "migrations"))).filter(n => /^\d+_.*\.sql$/.test(n)).sort().join("\n");
  const stamp = join(home, "schema");
  if (existsSync(stamp) && await readFile(stamp, "utf8") !== schema) {
    if (existsSync(join(data, "postmaster.pid"))) throw Error("请先退出之前的 MonitorBot。");
    const backup = await mkdtemp(join(home, "backup-"));
    await cp(data, join(backup, "database"), { recursive: true, mode: constants.COPYFILE_FICLONE });
    await cp(configPath, join(backup, "local.json"));
  }
  return { stamp, schema };
}

let failed = false;
function service(name, exe, args, env, quitSignal) {
  signal.throwIfAborted();
  const fd = openSync(join(logs, name + ".log"), "a", 0o600);
  let child;
  try {
    child = spawn(exe, args, { cwd: home, env, stdio: ["ignore", fd, fd] });
  } finally { closeSync(fd); }
  const done = new Promise(ok => child.once("close", ok));
  function unexpected() {
    if (!signal.aborted) {
      failed = true;
      console.error(name + " 退出，正在停止本机服务。");
      stop();
    }
  }
  child.once("error", unexpected);
  child.once("exit", unexpected);
  services.push(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill(quitSignal);
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15000);
    await done;
    clearTimeout(timeout);
  });
}

async function waitFor(name, test) {
  const until = Date.now() + 60000;
  while (Date.now() < until) {
    signal.throwIfAborted();
    if (await test().catch(() => false)) return;
    await sleep(150, undefined, { signal });
  }
  throw Error(name + " 启动超时。");
}

async function boot() {
  await checkDisk([home], 300);
  const config = await localConfig();
  // Never send startup requests to another app that occupied a saved port.
  await probe(config.bot);
  await probe(config.web);
  const { stamp, schema } = await prepareDatabase(config.owner);
  const databasePort = await freePort([config.web, config.bot]);
  // No Unix socket in /tmp and no trust authentication. The owner is only used for setup and upgrades.
  service("postgres", join(pg, "postgres"), ["-D", data, "-h", host, "-p", String(databasePort),
    "-k", "", "-c", "shared_buffers=32MB"], process.env, "SIGINT");
  const db = (user, password) => `postgresql://${user}:${password}@${host}:${databasePort}/postgres`;
  const ownerUrl = db("monitor_owner", config.owner);
  const appUrl = db("monitor_app", config.app);
  const pool = new Pool({ connectionString: ownerUrl, max: 1, connectionTimeoutMillis: 1200 });
  try {
    await waitFor("PostgreSQL", async () => (await pool.query("SELECT 1")).rowCount === 1);
    const existing = await pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'monitor_app'");
    if (!existing.rowCount) {
      await run(process.execPath, [join(root, "server/db-app-role.ts")], {
        cwd: root, signal, env: { ...process.env, DATABASE_URL: appUrl, MONITOR_HOME: home,
          MONITOR_MIGRATION_DATABASE_URL: ownerUrl, MONITOR_APP_DB_PASSWORD: config.app },
      });
    }
  } finally { await pool.end(); }

  const origin = `http://${host}:${config.bot}`;
  const hook = await freePort([config.web, config.bot, databasePort]);
  service("engine", process.execPath, [join(engine, "server/index.js")], {
    ...process.env, OMB_PORT: String(config.bot), OMB_WEBHOOK_PORT: String(hook),
    OMB_STATIC_DIR: join(engine, "ui"), OMB_DATA_DIR: join(home, "engine"),
    OMB_RESOURCES_PATH: engine, OMB_BROWSER_LEGACY_SHELL: "1",
    OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0",
  }, "SIGTERM");
  await waitFor("OpenMausBot", async () => {
    const r = await fetch(origin + "/api/instances", {
      headers: { Origin: origin }, redirect: "error", signal: AbortSignal.timeout(2500),
    });
    return r.ok && Array.isArray((await r.json()).instances);
  });
  signal.throwIfAborted();
  return start({ ...process.env, MONITOR_HOME: home, HOST: host, PORT: String(config.web),
    DATABASE_URL: appUrl, MONITOR_MIGRATION_DATABASE_URL: ownerUrl, MONITOR_REQUIRE_APP_ROLE: "1",
    MONITOR_TASKS_BASE_URL: origin,
  }, {
    signal,
    async open(link) {
      if (signal.aborted) return false;
      if (!link.startsWith(`http://${host}:${config.web}/?launch=`)) throw Error("没有取得本机会话。");
      await writeFile(stamp + ".new", schema);
      await rename(stamp + ".new", stamp);
      // Private pipe to Swift, never argv, logs or a file.
      process.stdout.write(JSON.stringify({ link }) + "\n");
      return true;
    },
  });
}

await mkdir(logs, { recursive: true, mode: 0o700 });
if (!(await acquireLock(lock)).ok) {
  console.error("MonitorBot 已在运行。");
  process.exit(2);
}
try {
  process.exitCode = await boot();
} catch (error) {
  if (!signal.aborted) {
    console.error("启动失败", error.code || error.message);
    process.exitCode = error.code === "EADDRINUSE" ? 3 : 1;
  }
} finally {
  stop();
  await Promise.all(services.map(close => close()));
  await releaseLock(lock);
  process.stdin.pause();
  if (failed) process.exitCode = 1;
}
