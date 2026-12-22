// A disposable, isolated real chain: MonitorBot (server + worker) -> its own OpenMausBot -> DeepSeek.
// Nothing here touches the daily MonitorBot (4170 / db monitorbot), the daily OpenMausBot (28799/28800)
// or the user's kiro login: every process gets its own HOME, ports, data folders and a private
// PostgreSQL 18 cluster that is stopped at the end. The DeepSeek key stays in this process: OpenMausBot
// talks to a loopback relay with a one-time token, and the relay adds the key on the way out.
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, mkdir, rm, appendFile, writeFile, readdir, copyFile } from "node:fs/promises";
import { createWriteStream, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

export const ROOT = resolve(import.meta.dirname, "../../..");
const require = createRequire(join(ROOT, "package.json"));
const { Pool } = require("pg");
const PG_BIN = process.env.PG18_BIN ?? join(process.env.HOME ?? "", ".monitorbot-pg/pg18/node_modules/@embedded-postgres/darwin-arm64/native/bin");
const PATH = "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";
export const sha = v => createHash("sha256").update(typeof v === "string" || Buffer.isBuffer(v) ? v : JSON.stringify(v)).digest("hex");

/**
 * OpenCode (a local agent with file tools, run by OpenMausBot's opencodeGo driver) pointed at the relay only.
 * Its hosted providers are switched off, so a sub-Bot can never be planned onto a free hosted tier.
 */
export function openCodeConfig(relayUrl, token, reviewCommands = false) {
  // shortcut: only the flash model; deepseek-v4-pro stalled a tool turn past 170 s in run r02.
  const models = Object.fromEntries((process.env.FLYA_SUB_MODELS ?? "deepseek-flash").split(",").map(id => [id, { name: id, tool_call: true, limit: { context: 128000, output: 16000 } }]));
  return { $schema: "https://opencode.ai/config.json", enabled_providers: ["flya"], autoupdate: false, share: "disabled",
    permission: { external_directory: "deny", webfetch: "deny", websearch: "deny", bash: reviewCommands ? "ask" : "deny" },
    provider: { flya: { npm: "@ai-sdk/openai-compatible", name: "DeepSeek (relay)", options: { baseURL: relayUrl, apiKey: token }, models } } };
}

const listen = async (server) => { server.listen(0, "127.0.0.1"); await once(server, "listening"); return server.address().port; };
export const freePort = async () => { const s = createServer(); const p = await listen(s); await new Promise(r => s.close(r)); return p; };

/** Poll until fn returns a truthy value (no fixed sleeps); throws with label on timeout. */
export async function until(label, fn, { timeout = 60_000, every = 250 } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(every);
  }
  throw new Error(`timeout: ${label}${last ? " (" + (last.message ?? last) + ")" : ""}`);
}

function run(cmd, args, { env, cwd, log }) {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", d => { out += d; });
    p.stderr.on("data", d => { out += d; });
    p.on("error", fail);
    p.on("exit", code => { if (log) appendFile(log, `$ ${cmd} ${args.join(" ")}\n${out}\n`).catch(() => undefined); code === 0 ? ok(out) : fail(new Error(`${cmd} exited ${code}: ${out.slice(-600)}`)); });
  });
}

function daemon(name, cmd, args, { env, cwd, logs, onLine }) {
  const file = createWriteStream(join(logs, name + ".log"), { flags: "a" });
  const p = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  for (const s of [p.stdout, p.stderr]) s.on("data", d => {
    // shortcut: launch links and tokens never reach the log file.
    const text = String(d).replace(/([?&]launch=)[A-Za-z0-9_-]+/g, "$1<hidden>");
    file.write(text);
    if (onLine) for (const line of String(d).split("\n")) onLine(line);
  });
  p.on("error", e => file.write(`\n[spawn error ${e.message}]\n`));
  p.on("exit", code => file.write(`\n[exit ${code}]\n`));
  return p;
}

async function stop(p, ms = 8000) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return;
  p.kill("SIGTERM");
  await Promise.race([once(p, "exit"), sleep(ms)]);
  if (p.exitCode === null && p.signalCode === null) { p.kill("SIGKILL"); await once(p, "exit").catch(() => undefined); }
}

/**
 * Start everything, run work(ctx), stop everything. ctx: { url, page, sql, omb, ws, relay, out, logs, browser }.
 * keep=true leaves the stack up after work (for a manual look); the caller then calls ctx.close().
 */
export async function withStack(out, work, options = {}) {
  assert(process.env.DEEPSEEK_API_KEY, "run with --env-file=<main workspace>/.env (DeepSeek key only read from there)");
  const omb = process.env.OMB_SOURCE;
  assert(omb, "set OMB_SOURCE to the local OpenMausBot source or bundle resources (read-only)");
  const fromSource = existsSync(join(omb, "server/index.ts"));
  const entrypoint = join(omb, fromSource ? "server/index.ts" : "server/index.js");
  const webRoot = join(omb, fromSource ? "dist" : "ui");
  assert(existsSync(entrypoint), "missing OpenMausBot server");
  if (options.compareNativeUI) assert(existsSync(join(webRoot, "index.html")), "missing OpenMausBot client");
  assert(existsSync(join(ROOT, "dist/web/index.html")), "run npm run build first (the page is served from dist/web)");
  const tmp = await mkdtemp("/tmp/flya-");
  const logs = join(out, "logs");
  await mkdir(logs, { recursive: true });
  const procs = {};
  const pidFile = join(out, "pids.txt");
  let cleaned = false;
  // A kill of this harness still stops every child and drops the database.
  const onSignal = () => { cleanup().finally(() => process.exit(130)); };
  process.once("SIGTERM", onSignal); process.once("SIGINT", onSignal);
  let pool, browser, relay;
  const records = [];
  const ctx = { out, logs, tmp, records };
  try {
    // 1. Private PostgreSQL 18 (trust auth on 127.0.0.1 only, socket in our own folder).
    const pg = join(tmp, "pg"), pgPort = await freePort();
    await run(join(PG_BIN, "initdb"), ["-D", pg, "-U", "flya_owner", "--auth=trust", "-E", "UTF8", "--locale=C", "--no-sync"], { env: { PATH, LANG: "C" }, log: join(logs, "pg-setup.log") });
    await run(join(PG_BIN, "pg_ctl"), ["-D", pg, "-l", join(logs, "postgres.log"), "-w", "-o", `-p ${pgPort} -k ${tmp} -c listen_addresses=127.0.0.1 -c fsync=off`, "start"], { env: { PATH, LANG: "C" }, log: join(logs, "pg-setup.log") });
    ctx.pg = { dir: pg, port: pgPort };
    const db = options.db ?? "flya_e2e_test";
    const admin = new Pool({ connectionString: `postgres://flya_owner@127.0.0.1:${pgPort}/postgres`, max: 1 });
    await admin.query(`CREATE DATABASE ${db}`);
    await admin.end();
    const ownerUrl = `postgres://flya_owner@127.0.0.1:${pgPort}/${db}`;
    const appPassword = randomBytes(18).toString("base64url");
    const appUrl = `postgres://monitor_app:${appPassword}@127.0.0.1:${pgPort}/${db}`;
    ctx.db = { name: db, ownerUrl, appUrl };
    const base = { PATH, LANG: "en_US.UTF-8", TZ: "Asia/Shanghai" };
    await run(process.execPath, ["--experimental-strip-types", "server/migrate.ts"], { cwd: ROOT, env: { ...base, HOME: tmp, DATABASE_URL: ownerUrl, NODE_ENV: "production" }, log: join(logs, "migrate.log") });
    await run(process.execPath, ["--experimental-strip-types", "server/db-app-role.ts"], { cwd: ROOT, env: { ...base, HOME: tmp, DATABASE_URL: ownerUrl, NODE_ENV: "production", MONITOR_APP_DB_PASSWORD: appPassword }, log: join(logs, "migrate.log") });
    pool = new Pool({ connectionString: ownerUrl, max: 4 });
    ctx.sql = async (text, values = []) => (await pool.query(text, values)).rows;

    // 2. The relay: OpenMausBot's only way to the model. Records every call (hashes and ids, not prompts).
    const proxyToken = randomUUID();
    relay = createServer(async (req, res) => {
      const rec = { at: new Date().toISOString(), method: req.method, url: req.url };
      try {
        // A local engine probe, never a model call. Do not forward it or ask it for credentials.
        if (req.method === "GET" && req.url === "/api/version") {
          rec.localProbe = true;
          res.writeHead(404); res.end(); return;
        }
        // The error message never repeats the token (it ended up in relay.jsonl before).
        assert(req.headers.authorization === "Bearer " + proxyToken, "wrong or missing relay token");
        assert(["/v1/models", "/v1/chat/completions"].includes(req.url.split("?")[0]), "unexpected route " + req.url);
        const chunks = [];
        for await (const c of req) chunks.push(c);
        let body = Buffer.concat(chunks);
        if (req.method === "POST") {
          // Driver banners may include absolute installation paths. Keep them local too.
          const clean = body.toString().replace(/\/Users\/[^\s"\\,;`<>]+/g, "/tmp/test-install");
          body = Buffer.from(clean);
          const obj = JSON.parse(clean);
          Object.assign(rec, { model: obj.model, messages: obj.messages?.length, tools: obj.tools?.length ?? 0, stream: !!obj.stream, requestHash: sha(body) });
          // Synthetic-only guard: nothing that looks like an attachment or a home path leaves this machine.
          assert(Array.isArray(obj.messages) && obj.messages.every(m => m.content == null || typeof m.content === "string" ||
            (Array.isArray(m.content) && m.content.every(part => part.type === "text" && typeof part.text === "string"))), "only text messages allowed");
          assert(!/data:[^"]*;base64|image_url"|input_file"|file_data"/.test(clean), "attachment-like content");
          // S9 (late receipt): a scenario may hold one model call until it releases it. ctx.hold = { match(obj, text), released }.
          const h = ctx.hold;
          if (h && !h.taken && await h.match(obj, body.toString())) {
            h.taken = true;
            h.heldAt = rec.heldAt = new Date().toISOString();
            res.on("close", () => { if (!res.writableEnded) h.callerGoneAt ??= new Date().toISOString(); });
            await h.released;
            h.releasedAt = rec.releasedAt = new Date().toISOString();
            if (h.callerGoneAt) { rec.callerGoneAt = h.callerGoneAt; return; }
          }
        }
        const upstream = await fetch("https://api.deepseek.com" + req.url, { method: req.method, redirect: "error",
          headers: { Authorization: "Bearer " + process.env.DEEPSEEK_API_KEY, "content-type": "application/json" },
          ...(req.method === "POST" ? { body } : {}), signal: AbortSignal.timeout(600_000) });
        rec.http = upstream.status;
        res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
        const data = [];
        for await (const block of upstream.body) { data.push(block); res.write(block); }
        res.end();
        const raw = Buffer.concat(data).toString();
        let said = "";
        for (const line of rec.stream ? raw.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()) : [raw]) {
          if (!line || line === "[DONE]") continue;
          let item; try { item = JSON.parse(line); } catch { continue; }
          if (item.id) rec.completionId = item.id;
          if (item.model) rec.returnedModel = item.model;
          if (item.usage) rec.usage = { in: item.usage.prompt_tokens, out: item.usage.completion_tokens };
          if (item.choices?.[0]?.finish_reason) rec.finish = item.choices[0].finish_reason;
          if (item.data && req.url.startsWith("/v1/models")) rec.models = item.data.map(m => m.id);
          said += item.choices?.[0]?.delta?.content ?? item.choices?.[0]?.message?.content ?? "";
        }
        // Optional diagnostic for the isolated schedule test. Never log the prompt or reply.
        if (options.traceChoices && rec.tools === 0 && said) {
          try {
            const choice = JSON.parse(said);
            if (choice?.action || typeof choice?.valid === "boolean")
              rec.choice = { action: choice.action, kinds: choice.items?.map(item => item.kind), valid: choice.valid, service: choice.service };
          } catch { /* not a structured routing receipt */ }
        }
        // Probes Pa2/Pb (R3b follow-up): the routing planner's own output, kept as it answered (synthetic tables only).
        // Its thread is deleted once it has answered (retirePlanner), so this is the one place it can be read back.
        const last = req.method === "POST" ? JSON.parse(body).messages?.findLast(m => m.role === "user") : undefined;
        const asked = typeof last?.content === "string" ? last.content : (last?.content ?? []).map(p => p.text ?? "").join("");
        if (/为主助手决定如何回复用户|只判断两条请求的交付关系/.test(asked)) {
          // The prompt's facts are its last line that parses as a JSON object with 新消息 (the review prompt has 新消息 too).
          const facts = asked.split("\n").reverse().map(l => { try { return JSON.parse(l); } catch { return undefined; } })
            .find(o => o && typeof o === "object" && "新消息" in o);
          appendFile(join(out, "planner.jsonl"), JSON.stringify({ at: rec.at, completionId: rec.completionId, newMessage: facts?.新消息,
            rechecked: asked.includes("上次未通过校验"), tasks: facts?.任务?.map(t => [t.序号, t.title, t.status]),
            files: facts?.已交付文件?.map(f => [f.文件序号, f.文件名, f.原任务状态]), shortAnswer: !!facts?.答复资料, output: said }) + "\n").catch(() => undefined);
        }
      } catch (err) {
        rec.error = String(err?.message ?? err).slice(0, 200);
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end('{"error":{"message":"relay failure"}}');
      } finally {
        rec.endAt = new Date().toISOString();
        records.push(rec);
        appendFile(join(out, "relay.jsonl"), JSON.stringify(rec) + "\n").catch(() => undefined);
      }
    });
    const relayPort = await listen(relay);

    // 3. Our own OpenMausBot (source read-only), own HOME/data/ports, only the relay as model service.
    const ombHome = join(tmp, "omb-home"); await mkdir(join(ombHome, ".config/opencode"), { recursive: true });
    // Sub-Bots need an agent with file tools in the task folder; OpenCode gets DeepSeek through the same relay.
    await writeFile(join(ombHome, ".config/opencode/opencode.json"), JSON.stringify(openCodeConfig(`http://127.0.0.1:${relayPort}/v1`, proxyToken, options.reviewCommands === true)), { mode: 0o600 });
    const ombPort = await freePort(), ombHook = await freePort();
    const model = options.model ?? process.env.FLYA_MODEL ?? "deepseek-chat";
    procs.omb = daemon("openmausbot", process.execPath, ["--experimental-strip-types", entrypoint], { cwd: ombHome, logs,
      env: { ...base,
        // Optional reference UI, only on this disposable server and private test profile.
        ...(options.compareNativeUI ? { OMB_STATIC_DIR: webRoot } : {}),
        ...(options.ombResources ? {
          // Use the installed bundle's own headless shell in the disposable HOME.
          OMB_RESOURCES_PATH: options.ombResources, OMB_BROWSER_LEGACY_SHELL: "1",
        } : {}),
        HOME: ombHome, TMPDIR: ombHome, OMB_DATA_DIR: join(tmp, "omb-data"), OMB_PORT: String(ombPort), OMB_WEBHOOK_PORT: String(ombHook),
        OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0",
        OPENAI_COMPAT_URL: `http://127.0.0.1:${relayPort}/v1`, OPENAI_COMPAT_MODEL: model, OPENAI_COMPAT_API_KEY: proxyToken } });
    await appendFile(pidFile, `omb ${procs.omb.pid} ${ombHome}\n`);
    const ombOrigin = `http://127.0.0.1:${ombPort}`;
    ctx.omb = { origin: ombOrigin, port: ombPort, hook: ombHook, model };
    const listed = await until("OpenMausBot up", async () => { const r = await fetch(ombOrigin + "/api/instances", { headers: { Origin: ombOrigin } }); return r.ok && r.json(); }, { timeout: 120_000, every: 400 });
    // Only the relay may answer: any other engine this machine offers (a free OpenCode tier, a CLI on PATH) is hidden
    // in this private OpenMausBot, so no sub-Bot is ever planned onto it.
    const hidden = [];
    for (const i of listed.instances ?? []) {
      if (["openaiCompat", "opencodeGo"].includes(i.instanceId) || i.snapshot?.state !== "available") continue;
      const r = await fetch(ombOrigin + "/api/instances/" + i.instanceId, { method: "PATCH", headers: { Origin: ombOrigin, "content-type": "application/json" }, body: JSON.stringify({ hidden: true }) });
      hidden.push(i.instanceId + ":" + r.status);
    }
    await appendFile(join(logs, "openmausbot-instances.log"), JSON.stringify({ instances: (listed.instances ?? []).map(i => [i.instanceId, i.driverKind, i.snapshot?.state]), hidden }) + "\n");

    // 3b. S9b (late receipt): MonitorBot reaches OpenMausBot through this view proxy. A scenario may freeze what
    // MonitorBot reads of one thread (ctx.freeze = { thread, at }): its lines after `at` are left out and its job and
    // bot task stay busy, until the scenario clears ctx.freeze. That is the real race: the old run has finished
    // upstream and MonitorBot has not read it yet. Everything else passes through unchanged.
    const view = createServer((req, res) => {
      const f = ctx.freeze, url = req.url ?? "/";
      const rewrite = !!f && req.method === "GET" && (url.startsWith(`/api/threads/${f.thread}/`) || /^\/api\/bots\/[^/?]+\?/.test(url));
      const headers = { ...req.headers, host: `127.0.0.1:${ombPort}`, ...(req.headers.origin ? { origin: ombOrigin } : {}) };
      const up = httpRequest({ host: "127.0.0.1", port: ombPort, method: req.method, path: url, headers }, upRes => {
        if (!rewrite) { res.writeHead(upRes.statusCode ?? 502, upRes.headers); upRes.pipe(res); return; }
        const chunks = [];
        upRes.on("data", c => chunks.push(c));
        upRes.on("end", () => {
          let body = Buffer.concat(chunks);
          try {
            const j = JSON.parse(body.toString());
            if (Array.isArray(j.messages)) {
              const n = j.messages.length;
              j.messages = j.messages.filter(l => !(l.at > f.at));
              f.hidden = Math.max(f.hidden ?? 0, n - j.messages.length);
            }
            if (url.includes("/job?") && j.threadId === f.thread) { j.state = "running"; j.conversation = { ...(j.conversation ?? {}), busy: true }; }
            for (const t of j.bot?.tasks ?? []) if (t.threadId === f.thread) t.busy = true;
            body = Buffer.from(JSON.stringify(j));
            f.reads = (f.reads ?? 0) + 1;
          } catch { /* not JSON: as it is */ }
          const h = { ...upRes.headers }; delete h["content-length"]; delete h["transfer-encoding"];
          res.writeHead(upRes.statusCode ?? 502, { ...h, "content-length": body.length });
          res.end(body);
        });
      });
      up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(up);
    });
    const viewPort = await listen(view);
    ctx.closeView = () => { view.closeAllConnections?.(); view.close(); };

    // 4. MonitorBot server and worker, personal mode, own HOME / MONITOR_HOME / workspace / port.
    const port = await freePort();
    const ws = join(tmp, "workspace"), mhome = join(tmp, "monitor-home"), home = join(tmp, "home");
    await mkdir(ws); await mkdir(mhome); await mkdir(home);
    ctx.ws = ws;
    const menv = { ...base, HOME: home, TMPDIR: tmp, NODE_ENV: "production", HOST: "127.0.0.1", PORT: String(port), DATABASE_URL: appUrl,
      MONITOR_SANDBOX_FALLBACK: "",
      MONITOR_REQUIRE_APP_ROLE: "1", MONITOR_HOME: mhome, MONITOR_WORKSPACE_ROOT: ws, MONITOR_TASKS_BASE_URL: `http://127.0.0.1:${viewPort}`, ...(options.env ?? {}) };
    let link;
    procs.server = daemon("server", process.execPath, ["--experimental-strip-types", "server/main.ts"], { cwd: ROOT, env: menv, logs,
      onLine: l => { const m = /http:\/\/127\.0\.0\.1:\d+\/\?launch=[A-Za-z0-9_-]+/.exec(l); if (m) link = m[0]; } });
    await appendFile(pidFile, `server ${procs.server.pid} ${ROOT}\n`);
    // Route-only probes inspect queue receipts without executing the synthetic jobs.
    if (!options.routingOnly) {
      procs.worker = daemon("worker", process.execPath, ["--experimental-strip-types", "server/worker.ts"], { cwd: ROOT, env: menv, logs });
      await appendFile(pidFile, `worker ${procs.worker.pid} ${ROOT}\n`);
    }
    await until("MonitorBot up", () => link, { timeout: 90_000 });
    ctx.url = `http://127.0.0.1:${port}`;
    ctx.restartWorker = async () => {
      await stop(procs.worker);
      procs.worker = daemon("worker", process.execPath, ["--experimental-strip-types", "server/worker.ts"], { cwd: ROOT, env: menv, logs });
      await appendFile(pidFile, `worker ${procs.worker.pid} ${ROOT}\n`);
    };

    // 5. A real browser on the launch link (the user's way in).
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
    browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome", headless: true });
    ctx.browser = browser;
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "zh-CN", timezoneId: "Asia/Shanghai" })).newPage();
    page.setDefaultTimeout(30_000);
    ctx.pageErrors = [];
    page.on("pageerror", e => ctx.pageErrors.push(e.message));
    await page.goto(link + "#chat/main");
    ctx.page = page;
    ctx.api = (path, body, method) => page.evaluate(async ([path, body, method]) => {
      const s = await (await fetch("/api/monitor/session")).json();
      const r = await fetch("/api/monitor/" + path, body === undefined && !method ? {} : { method: method ?? "POST",
        headers: { "Content-Type": "application/json", "x-csrf-token": s.csrfToken }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => null) };
    }, [path, body, method]);
    return await work(ctx);
  } finally {
    await cleanup();
  }
  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    process.off("SIGTERM", onSignal); process.off("SIGINT", onSignal);
    {
      await browser?.close().catch(() => undefined);
      await stop(procs.worker); await stop(procs.server); await stop(procs.omb);
      relay?.closeAllConnections?.(); relay?.close(); ctx.closeView?.();
      // R3 P3-3: the task folders go with <tmp> below, so each revision's result.json is kept first: the copy kept at
      // its pass (the delivery snapshot's kept folder) and the folder's file as it is now, under results/<receipt>/.
      if (pool) {
        const told = await pool.query(`SELECT t.receipt,t.workspace_path AS ws,s.revision,s.kept FROM monitor_tasks t
            LEFT JOIN monitor_delivery_snapshots s ON s.task_id=t.id ORDER BY t.receipt,s.revision`).then(r => r.rows).catch(() => []);
        for (const r of told) {
          const dir = join(out, "results", r.receipt);
          await mkdir(dir, { recursive: true });
          for (const name of ["result.json", "等价样本.json"]) {
            const prefix = name === "result.json" ? "" : "equivalent-";
            if (r.kept) await copyFile(join(r.kept, name), join(dir, prefix + `r${r.revision}-passed.json`)).catch(() => undefined);
            if (r.ws) await copyFile(join(r.ws, name), join(dir, prefix + "now.json")).catch(() => undefined);
          }
        }
        await appendFile(pidFile, `kept results of ${new Set(told.map(r => r.receipt)).size} tasks\n`).catch(() => undefined);
      }
      // R2c: before the cluster stops, C's read-only reconciliation (db mode, as monitor_app) runs on this run's database:
      // once as of now (what is known, nothing matured yet) and once as of 8 days later (every hand-over judged S/F/U/X).
      if (ctx.db?.appUrl && pool) {
        const members = await pool.query(`SELECT DISTINCT organization_id::text AS o, project_id::text AS p, user_id AS u FROM monitor_tasks`)
          .then(r => r.rows).catch(() => []);
        const later = new Date(Date.now() + 8 * 86_400_000).toISOString();
        for (const [i, m] of members.entries()) for (const [suffix, asOf] of [["", null], ["-matured", later]]) {
          const name = `reconcile${members.length > 1 ? "-" + (i + 1) : ""}${suffix}`;
          await run(process.execPath, ["--experimental-strip-types", "tests/monitor/flywheel-reconcile.mjs", "db", join(out, name), ...(asOf ? [asOf] : [])],
            { cwd: ROOT, env: { PATH, LANG: "en_US.UTF-8", FLYWHEEL_DATABASE_URL: ctx.db.appUrl, FLYWHEEL_MEMBER: `${m.o}/${m.p}/${m.u}` }, log: join(logs, "reconcile.log") })
            .then(() => appendFile(pidFile, `reconciled ${name}\n`), e => appendFile(pidFile, `reconcile failed ${name}: ${String(e.message).slice(0, 300)}\n`));
        }
      }
      await pool?.end().catch(() => undefined);
      // 2026-12-18: the agent running this harness may not remove databases (Kiro Crew policy), so the run stops its
      // private cluster and keeps it, test database included, under <tmp>/pg; everything else in <tmp> is removed.
      // The owner deletes the kept cluster folder (it holds only this run's test data).
      if (ctx.pg) await run(join(PG_BIN, "pg_ctl"), ["-D", ctx.pg.dir, "-m", "fast", "-w", "stop"], { env: { PATH }, log: join(logs, "pg-setup.log") }).catch(() => undefined);
      for (const name of await readdir(tmp).catch(() => [])) if (name !== "pg") await rm(join(tmp, name), { recursive: true, force: true });
      if (ctx.pg) await appendFile(pidFile, `kept stopped cluster ${ctx.pg.dir}${ctx.db ? " (database " + ctx.db.name + ")" : ""}\n`);
      else await rm(tmp, { recursive: true, force: true });
      await appendFile(pidFile, `stopped all ${new Date().toISOString()}\n`).catch(() => undefined);
    }
  }
}
