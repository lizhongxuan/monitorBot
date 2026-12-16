import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { localScope } from "../monitor/personal.ts";
import { isDisposableTestDatabaseUrl } from "../monitor/test-database.ts";

// PA-18 end to end: real launcher processes, real server and worker, a
// disposable schema and a local stand-in for OpenMausBot. Never the user's
// instance on 28799, never ~/Library/LaunchAgents.
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const LAUNCHER = resolve(import.meta.dirname, "launcher.ts");
const scope = localScope("local");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function alive(pid: number | undefined) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function until<T>(what: string, probe: () => Promise<T | undefined | false> | T | undefined | false, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await sleep(100);
  }
}
async function freePort() {
  const s = createNetServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = (s.address() as { port: number }).port;
  await new Promise(r => s.close(r));
  return port;
}

// The subset of OpenMausBot the task runner uses. posts records every send
// attempt as received, before any de-duplication.
function fakeOpenMausBot() {
  type Line = { id: string; at: number; role: string; kind: string; sendId?: string; text?: string; turnId?: string;
    requestMessageId?: string; turnTerminal?: boolean; turnSucceeded?: boolean; tool?: object };
  const threads = new Map<string, { id: string; state: string; lines: Line[]; sendIds: Set<string> }>();
  const byTaskSend = new Map<string, string>();
  const posts: string[] = [];
  const held: ServerResponse[] = [];
  const opt = { hold: false };
  let n = 0;
  const bot = { id: "dev", name: "开发助手", approvalMode: "ask", browser: true, browserProfile: "guest", modelSelection: { instanceId: "local", model: "demo" } };
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    const path = url.pathname.replace(/^\/api\//, "");
    let body = "";
    for await (const c of req) body += c;
    const input = body ? JSON.parse(body) : {};
    const json = (v: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
    if (req.method === "GET" && path === "bots/dev" && url.searchParams.get("messages") === "0") {
      const tasks = [...threads.values()].map(t => ({ threadId: t.id, busy: t.state === "running" }));
      return json({ bot: { ...bot, busy: tasks.some(t => t.busy), tasks } });
    }
    if (req.method === "POST" && path === "bots/dev/tasks") {
      const id = byTaskSend.get(input.sendId) ?? "th" + (++n);
      if (!threads.has(id)) { threads.set(id, { id, state: "idle", lines: [], sendIds: new Set() }); byTaskSend.set(input.sendId, id); }
      return json({ task: { threadId: id } });
    }
    let m = /^threads\/([\w-]+)\/job$/.exec(path);
    if (req.method === "GET" && m && !url.search) return json({ now: Date.now() - 5 });
    if (req.method === "GET" && m) {
      const t = threads.get(m[1]!)!;
      return json({ threadId: t.id, state: t.state, nodes: [], roots: [], conversation: { busy: t.state === "running" } });
    }
    m = /^threads\/([\w-]+)\/messages$/.exec(path);
    if (req.method === "GET" && m) return json({ messages: threads.get(m[1]!)!.lines, hasMore: false });
    if (req.method === "POST" && path === "bots/dev/messages") {
      posts.push(input.sendId);
      const t = threads.get(input.threadId)!;
      const line: Line = { id: "u" + (++n), at: Date.now(), role: "user", kind: "text", sendId: input.sendId, text: input.text };
      if (!t.sendIds.has(input.sendId)) {
        t.sendIds.add(input.sendId);
        t.lines.push(line, { id: "b" + (++n), at: Date.now(), role: "bot", kind: "activity", requestMessageId: line.id,
          turnId: "turn-" + n, tool: { name: "think", ok: true, input: "{}" } });
        t.state = "running";
      }
      if (opt.hold) { held.push(res); return; }
      return json({ threadId: t.id, message: line }, 202);
    }
    json({ error: "unexpected" }, 404);
  });
  return {
    server, threads, posts, opt,
    release: () => { for (const r of held.splice(0)) r.destroy(); },
    finish(threadId: string) {
      const t = threads.get(threadId)!;
      const user = t.lines.findLast(l => l.role === "user")!;
      t.state = "completed";
      t.lines.push({ id: "r" + (++n), at: Date.now(), role: "bot", kind: "text", requestMessageId: user.id, turnTerminal: true, turnSucceeded: true, text: "完成" });
    },
  };
}

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl) || process.platform === "win32")("PA-18 launcher processes", () => {
  const schema = "pa18_run_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const fake = fakeOpenMausBot();
  const launched: ChildProcess[] = [];
  let dir = "";
  let env: NodeJS.ProcessEnv = {};
  let base = "";
  let localCookie = "";

  function launch(command = "start", extra: string[] = []) {
    const child = spawn(process.execPath, ["--experimental-strip-types", LAUNCHER, command, ...extra], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", d => { out += d; });
    child.stderr!.on("data", d => { out += d; });
    launched.push(child);
    return { child, output: () => out, exited: once(child, "exit").then(([code]) => code as number | null) };
  }
  const ready = (l: ReturnType<typeof launch>) => until("launcher ready", () => {
    if (l.child.exitCode !== null) throw new Error("launcher exited early: " + l.output());
    const m = /ready (\{.*\})/.exec(l.output());
    return m ? JSON.parse(m[1]!) as { url: string; server: number; worker: number; openMausBot: string } : undefined;
  }, 60_000);
  const lock = () => readFile(join(dir, "home", "launcher.lock"), "utf8").then(t => JSON.parse(t), () => undefined);
  const browserLines = () => readFile(join(dir, "browser.txt"), "utf8").then(t => t.trim().split("\n"), () => [] as string[]);

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    fake.server.listen(0, "127.0.0.1");
    await once(fake.server, "listening");
    dir = await mkdtemp(join(tmpdir(), "pa18-run-"));
    await mkdir(join(dir, "workspace"));
    const opener = join(dir, "open.sh");
    // R5 line S: the URL comes on stdin, never as an argument (ps would show it); record both to prove it.
    await writeFile(opener, `#!/bin/sh\nread url\necho "$url" >> "${join(dir, "browser.txt")}"\necho "$#:$*" >> "${join(dir, "argv.txt")}"\n`);
    await chmod(opener, 0o755);
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    env = {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "development", HOST: "127.0.0.1", PORT: String(port),
      DATABASE_URL: databaseUrl + (databaseUrl!.includes("?") ? "&" : "?") + "options=" + encodeURIComponent("-c search_path=" + schema),
      MONITOR_TASKS_BASE_URL: "http://127.0.0.1:" + (fake.server.address() as { port: number }).port,
      MONITOR_HOME: join(dir, "home"), MONITOR_BROWSER_COMMAND: opener, MONITOR_WORKSPACE_ROOT: join(dir, "workspace"), WORKER_POLL_MS: "100",
      // R7: sub-Bots are the personal default; this test is about a main-Bot task's send.
      MONITOR_MANAGED_BOTS: "0",
    };
  });

  afterAll(async () => {
    for (const c of launched) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
    const held = await lock();
    for (const pid of [held?.server, held?.worker]) if (alive(pid)) process.kill(pid, "SIGKILL");
    await sleep(300);
    fake.release();
    fake.server.close();
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await pool.end(); }
    await rm(dir, { recursive: true, force: true });
  });

  it("starts once, opens the workbench, and a second launch only reopens it", async () => {
    const a = launch();
    const info = await ready(a);
    expect(info.url).toBe(base + "/");
    expect(info.openMausBot).toBe("online");
    expect((await fetch(base + "/readyz")).status).toBe(200);
    // R4 integration: the launcher opens the server's one-time launch link (line D), and no log on disk holds the token.
    const [opened] = await until("the browser", async () => { const l = await browserLines(); return l.length ? l : undefined; });
    expect(opened).toMatch(new RegExp("^" + base + "/\\?launch=[A-Za-z0-9_-]{20,}$"));
    const token = new URL(opened!).searchParams.get("launch")!;
    const serverLog = await readFile(join(dir, "home", "logs", "server.log"), "utf8");
    expect(serverLog).toContain("launch=<已隐藏>");
    expect(serverLog + a.output()).not.toContain(token);
    const browser = { "sec-fetch-site": "same-origin" };
    const csrf = (await (await fetch(base + "/api/monitor/session", { headers: browser })).json() as { csrfToken: string }).csrfToken;
    const claimWith = (t: string) => fetch(base + "/api/monitor/session/claim", { method: "POST",
      headers: { ...browser, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ token: t }) });
    expect((await claimWith(token)).status).toBe(200);
    // One-time: the same link (browser history, a copy) does not work a second time.
    expect((await claimWith(token)).status).toBe(403);
    expect(await readFile(join(dir, "argv.txt"), "utf8")).toBe("0:\n");
    expect(a.output()).toMatch(/数据库就绪：新应用 \d+ 个迁移/);
    expect(a.output()).toMatch(/旧任务只读 \d+ 个/);

    const b = launch();
    expect(await b.exited).toBe(0);
    expect(b.output()).toContain("已在运行");
    // The second launch asks the running launcher, which gets a NEW one-time link from the server over IPC.
    const lines = await until("the reopen", async () => { const l = await browserLines(); return l.length === 2 ? l : undefined; });
    expect(lines[1]).toMatch(new RegExp("^" + base + "/\\?launch=[A-Za-z0-9_-]{20,}$"));
    const second = new URL(lines[1]!).searchParams.get("launch")!;
    expect(second).not.toBe(token);
    expect((await readFile(join(dir, "home", "logs", "server.log"), "utf8")) + a.output() + b.output()).not.toContain(second);
    const claimed = await claimWith(second);
    expect(claimed.status).toBe(200);
    localCookie = claimed.headers.get("set-cookie")!.split(";")[0]!;
    expect((await claimWith(second)).status).toBe(403);
    expect((await lock()).pid).toBe(a.child.pid);
    expect(alive(info.server) && alive(info.worker)).toBe(true);
  }, 90_000);

  it("after the worker is killed mid-send (kill -9), the restarted stack checks the send first and never sends twice", async () => {
    const held = await lock();
    const a = launched[0]!;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org',$1,true),set_config('app.project',$2,true),set_config('app.user',$3,true)",
        [scope.organizationId, scope.projectId, scope.userId]);
      await client.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile) VALUES ($1,$2,$3,$4,'dev',$5)`,
      [scope.organizationId, scope.projectId, scope.userId, env.MONITOR_TASKS_BASE_URL,
        JSON.stringify({ id: "dev", name: "开发助手", instanceId: "local", model: "demo", intensity: "" })]);
      await client.query("COMMIT");
    } finally { client.release(); }
    const session = await (await fetch(base + "/api/monitor/session", { headers: { "sec-fetch-site": "same-origin" } })).json() as { csrfToken: string };
    fake.opt.hold = true;
    // R5 line S: a write needs the cookie of the page that opened the launch link (the script acts as that page).
    const accepted = await fetch(base + "/api/monitor/tasks", { method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken, "sec-fetch-site": "same-origin", cookie: localCookie },
      body: JSON.stringify({ requestId: "pa18-" + randomUUID(), message: "整理本周的测试报告" }) });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    const taskId = (await accepted.json() as { task: { id: string } }).task.id;
    await until("the send to reach the executor", () => fake.posts.length === 1, 30_000)
      .catch(async e => { throw new Error(e.message + "\n" + await readFile(join(dir, "home", "logs", "worker.log"), "utf8")); });

    process.kill(held.worker, "SIGKILL");
    // Tool final audit P2-13: the launcher starts the dead worker again itself (started by hand, MonitorBot used to stay down);
    // the server and the launcher keep running.
    const restarted = await until("a new worker", async () => {
      const l = await lock();
      return l?.worker && l.worker !== held.worker && alive(l.worker) ? l : undefined;
    }, 30_000);
    expect(restarted.server).toBe(held.server);
    expect(restarted.pid).toBe(a.pid);
    expect(a.exitCode).toBeNull();
    fake.release();
    fake.opt.hold = false;

    const worker = await readFile(join(dir, "home", "logs", "worker.log"), "utf8");
    expect(worker).toMatch(/monitor worker startup check \[\{"jobs":\{"tasks":/);
    // R5 line S: the worker entry ran the legacy move and reports it.
    expect(worker).toMatch(/"legacy":\{"totals":\{"sessions":\d+,"goalRuns":\d+,"monitors":/);
    const thread = await until("the thread", () => [...fake.threads.keys()][0], 5_000);
    fake.finish(thread);
    const task = (id: string) => fetch(base + "/api/monitor/tasks/" + id, { headers: { cookie: localCookie } })
      .then(r => r.json() as Promise<{ status: string; attempt: number }>);
    const done = await until("the task to finish", async () => { const t = await task(taskId); return t.status === "DONE" ? t : undefined; }, 60_000);
    expect(done.attempt).toBe(1);
    expect(fake.posts).toHaveLength(1);
  }, 150_000);

  it("kill -9 of the launcher stops its children, the next start replaces the stale lock, and stop quits completely", async () => {
    const c = launched.findLast(l => l.exitCode === null && l.signalCode === null)!;
    const held = await lock();
    process.kill(c.pid!, "SIGKILL");
    await until("orphans to stop", () => !alive(held.server) && !alive(held.worker), 30_000);
    expect((await lock()).pid).toBe(c.pid);

    const d = launch();
    const info = await ready(d);
    expect((await lock()).pid).toBe(d.child.pid);
    const stop = launch("stop");
    expect(await stop.exited).toBe(0);
    expect(stop.output()).toContain("已完全退出");
    expect(await d.exited).toBe(0);
    expect(alive(info.server) || alive(info.worker)).toBe(false);
    expect(await lock()).toBeUndefined();
    const status = launch("status");
    expect(await status.exited).toBe(3);
  }, 120_000);

  it("uninstall removes the launcher state and a LaunchAgent in a temporary folder", async () => {
    const agents = join(dir, "agents");
    const label = "com.monitorbot.pa18-" + randomUUID().slice(0, 8);
    await mkdir(agents);
    await writeFile(join(agents, label + ".plist"), "<plist/>");
    const u = launch("uninstall", ["--label", label, "--dir", agents]);
    expect(await u.exited).toBe(0);
    await expect(readFile(join(agents, label + ".plist"))).rejects.toThrow();
    await expect(readFile(join(dir, "home", "logs", "server.log"))).rejects.toThrow();
  }, 30_000);
});
