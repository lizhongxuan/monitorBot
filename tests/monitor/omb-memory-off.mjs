// Memory line L3 on a real OpenMausBot (design §3, D2 A): MonitorBot's planner, main Bot and sub-Bot run with OpenMausBot's
// memory off. Checks, against our own private OpenMausBot (source read-only, own HOME, data folder and ports):
//   1. creating a Bot with settings.memoryEnabled is a 400 (so MonitorBot never sends it on create);
//   2. ensurePlanner creates the planner, then memoryEnabled is false;
//   3. a sub-Bot created as runner.ts does, then verify(check): memoryEnabled is false;
//   4. the main Bot busy with a turn: a memoryEnabled PATCH is a 409, verify("send") still resolves (the send goes on),
//      memory stays on; once idle, the next verify turns it off.
// No model is called: OpenMausBot's only model service is a local stub that lists one model and holds the one chat call
// (that is what keeps the main Bot busy), then answers "OK". Never the daily OpenMausBot (28799/28800) or database.
//   OMB_SOURCE=~/Desktop/bot-project/OpenMausBot node --experimental-strip-types tests/monitor/omb-memory-off.mjs <out dir>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { freePort, until } from "./flywheel-e2e/stack.mjs";
import { mainToolScope, native, verify } from "../../server/routes/monitor/native-bots.ts";
import { ensurePlanner, plannerOf } from "../../server/monitor/managed-bots/runner.ts";
import { nativeSubmit } from "../../server/routes/monitor/native-run.ts";

const omb = process.env.OMB_SOURCE;
assert(omb && existsSync(join(omb, "server/index.ts")), "set OMB_SOURCE to the local OpenMausBot source (read-only)");
const out = resolve(process.argv[2] ?? "/tmp/omb-memory-off");
await mkdir(out, { recursive: true });
const home = await mkdtemp("/tmp/omb-memoff-");
const results = [];
const record = (step, ok, detail) => { results.push({ step, ok, ...detail }); console.log((ok ? "PASS " : "FAIL ") + step, JSON.stringify(detail)); };

// The stub model service: /v1/models lists one model; a chat call is held until released (the main Bot is busy meanwhile).
const MODEL = "stub-model", TOKEN = randomUUID();
let release, held = 0;
const released = new Promise(r => { release = r; });
const stub = createServer(async (req, res) => {
  if (req.headers.authorization !== "Bearer " + TOKEN) { res.writeHead(401); return res.end(); }
  for await (const _ of req) { /* drain */ }
  if (req.url.startsWith("/v1/models")) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: MODEL, object: "model" }] })); }
  held++;
  await released;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ id: "stub", model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "OK" } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: "stub", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  res.end("data: [DONE]\n\n");
});
stub.listen(0, "127.0.0.1"); await once(stub, "listening");
const stubPort = stub.address().port;

const port = await freePort(), hook = await freePort(), origin = "http://127.0.0.1:" + port;
const log = createWriteStream(join(out, "openmausbot.log"));
const child = spawn(process.execPath, ["--experimental-strip-types", join(omb, "server/index.ts")], { cwd: home, stdio: ["ignore", "pipe", "pipe"],
  env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", HOME: home, TMPDIR: home, OMB_DATA_DIR: join(home, "data"), OMB_PORT: String(port),
    OMB_WEBHOOK_PORT: String(hook), OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0",
    OPENAI_COMPAT_URL: `http://127.0.0.1:${stubPort}/v1`, OPENAI_COMPAT_MODEL: MODEL, OPENAI_COMPAT_API_KEY: TOKEN } });
child.stdout.pipe(log); child.stderr.pipe(log);
const raw = (path, body, method = "POST") => fetch(origin + "/api/" + path, { method, headers: { Origin: origin, "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body) });
const bot = async id => (await native(origin, "bots/" + id + "?messages=0", undefined, "GET")).bot;
try {
  await until("OpenMausBot up", async () => (await raw("instances", undefined, "GET")).ok, { timeout: 120_000, every: 400 });
  const main = { id: randomUUID(), name: "moni", instanceId: "openaiCompat", model: MODEL, intensity: "" };
  const modelSelection = { instanceId: "openaiCompat", model: MODEL };

  // 1. memoryEnabled is not a create setting.
  const refused = await raw("bots", { id: randomUUID(), useDefaults: false, settings: { name: "x", approvalMode: "ask", memoryEnabled: false }, modelSelection, requireAvailableModel: false });
  record("create with settings.memoryEnabled is refused", refused.status === 400, { status: refused.status, body: (await refused.text()).slice(0, 200) });

  // 2. The planner: created without it, PATCHed off.
  const planner = plannerOf(main, "openai-compat", "omb-memoff");
  await ensurePlanner(origin, planner);
  const p = await bot(planner.id);
  record("planner: memoryEnabled false after ensurePlanner", p.memoryEnabled === false, { memoryEnabled: p.memoryEnabled });

  // 3. A sub-Bot made as runner.ts ensureUpstream does, then the check verify.
  const soul = "子 Bot 的工作说明（试验）", cwd = join(home, "sub"); await mkdir(cwd);
  const subId = randomUUID(), toolScope = { allow: ["native:*"], deny: [] };
  await native(origin, "bots", { id: subId, useDefaults: false, settings: { name: "表格导出助手", soul, approvalMode: "ask", browser: false, toolScope, cwd },
    modelSelection, requireAvailableModel: false });
  const subBefore = (await bot(subId)).memoryEnabled;
  const sub = { id: subId, name: "表格导出助手", instanceId: "openaiCompat", model: MODEL, intensity: "",
    managed: { toolScope, cwd, soulHash: createHash("sha256").update(soul).digest("hex") } };
  await verify(origin, sub, null, "check");
  const subAfter = (await bot(subId)).memoryEnabled;
  record("sub-Bot: memory on when made, off after verify", subBefore !== false && subAfter === false, { before: subBefore, after: subAfter });

  // 4. The main Bot: busy with a held turn while memory is on.
  const server = "moni0a1b2c3d";
  await native(origin, "bots", { id: main.id, useDefaults: false, settings: { name: "moni", approvalMode: "ask", browser: true, browserProfile: "guest" },
    modelSelection, requireAvailableModel: false });
  // Sent as the owner's own Bot would be (no main marker), so this send does not touch memory; the stub holds the call.
  const sent = await nativeSubmit(origin, { profile: main, turnId: randomUUID(), thread: null, task: null, message: "只回复 OK", beforeSend: () => {} });
  await until("main Bot busy", async () => held > 0 && (await bot(main.id)).tasks.some(t => t.busy), { timeout: 60_000 });
  const direct = await raw("bots/" + main.id, { memoryEnabled: false }, "PATCH");
  record("main Bot busy: a memoryEnabled PATCH is 409", direct.status === 409, { status: direct.status, body: (await direct.text()).slice(0, 200) });
  const asMain = { ...main, main: { server } };
  let threw;
  try { await verify(origin, asMain, null, "send"); } catch (e) { threw = String(e?.message ?? e); }
  const busyAfter = await bot(main.id);
  record("main Bot busy: verify('send') does not fail, memory stays on for now", !threw && busyAfter.memoryEnabled !== false,
    { threw: threw ?? null, memoryEnabled: busyAfter.memoryEnabled, toolScopeNarrowed: JSON.stringify(busyAfter.toolScope) === JSON.stringify(mainToolScope(server)) });
  release();
  await until("main Bot idle", async () => !(await bot(main.id)).tasks.some(t => t.busy), { timeout: 60_000 });
  await verify(origin, asMain, null, "send");
  const idle = await bot(main.id);
  record("main Bot idle: the next verify turns memory off", idle.memoryEnabled === false, { memoryEnabled: idle.memoryEnabled, thread: !!sent.thread });
} catch (e) {
  record("run", false, { error: String(e?.stack ?? e).slice(0, 600) });
} finally {
  release?.();
  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), new Promise(r => setTimeout(r, 8000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  stub.closeAllConnections?.(); stub.close();
  await writeFile(join(out, "results.json"), JSON.stringify(results, null, 2));
  await rm(home, { recursive: true, force: true });
}
const failed = results.filter(r => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed. ${join(out, "results.json")}`);
process.exit(failed ? 1 : 0);
