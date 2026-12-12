import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";

const botId = "monitorbot-fixture-bot";
const apiKey = "synthetic-monitorbot-fixture-key";
const threads = new Map();
const apiCalls = [];
const processes = [];
let server;
let pendingCrashResponse;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function send(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function bodyJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sameJson(left, right) {
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((value, index) => sameJson(value, right[index]));
  if (left && right && typeof left === "object" && typeof right === "object") {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] && sameJson(left[key], right[key]));
  }
  return left === right;
}

function evaluateCheck(check, evidence) {
  if (check.deterministicStatus) return check.deterministicStatus;
  const actual = evidence?.fields?.[check.field];
  if (actual && typeof actual === "object" && actual.missing === true && Object.keys(actual).length === 1) return "UNKNOWN";
  let matched;
  switch (check.operator) {
    case "exists": matched = actual !== undefined && actual !== null; break;
    case "equals": matched = check.expected !== undefined && sameJson(actual, check.expected); break;
    case "not_equals": matched = check.expected !== undefined && !sameJson(actual, check.expected); break;
    case "contains": matched = Array.isArray(actual)
      ? check.expected !== undefined && actual.some((value) => sameJson(value, check.expected))
      : typeof actual === "string" && typeof check.expected === "string" ? actual.includes(check.expected) : undefined;
      break;
    default: matched = undefined;
  }
  if (matched === undefined) return "UNKNOWN";
  if (!matched) return "NOT_APPLICABLE";
  return check.expectedOutcome ?? "UNKNOWN";
}

function fixtureReply(message) {
  const marker = "INPUT_JSON=";
  const offset = message.lastIndexOf(marker);
  assert(offset >= 0, "Bot prompt did not contain the versioned input contract.");
  const input = JSON.parse(message.slice(offset + marker.length));
  assert(input.contract === "monitor.verdict.v1", "Bot prompt used an unexpected contract.");
  const items = input.checks.map((check) => {
    const evidence = input.evidence.find((item) => item.ruleVersionId === check.ruleVersionId);
    return {
      checkId: check.checkId,
      status: evaluateCheck(check, evidence),
      reason: "Synthetic fixture evaluated the approved condition.",
      evidenceIds: evidence ? [evidence.evidenceId] : [],
    };
  });
  return JSON.stringify({ kind: "verdict", items });
}

async function freePort() {
  const probe = createTcpServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a loopback port.");
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

function launch(args, env, name) {
  const child = spawn(process.execPath, args, { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
  const handle = { child, name, stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => { handle.stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { handle.stderr += String(chunk); });
  processes.push(handle);
  return handle;
}

async function waitFor(condition, description, handles, timeoutMs = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const exited = handles.find((item) => item.child.exitCode !== null);
    if (exited) throw new Error(`${exited.name} exited early: ${exited.stderr || exited.stdout}`);
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function stop(handle) {
  if (!handle || handle.child.exitCode !== null || handle.child.signalCode !== null) return;
  handle.child.kill("SIGINT");
  await Promise.race([
    once(handle.child, "exit").then(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 4_000)),
  ]);
  if (handle.child.exitCode === null) {
    handle.child.kill("SIGKILL");
    await once(handle.child, "exit").catch(() => undefined);
  }
}

async function runScript(scriptPath, baseUrl) {
  const child = spawn(process.execPath, [scriptPath], {
    cwd: process.cwd(),
    env: { ...process.env, MONITOR_BASE_URL: baseUrl },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  const [code] = await once(child, "exit");
  clearTimeout(timer);
  if (code !== 0) throw new Error(`${scriptPath} failed: ${stderr || stdout}`);
  return JSON.parse(stdout.trim());
}

async function main() {
  const localUrl = new URL(process.env.DATABASE_URL ?? "");
  assert(localUrl.protocol === "postgres:" && ["127.0.0.1", "localhost", "[::1]"].includes(localUrl.hostname),
    "This integration smoke test requires a loopback PostgreSQL database.");

  server = createHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== `/hooks/api/bots/${encodeURIComponent(botId)}/messages`) {
      send(response, 404, { error: "not found" });
      return;
    }
    if (request.headers.authorization !== `Bearer ${apiKey}`) {
      apiCalls.push({ method: request.method, authorized: false });
      send(response, 401, { error: "fixture key required" });
      return;
    }
    if (request.method === "POST") {
      const body = await bodyJson(request);
      assert(typeof body.message === "string" && body.message.length > 0, "Bot request message was empty.");
      assert(!body.message.includes(apiKey), "Bot API key leaked into the message prompt.");
      const reply = fixtureReply(body.message);
      const thread = `fixture-thread-${apiCalls.length + 1}`;
      const threadResult = { thread, reply };
      threads.set(thread, threadResult);
      const input = JSON.parse(body.message.slice(body.message.lastIndexOf("INPUT_JSON=") + "INPUT_JSON=".length));
      apiCalls.push({ method: "POST", authorized: true, messageLength: body.message.length, objectRef: input.sourceEvent.objectRef });
      if (String(input.sourceEvent.objectRef).startsWith("lost-")) {
        response.socket?.destroy();
        return;
      }
      if (String(input.sourceEvent.objectRef).startsWith("crash-")) {
        await new Promise((resolve) => {
          pendingCrashResponse = () => {
            try { send(response, 200, { reply, thread }); } catch { /* The worker process was intentionally terminated. */ }
            resolve();
          };
        });
        return;
      }
      if (String(input.sourceEvent.objectRef).startsWith("approval-")) {
        send(response, 202, { thread, status: "needs_approval" });
        return;
      }
      if (String(input.sourceEvent.objectRef).startsWith("invalid-")) {
        send(response, 200, { reply: "not-json", thread });
        return;
      }
      if (String(input.sourceEvent.objectRef).startsWith("pass-")) {
        send(response, 202, { thread, status: "working" });
        return;
      }
      send(response, 200, { reply, thread });
      return;
    }
    if (request.method === "GET") {
      const thread = url.searchParams.get("thread") ?? "";
      const result = threads.get(thread);
      apiCalls.push({ method: "GET", authorized: true, thread });
      if (!result) {
        send(response, 404, { error: "thread not found" });
        return;
      }
      send(response, 200, result);
      return;
    }
    send(response, 405, { error: "method not allowed" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const botAddress = server.address();
  assert(botAddress && typeof botAddress !== "string", "Mock Bot server did not bind to loopback.");
  const botBaseUrl = `http://127.0.0.1:${botAddress.port}`;
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  const botDisabledEnv = {
    ...process.env,
    OPENMAUSBOT_BASE_URL: "",
    OPENMAUSBOT_BOT_ID: "",
    OPENMAUSBOT_API_KEY: "",
  };

  await new Promise((resolve, reject) => {
    const migrate = spawn(process.execPath, ["--experimental-strip-types", "server/migrate.ts"], {
      cwd: process.cwd(), env: botDisabledEnv, stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    migrate.stderr.on("data", (chunk) => { stderr += String(chunk); });
    migrate.once("error", reject);
    migrate.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Database migration failed: ${stderr}`)));
  });

  const apiPort = await freePort();
  const baseUrl = `http://127.0.0.1:${apiPort}`;
  const api = launch(["--experimental-strip-types", "server/main.ts"], {
    ...botDisabledEnv, HOST: "127.0.0.1", PORT: String(apiPort),
  }, "Monitor API");
  await waitFor(async () => {
    try { return (await fetch(`${baseUrl}/healthz`)).ok; } catch { return false; }
  }, "Monitor API healthz", [api]);

  let worker = launch(["--experimental-strip-types", "server/worker.ts"], {
    ...process.env,
    OPENMAUSBOT_BASE_URL: botBaseUrl,
    OPENMAUSBOT_BOT_ID: botId,
    OPENMAUSBOT_API_KEY: apiKey,
  }, "Monitor worker");
  await waitFor(() => worker.stdout.includes("monitor worker ") && worker.stdout.includes(" started "),
    "Monitor worker startup", [api, worker]);

  try {
    const result = await runScript("tests/monitor/e2e-smoke.mjs", baseUrl);
    const load = await runScript("tests/monitor/load/runner.mjs", baseUrl);
    const authResponse = await fetch(`${baseUrl}/api/monitor/fixture-login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ identityId: "fixture-admin" }),
    });
    const session = await authResponse.json();
    const cookie = authResponse.headers.getSetCookie?.()[0]?.split(";")[0];
    assert(authResponse.ok && session.csrfToken && cookie, "Could not create the synthetic admin session for status-path checks.");
    const authHeaders = { cookie, "x-csrf-token": session.csrfToken, "content-type": "application/json" };

    async function createEvent(label) {
      const sourceEventId = `t07-${label}-${randomUUID()}`;
      const objectRef = `${label}-${randomUUID()}`;
      const response = await fetch(`${baseUrl}/api/monitor/sources/${result.fixtureCapabilityId}/events`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          requestId: `t07-${label}-${randomUUID()}`,
          sourceEventId,
          objectType: result.fixtureObjectType,
          objectRef,
          payload: { riskFlag: true, summary: "Synthetic Bot submission state fixture." },
        }),
      });
      const data = await response.json();
      assert(response.status === 202 && data.operationId, `${label} fixture event was not accepted (${response.status}).`);
      return { objectRef, operationId: data.operationId };
    }

    async function operationUntil(operationId, statuses) {
      const started = Date.now();
      while (Date.now() - started < 15_000) {
        const response = await fetch(`${baseUrl}/api/monitor/operations/${operationId}`, { headers: { cookie } });
        const data = await response.json();
        assert(response.ok, `Operation status lookup failed (${response.status}).`);
        if (statuses.includes(data.status)) return data;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`Timed out waiting for operation ${operationId} to reach ${statuses.join("/")}.`);
    }

    const approvalEvent = await createEvent("approval");
    const approvalOperation = await operationUntil(approvalEvent.operationId, ["WAITING_APPROVAL"]);
    const lostEvent = await createEvent("lost");
    const lostOperation = await operationUntil(lostEvent.operationId, ["SUBMIT_UNKNOWN"]);
    const invalidEvent = await createEvent("invalid");
    const invalidOperation = await operationUntil(invalidEvent.operationId, ["DONE"]);
    const extraEvents = (await (await fetch(`${baseUrl}/api/monitor/events`, { headers: { cookie } })).json()).items;
    const invalidRecord = extraEvents.find((item) => item.title.includes(invalidEvent.objectRef));
    assert(invalidOperation.error?.code === "BOT_VERDICT_INVALID" && invalidRecord?.verdict === "UNKNOWN",
      "Malformed Bot JSON was not retained as UNKNOWN.");

    const crashEvent = await createEvent("crash");
    await waitFor(async () => apiCalls.some((item) => item.method === "POST" && item.objectRef === crashEvent.objectRef),
      "Bot accepting a request before a simulated worker crash", [api, worker]);
    const aged = await database.query(
      `UPDATE jobs SET updated_at = clock_timestamp() - interval '2 minutes'
        WHERE operation_id = $1 AND status = 'SUBMITTING'`, [crashEvent.operationId],
    );
    assert(aged.rowCount === 1, "The accepted Bot request was not durably marked SUBMITTING before the simulated crash.");
    worker.child.kill("SIGKILL");
    await once(worker.child, "exit");
    worker = launch(["--experimental-strip-types", "server/worker.ts"], {
      ...process.env,
      OPENMAUSBOT_BASE_URL: botBaseUrl,
      OPENMAUSBOT_BOT_ID: botId,
      OPENMAUSBOT_API_KEY: apiKey,
    }, "Recovered monitor worker");
    await waitFor(() => worker.stdout.includes("monitor worker ") && worker.stdout.includes(" started "),
      "recovered Monitor worker startup", [api, worker]);
    const crashOperation = await operationUntil(crashEvent.operationId, ["SUBMIT_UNKNOWN"]);
    const recoveredEvents = (await (await fetch(`${baseUrl}/api/monitor/events`, { headers: { cookie } })).json()).items;
    const recoveredEvent = recoveredEvents.find((item) => item.title.includes(crashEvent.objectRef));
    assert(recoveredEvent?.verdict === "UNKNOWN", "Worker restart did not persist UNKNOWN for the interrupted Bot result.");

    const postCountAfterUnknown = apiCalls.filter((item) => item.method === "POST" && item.authorized).length;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const postCountAfterWait = apiCalls.filter((item) => item.method === "POST" && item.authorized).length;
    assert(postCountAfterWait === postCountAfterUnknown, "An ambiguous or interrupted Bot POST was automatically resent.");

    const posts = apiCalls.filter((item) => item.method === "POST" && item.authorized);
    const gets = apiCalls.filter((item) => item.method === "GET" && item.authorized);
    assert(posts.length === 7, `Expected seven Bot POSTs; observed ${posts.length}.`);
    assert(gets.length === 1, `Expected one async thread GET; observed ${gets.length}.`);
    assert(apiCalls.every((item) => item.authorized), "A Bot API request did not use the configured fixture key.");
    console.log(JSON.stringify({
      fixtureOnly: true,
      result,
      load,
      botPostCalls: posts.length,
      botThreadGetCalls: gets.length,
      approvalStatus: approvalOperation.status,
      lostReceiptStatus: lostOperation.status,
      malformedVerdictStatus: invalidOperation.error?.code,
      interruptedStatus: crashOperation.status,
      ambiguousOrInterruptedPostResent: false,
      apiKeyInPrompt: false,
    }));
  } finally {
    pendingCrashResponse?.();
    await database.end();
    await stop(worker);
    await stop(api);
    if (server?.listening) await new Promise((resolve) => server.close(() => resolve()));
  }
}

main().catch(async (error) => {
  pendingCrashResponse?.();
  for (const handle of processes.slice().reverse()) await stop(handle);
  if (server?.listening) await new Promise((resolve) => server.close(() => resolve()));
  process.stderr.write(`${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
