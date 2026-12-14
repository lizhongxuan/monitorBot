import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";

const botId = `monitorbot-fixture-bot-${randomUUID().slice(0, 8)}`;
const approvalBotId = `monitorbot-approval-fixture-bot-${randomUUID().slice(0, 8)}`;
const needsDataBotId = `monitorbot-needs-data-fixture-bot-${randomUUID().slice(0, 8)}`;
const simulatedUserBotId = `monitorbot-simulated-user-fixture-bot-${randomUUID().slice(0, 8)}`;
const apiKey = "synthetic-monitorbot-fixture-key";
const mixedLoadBotResponseDelayMs = Number(process.env.MONITOR_LOAD_BOT_RESPONSE_DELAY_MS ?? 0);
const mixedLoadWorkerPollMs = Number(process.env.MONITOR_LOAD_WORKER_POLL_MS ?? 500);
const threads = new Map();
const apiCalls = [];
const rateLimitedSimulatedObjectRefs = new Set();
const botUnavailableFailedObjectRefs = new Set();
const processes = [];
const mixedLoadBotIds = new Set();
const mixedLoadWorkers = [];
let server;
let socketServer;
let socketPath;
let pendingCrashResponse;
let pendingNeedsDataResponse;
let pendingRuleVersionChangeResponse;
let pendingSourceRevocationResponse;
let needsDataCapabilityId;
let approveNextRuleDraft = false;
const approvedThreads = new Set();
const needsDataThreads = new Map();
const needsDataRounds = new Map();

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
    const evidence = input.evidence.filter((item) => item.ruleVersionId === check.ruleVersionId);
    return {
      checkId: check.checkId,
      status: evaluateCheck(check, evidence[0]),
      reason: "Synthetic fixture evaluated the approved condition.",
      evidenceIds: evidence.map((item) => item.evidenceId),
    };
  });
  return JSON.stringify({ kind: "verdict", items });
}

function fixtureRequestConfigDraftReply(input) {
  const request = input.request ?? {};
  const capability = input.authorizedCapability ?? {};
  assert(capability.allowedFields?.includes("riskFlag"), "The request-config prompt omitted the authorized riskFlag field.");
  assert(capability.fieldTypes?.riskFlag === "boolean", "The request-config prompt omitted the output field type.");
  assert(input.authorizedCollector?.parametersMustBeEmpty === true,
    "The collector-draft prompt did not constrain the fixture parameters to an empty object.");
  return JSON.stringify({
    kind: "draft",
    contract: "monitor.request-config-draft.v1",
    objectType: request.objectType,
    capabilityId: capability.id,
    severity: "HIGH",
    collector: { cadenceSeconds: 60, parameters: {} },
    checks: [
      {
        id: "risk-flag-true",
        field: "riskFlag",
        operator: "equals",
        value: true,
        outcome: "RISK",
        reason: "The authorized source explicitly marks this object as risky.",
      },
      {
        id: "risk-flag-false",
        field: "riskFlag",
        operator: "equals",
        value: false,
        outcome: "PASS",
        reason: "The authorized source explicitly marks this object as clear.",
      },
    ],
  });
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

async function runScript(scriptPath, baseUrl, extraEnv = {}) {
  const child = spawn(process.execPath, [scriptPath], {
    cwd: process.cwd(),
    env: { ...process.env, ...extraEnv, MONITOR_BASE_URL: baseUrl },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const configuredLoadDuration = Number(extraEnv.MONITOR_LOAD_DURATION_MS ?? process.env.MONITOR_LOAD_DURATION_MS ?? 0);
  const timeoutMs = Number.isInteger(configuredLoadDuration) && configuredLoadDuration > 0
    ? Math.min(180_000, Math.max(30_000, configuredLoadDuration + 30_000))
    : 30_000;
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const [code, signal] = await once(child, "exit");
  clearTimeout(timer);
  if (code !== 0) throw new Error(`${scriptPath} failed (${signal ?? code}): ${stderr || stdout || "no output"}`);
  return JSON.parse(stdout.trim());
}

async function main() {
  const mixedLoadBotCount = Number(process.env.MONITOR_LOAD_BOT_COUNT ?? 1);
  assert(Number.isInteger(mixedLoadBotCount) && mixedLoadBotCount >= 1 && mixedLoadBotCount <= 20,
    "MONITOR_LOAD_BOT_COUNT must be an integer from 1 to 20 for the integrated worker harness.");
  assert(Number.isInteger(mixedLoadBotResponseDelayMs) && mixedLoadBotResponseDelayMs >= 0 && mixedLoadBotResponseDelayMs <= 5_000,
    "MONITOR_LOAD_BOT_RESPONSE_DELAY_MS must be an integer from 0 to 5000.");
  assert(Number.isInteger(mixedLoadWorkerPollMs) && mixedLoadWorkerPollMs >= 10 && mixedLoadWorkerPollMs <= 5_000,
    "MONITOR_LOAD_WORKER_POLL_MS must be an integer from 10 to 5000.");
  const localUrl = new URL(process.env.DATABASE_URL ?? "");
  assert(localUrl.protocol === "postgres:" && ["127.0.0.1", "localhost", "[::1]"].includes(localUrl.hostname),
    "This integration smoke test requires a loopback PostgreSQL database.");

  const botApiHandler = async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const route = /^\/hooks\/api\/bots\/([^/]+)\/messages$/.exec(url.pathname);
    const requestBotId = route ? decodeURIComponent(route[1]) : "";
    if (!new Set([botId, approvalBotId, needsDataBotId, simulatedUserBotId]).has(requestBotId)
      && !mixedLoadBotIds.has(requestBotId)) {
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
      const input = JSON.parse(body.message.slice(body.message.lastIndexOf("INPUT_JSON=") + "INPUT_JSON=".length));
      const isConfigDraft = input.contract === "monitor.request-config-draft.v1";
      const objectRef = isConfigDraft ? `request-draft-${String(input.request?.id ?? "missing")}`
        : String(input.sourceEvent?.objectRef ?? "missing-object");
      const bodyThread = typeof body.thread === "string" ? body.thread : undefined;
      const thread = bodyThread ?? `fixture-thread-${apiCalls.length + 1}`;
      let reply = isConfigDraft ? fixtureRequestConfigDraftReply(input) : fixtureReply(body.message);
      const requireDraftApproval = isConfigDraft && approveNextRuleDraft;
      if (isConfigDraft) approveNextRuleDraft = false;
      apiCalls.push({ method: "POST", botId: requestBotId, authorized: true, messageLength: body.message.length, objectRef, bodyThread, thread,
        requireDraftApproval, promptInput: input });
      if (objectRef.startsWith("bot-unavailable-") && !botUnavailableFailedObjectRefs.has(objectRef)) {
        botUnavailableFailedObjectRefs.add(objectRef);
        apiCalls.at(-1).httpStatus = 502;
        send(response, 502, { error: "synthetic Bot unavailable" });
        return;
      }
      if (requestBotId === simulatedUserBotId && objectRef.startsWith("sim-user/")
        && rateLimitedSimulatedObjectRefs.size === 0) {
        rateLimitedSimulatedObjectRefs.add(objectRef);
        apiCalls.at(-1).httpStatus = 429;
        response.writeHead(429, { "content-type": "application/json", "retry-after": "3" });
        response.end(JSON.stringify({ error: "synthetic upstream rate limit" }));
        return;
      }
      apiCalls.at(-1).httpStatus = 200;
      if (isConfigDraft) {
        assert(!bodyThread, "A first request-config draft POST unexpectedly supplied a thread.");
        threads.set(thread, { thread, reply, requireApproval: requireDraftApproval });
        if (requireDraftApproval) {
          send(response, 202, { thread, status: "needs_approval" });
          return;
        }
        send(response, 200, { reply, thread });
        return;
      }
      if (objectRef.startsWith("needs-data-") && !bodyThread) {
        assert(needsDataCapabilityId, "The needs_data fixture capability was not configured before Bot submission.");
        needsDataThreads.set(objectRef, thread);
        needsDataRounds.set(objectRef, 1);
        reply = JSON.stringify({
          kind: "needs_data",
          capabilityId: needsDataCapabilityId,
          objectRef,
          fields: ["supplementalNote"],
          parameters: {},
        });
        threads.set(thread, { thread, reply, waitForNeedsDataRelease: true });
        send(response, 202, { thread, status: "working" });
        return;
      }
      if (objectRef.startsWith("needs-data-") && bodyThread) {
        assert(needsDataThreads.get(objectRef) === bodyThread, "The follow-up Bot POST did not reuse the original thread.");
        const round = needsDataRounds.get(objectRef);
        if (round === 1) {
          needsDataRounds.set(objectRef, 2);
          reply = JSON.stringify({
            kind: "needs_data",
            capabilityId: needsDataCapabilityId,
            objectRef,
            fields: ["supplementalStatus"],
            parameters: {},
          });
        } else {
          reply = fixtureReply(body.message);
        }
      }
      threads.set(thread, { thread, reply });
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
      if (String(input.sourceEvent.objectRef).startsWith("rule-version-change-")) {
        await new Promise((resolve) => {
          pendingRuleVersionChangeResponse = () => {
            try { send(response, 200, { reply, thread }); } catch { /* Test cleanup may release a closed request. */ }
            pendingRuleVersionChangeResponse = undefined;
            resolve();
          };
        });
        return;
      }
      if (String(input.sourceEvent.objectRef).startsWith("source-auth-")) {
        await new Promise((resolve) => {
          pendingSourceRevocationResponse = () => {
            try { send(response, 200, { reply, thread }); } catch { /* Test cleanup may release a closed request. */ }
            pendingSourceRevocationResponse = undefined;
            resolve();
          };
        });
        return;
      }
      if (mixedLoadBotIds.has(requestBotId) && mixedLoadBotResponseDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, mixedLoadBotResponseDelayMs));
      }
      if (String(input.sourceEvent.objectRef).startsWith("approval-")) {
        threads.set(thread, { thread, reply, requireApproval: true });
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
      if (!result) {
        apiCalls.push({ method: "GET", botId: requestBotId, authorized: true, thread, status: "not_found" });
        send(response, 404, { error: "thread not found" });
        return;
      }
      if (result.waitForNeedsDataRelease) {
        apiCalls.push({ method: "GET", botId: requestBotId, authorized: true, thread, status: "needs_data_pending" });
        await new Promise((resolve) => {
          pendingNeedsDataResponse = () => {
            const completed = { ...result, waitForNeedsDataRelease: false };
            threads.set(thread, completed);
            try { send(response, 200, completed); } catch { /* Test cleanup may release a closed request. */ }
            pendingNeedsDataResponse = undefined;
            resolve();
          };
        });
        return;
      }
      if (result.requireApproval && !approvedThreads.has(thread)) {
        apiCalls.push({ method: "GET", botId: requestBotId, authorized: true, thread, status: "needs_approval" });
        send(response, 202, { thread, status: "needs_approval" });
        return;
      }
      apiCalls.push({ method: "GET", botId: requestBotId, authorized: true, thread, status: "completed" });
      send(response, 200, result);
      return;
    }
    send(response, 405, { error: "method not allowed" });
  };
  server = createHttpServer(botApiHandler);
  socketServer = createHttpServer(botApiHandler);
  socketPath = join(tmpdir(), `monitorbot-${randomUUID().slice(0, 8)}.sock`);
  const serverListening = once(server, "listening");
  const socketListening = once(socketServer, "listening");
  server.listen(0, "127.0.0.1");
  socketServer.listen(socketPath);
  await Promise.all([serverListening, socketListening]);
  const botAddress = server.address();
  assert(botAddress && typeof botAddress !== "string", "Mock Bot server did not bind to loopback.");
  const botBaseUrl = `http://127.0.0.1:${botAddress.port}`;
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  const botDisabledEnv = {
    ...process.env,
    OPENMAUSBOT_CHAT_BOT_ID: "",
    OPENMAUSBOT_CHAT_API_KEY: "",
    OPENMAUSBOT_BASE_URL: "",
    OPENMAUSBOT_UNIX_SOCKET_PATH: "",
    OPENMAUSBOT_BOT_ID: "",
    OPENMAUSBOT_API_KEY: "",
  };
  const workerBaseEnv = {
    ...process.env,
    OPENMAUSBOT_CHAT_BOT_ID: "",
    OPENMAUSBOT_CHAT_API_KEY: "",
    MONITOR_BOT_APPROVAL_POLL_MS: "1000",
    MONITOR_BOT_API_RATE_LIMIT: process.env.MONITOR_BOT_API_RATE_LIMIT ?? "500",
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

  const botWorkerEnv = (targetBotId, transport = "http") => ({
    ...workerBaseEnv,
    OPENMAUSBOT_BASE_URL: transport === "http" ? botBaseUrl : "",
    OPENMAUSBOT_UNIX_SOCKET_PATH: transport === "unix" ? socketPath : "",
    OPENMAUSBOT_BOT_ID: targetBotId,
    OPENMAUSBOT_API_KEY: apiKey,
  });
  let worker = launch(["--experimental-strip-types", "server/worker.ts"], botWorkerEnv(botId, "unix"), "Monitor worker");
  await waitFor(() => worker.stdout.includes("monitor worker ") && worker.stdout.includes(" started "),
    "Monitor worker startup", [api, worker]);

  try {
    const result = await runScript("tests/monitor/e2e-smoke.mjs", baseUrl);
    let load;
    const authResponse = await fetch(`${baseUrl}/api/monitor/fixture-login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ identityId: "fixture-admin" }),
    });
    const session = await authResponse.json();
    const cookie = authResponse.headers.getSetCookie?.()[0]?.split(";")[0];
    assert(authResponse.ok && session.csrfToken && cookie, "Could not create the synthetic admin session for status-path checks.");
    const authHeaders = { cookie, "x-csrf-token": session.csrfToken, "content-type": "application/json" };

    await stop(worker);
    worker = launch(["--experimental-strip-types", "server/worker.ts"], botWorkerEnv(approvalBotId), "Approval monitor worker");
    await waitFor(() => worker.stdout.includes("monitor worker ") && worker.stdout.includes(" started "),
      "approval Monitor worker startup", [api, worker]);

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

    const botUnavailableEvent = await createEvent("bot-unavailable");
    const botUnavailableOperation = await operationUntil(botUnavailableEvent.operationId, ["FAILED"]);
    assert(botUnavailableOperation.error?.code === "BOT_BOT_FAILED",
      "An explicit Bot 502 response was not persisted as a definitive Bot service failure.");
    const botUnavailableHealthResponse = await fetch(`${baseUrl}/api/monitor/health`, { headers: { cookie } });
    const botUnavailableHealth = await botUnavailableHealthResponse.json();
    assert(botUnavailableHealthResponse.ok && botUnavailableHealth.metrics.botConnectivity === "UNAVAILABLE"
      && botUnavailableHealth.metrics.currentUnavailableBots === 1
      && botUnavailableHealth.issues.some((issue) => issue.id === "bot-connectivity" && issue.status === "UNAVAILABLE"),
    "Health did not report the explicit Bot service failure.");

    const retryViewerLogin = await fetch(`${baseUrl}/api/monitor/fixture-login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ identityId: "fixture-viewer" }),
    });
    const retryViewerSession = await retryViewerLogin.json();
    const retryViewerCookie = retryViewerLogin.headers.getSetCookie?.()[0]?.split(";")[0];
    assert(retryViewerLogin.ok && retryViewerSession.csrfToken && retryViewerCookie, "Could not create the synthetic viewer session for retry authorization checks.");
    const retryPath = `${baseUrl}/api/monitor/operations/${botUnavailableEvent.operationId}/retries`;
    const retryRequestId = `bot-manual-retry-${randomUUID()}`;
    const retryPayload = {
      requestId: retryRequestId,
      expectedVersion: botUnavailableOperation.version,
      confirmResubmission: true,
    };
    const viewerRetry = await fetch(retryPath, {
      method: "POST",
      headers: { cookie: retryViewerCookie, "x-csrf-token": retryViewerSession.csrfToken, "content-type": "application/json" },
      body: JSON.stringify(retryPayload),
    });
    assert(viewerRetry.status === 403, "A read-only viewer was allowed to manually retry a Bot submission.");

    const unconfirmedRetry = await fetch(retryPath, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ ...retryPayload, requestId: `${retryRequestId}-unconfirmed`, confirmResubmission: false }),
    });
    assert(unconfirmedRetry.status === 400, "A Bot retry was accepted without explicit resubmission confirmation.");

    const staleRetry = await fetch(retryPath, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ ...retryPayload, requestId: `${retryRequestId}-stale`, expectedVersion: botUnavailableOperation.version + 1 }),
    });
    const staleRetryBody = await staleRetry.json();
    assert(staleRetry.status === 409 && staleRetryBody.error?.code === "VERSION_CONFLICT",
      "The Bot retry endpoint did not reject a stale operation version.");

    const retryResponse = await fetch(retryPath, {
      method: "POST", headers: authHeaders, body: JSON.stringify(retryPayload),
    });
    const retry = await retryResponse.json();
    assert(retryResponse.status === 202 && retry.operationId === botUnavailableEvent.operationId
      && retry.status === "QUEUED" && retry.version === botUnavailableOperation.version + 1,
    "The administrator could not queue an explicitly confirmed retry for the failed Bot operation.");
    const retryReplayResponse = await fetch(retryPath, {
      method: "POST", headers: authHeaders, body: JSON.stringify(retryPayload),
    });
    const retryReplay = await retryReplayResponse.json();
    assert(retryReplayResponse.status === 202 && retryReplay.operationId === retry.operationId
      && retryReplay.version === retry.version,
    "Replaying the same manual retry request did not return its original idempotent response.");

    const botRetryOperation = await operationUntil(botUnavailableEvent.operationId, ["DONE", "FAILED", "SUBMIT_UNKNOWN"]);
    const failedObjectCalls = apiCalls.filter((item) => item.method === "POST" && item.objectRef === botUnavailableEvent.objectRef);
    assert(botRetryOperation.status === "DONE" && failedObjectCalls.length === 2
      && failedObjectCalls[0]?.httpStatus === 502 && failedObjectCalls[1]?.httpStatus === 200
      && botRetryOperation.result?.manualRetryHistory?.some((item) => item.requestId === retryRequestId
        && item.previousErrorCode === "BOT_BOT_FAILED"),
    "The same failed operation did not recover exactly once after the administrator's manual retry.");
    const retryAudit = await database.query(
      `SELECT user_id, details FROM audit_log
        WHERE action = 'operation.bot_manual_retry' AND outcome = 'SUCCEEDED' AND object_id = $1
          AND details->>'requestId' = $2
          AND organization_id = (SELECT organization_id FROM operations WHERE id::text = $1)
          AND project_id = (SELECT project_id FROM operations WHERE id::text = $1)
        ORDER BY occurred_at DESC LIMIT 1`,
      [botUnavailableEvent.operationId, retryRequestId],
    );
    assert(retryAudit.rows[0]?.user_id === "fixture-admin"
      && retryAudit.rows[0]?.details?.requestId === retryRequestId
      && retryAudit.rows[0]?.details?.confirmResubmission === true,
    "The manual Bot retry was missing its administrator audit record.");
    const botRecoveryHealthResponse = await fetch(`${baseUrl}/api/monitor/health`, { headers: { cookie } });
    const botRecoveryHealth = await botRecoveryHealthResponse.json();
    assert(botRecoveryHealthResponse.ok && botRecoveryHealth.metrics.currentUnavailableBots === 0
      && botRecoveryHealth.metrics.botConnectivity === "UNKNOWN"
      && !botRecoveryHealth.issues.some((issue) => issue.id === "bot-connectivity" && issue.status === "UNAVAILABLE"),
    "A later successful Bot call did not clear the current unavailable state.");

    assert(result.requestId && result.botDraftRuleId && Number.isInteger(result.botDraftRuleVersion)
      && result.botDraftCollectorId && Number.isInteger(result.botDraftCollectorVersion),
    "The main E2E did not return the request plus first Bot rule/collector draft references.");
    approveNextRuleDraft = true;
    const repeatTrialResponse = await fetch(`${baseUrl}/api/monitor/requests/${result.requestId}/trials`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ requestId: `t07-repeat-draft-${randomUUID()}` }),
    });
    const repeatTrial = await repeatTrialResponse.json();
    assert(repeatTrialResponse.status === 202 && repeatTrial.operationId, "A repeated request trial was not accepted.");
    await waitFor(() => apiCalls.some((item) => item.method === "POST" && item.requireDraftApproval),
      "repeated Bot request-config draft submission", [api, worker]);
    const repeatedDraftPost = apiCalls.find((item) => item.method === "POST" && item.requireDraftApproval);
    assert(repeatedDraftPost?.thread, "The repeated Bot rule draft did not return an approval thread.");
    const waitingDraftOperation = await operationUntil(repeatTrial.operationId, ["WAITING_APPROVAL"]);
    assert(waitingDraftOperation.result?.thread === repeatedDraftPost.thread,
      "The needs_approval state did not retain its Bot thread.");
    await waitFor(() => apiCalls.some((item) => item.method === "GET" && item.thread === repeatedDraftPost.thread
      && item.status === "needs_approval"), "Bot request-config draft approval thread inspection", [api, worker]);
    approvedThreads.add(repeatedDraftPost.thread);
    const repeatedDraftOperation = await operationUntil(repeatTrial.operationId, ["DONE", "FAILED", "SUBMIT_UNKNOWN"]);
    assert(repeatedDraftOperation.status === "DONE" && repeatedDraftOperation.result?.status === "READY"
      && repeatedDraftOperation.result?.draftStatus === "PENDING_REVIEW"
      && repeatedDraftOperation.result?.collectorDraftStatus === "PENDING_REVIEW"
      && repeatedDraftOperation.result?.ruleId === result.botDraftRuleId
      && repeatedDraftOperation.result?.ruleVersion === result.botDraftRuleVersion + 1
      && repeatedDraftOperation.result?.ruleEntityStatus === "ACTIVE"
      && repeatedDraftOperation.result?.collectorId === result.botDraftCollectorId
      && repeatedDraftOperation.result?.collectorVersion === result.botDraftCollectorVersion + 1
      && repeatedDraftOperation.result?.collectorEntityStatus === "ACTIVE",
    "An approved Bot thread did not append pending versions to the existing active rule and collector.");
    const requestConversationResponse = await fetch(`${baseUrl}/api/monitor/requests/${result.requestId}`, { headers: { cookie } });
    const requestConversation = await requestConversationResponse.json();
    const trialStatusMessage = requestConversation.messages?.find((message) => message.role === "SYSTEM"
      && message.operationId === repeatTrial.operationId);
    const trialOutcomeMessage = requestConversation.messages?.find((message) => message.role === "ASSISTANT"
      && message.operationId === repeatTrial.operationId);
    assert(requestConversationResponse.ok && trialStatusMessage?.metadata.operationStatus === "DONE"
      && trialStatusMessage?.metadata.thread === repeatedDraftPost.thread
      && trialOutcomeMessage?.content.includes("已找到符合当前需求范围的授权数据能力")
      && trialOutcomeMessage?.metadata.botId && trialOutcomeMessage?.metadata.thread === repeatedDraftPost.thread,
    "The completed Bot trial conversation did not retain its readiness result, Bot ID, and approved thread link.");
    const reviewedRulesResponse = await fetch(`${baseUrl}/api/monitor/rules`, { headers: { cookie } });
    const reviewedRules = await reviewedRulesResponse.json();
    const repeatedDraftRule = reviewedRules.items?.find((item) => item.id === result.botDraftRuleId);
    const repeatedRuleVersion = repeatedDraftRule?.versions?.find((version) => version.version === result.botDraftRuleVersion + 1);
    assert(reviewedRulesResponse.ok && repeatedDraftRule?.status === "ACTIVE"
      && repeatedDraftRule.currentVersion === result.botDraftRuleVersion + 1
      && repeatedDraftRule.approvedVersion === result.botDraftRuleVersion
      && repeatedDraftRule.runningVersion === result.botDraftRuleVersion
      && repeatedDraftRule.versions.some((version) => version.version === result.botDraftRuleVersion + 1
        && version.status === "PENDING_REVIEW"),
    "A repeated trial did not preserve the active version while creating a pending next version.");
    const reviewedCollectorsResponse = await fetch(`${baseUrl}/api/monitor/collectors`, { headers: { cookie } });
    const reviewedCollectors = await reviewedCollectorsResponse.json();
    const repeatedDraftCollector = reviewedCollectors.items?.find((item) => item.id === result.botDraftCollectorId);
    const repeatedCollectorVersion = repeatedDraftCollector?.versions?.find((version) => version.version === result.botDraftCollectorVersion + 1);
    assert(reviewedCollectorsResponse.ok && repeatedDraftCollector?.status === "ACTIVE"
      && repeatedDraftCollector.currentVersion === result.botDraftCollectorVersion + 1
      && repeatedDraftCollector.approvedVersion === result.botDraftCollectorVersion
      && repeatedDraftCollector.runningVersion === result.botDraftCollectorVersion
      && repeatedDraftCollector.versions.some((version) => version.version === result.botDraftCollectorVersion + 1
        && version.status === "PENDING_REVIEW" && version.cadenceSeconds === 60),
    "A repeated trial did not preserve the active collector while creating a pending next version.");
    assert(repeatedRuleVersion?.definition?.requestId === result.requestId
      && repeatedCollectorVersion?.definition?.requestId === result.requestId
      && repeatedRuleVersion.definition.capabilityId === repeatedCollectorVersion.definition.capabilityId
      && repeatedRuleVersion.definition.objectType === repeatedCollectorVersion.definition.objectType,
    "The repeated rule and collector drafts did not retain an exact request/capability/object association.");

    const approvalEvent = await createEvent("approval");
    const waitingApprovalOperation = await operationUntil(approvalEvent.operationId, ["WAITING_APPROVAL"]);
    assert(waitingApprovalOperation.result?.thread, "The approval-required event did not retain its Bot thread.");
    await waitFor(() => apiCalls.some((item) => item.method === "GET"
      && item.thread === waitingApprovalOperation.result.thread && item.status === "needs_approval"),
    "Bot event approval thread inspection", [api, worker]);
    approvedThreads.add(waitingApprovalOperation.result.thread);
    const approvalOperation = await operationUntil(approvalEvent.operationId, ["DONE", "FAILED", "SUBMIT_UNKNOWN"]);
    assert(approvalOperation.status === "DONE" && approvalOperation.result?.judgmentOutcome === "VALIDATED",
      "The event did not resume and validate after Bot-side approval.");

    const pendingRuleVersion = result.botDraftRuleVersion + 1;
    const approveSecondRuleVersion = await fetch(`${baseUrl}/api/monitor/rules/${result.botDraftRuleId}/versions/${pendingRuleVersion}/reviews`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ requestId: `t07-rule-version-approve-${randomUUID()}`, expectedVersion: pendingRuleVersion, decision: "approve" }),
    });
    assert(approveSecondRuleVersion.status === 200,
      `Could not approve the pending rule version used for the stale-response test (${approveSecondRuleVersion.status}).`);
    const approvedRules = await (await fetch(`${baseUrl}/api/monitor/rules`, { headers: { cookie } })).json();
    const approvedOnly = approvedRules.items.find((rule) => rule.id === result.botDraftRuleId);
    assert(approvedOnly.approvedVersion === pendingRuleVersion && approvedOnly.runningVersion === result.botDraftRuleVersion,
      "Approval changed the active rule before activation.");
    async function activateRuleVersion(expectedVersion) {
      const response = await fetch(`${baseUrl}/api/monitor/rules/${result.botDraftRuleId}/actions`, {
        method: "POST", headers: authHeaders,
        body: JSON.stringify({ requestId: `t07-rule-activate-${randomUUID()}`, expectedVersion, action: "activate" }),
      });
      assert(response.ok && (await response.json()).runningVersion === expectedVersion, "Rule activation did not change the running version.");
    }
    await activateRuleVersion(pendingRuleVersion);
    const ruleVersionEvent = await createEvent("rule-version-change");
    await waitFor(() => typeof pendingRuleVersionChangeResponse === "function",
      "Bot response to pause while its approved rule version changes", [api, worker]);
    const rulesBeforeVersionChangeResponse = await (await fetch(`${baseUrl}/api/monitor/rules`, { headers: { cookie } })).json();
    const activeRule = rulesBeforeVersionChangeResponse.items?.find((item) => item.id === result.botDraftRuleId);
    const approvedRuleVersion = activeRule?.versions?.find((item) => item.version === pendingRuleVersion);
    assert(activeRule?.status === "ACTIVE" && activeRule.runningVersion === pendingRuleVersion
      && approvedRuleVersion?.status === "APPROVED" && approvedRuleVersion.definition,
    "The expected rule version was not active before the delayed Bot response.");
    const newerRuleVersionResponse = await fetch(`${baseUrl}/api/monitor/rules/${result.botDraftRuleId}/versions`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({
        requestId: `t07-rule-version-create-${randomUUID()}`,
        expectedVersion: pendingRuleVersion,
        name: activeRule.name,
        summary: "Version change during a pending Bot response.",
        severity: "HIGH",
        definition: approvedRuleVersion.definition,
      }),
    });
    const newerRuleVersion = await newerRuleVersionResponse.json();
    const nextRuleVersion = pendingRuleVersion + 1;
    assert(newerRuleVersionResponse.status === 201 && newerRuleVersion.version === nextRuleVersion,
      `Could not create the replacement rule version (${newerRuleVersionResponse.status}).`);
    const approveNewerRuleVersion = await fetch(`${baseUrl}/api/monitor/rules/${result.botDraftRuleId}/versions/${nextRuleVersion}/reviews`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ requestId: `t07-rule-version-review-${randomUUID()}`, expectedVersion: nextRuleVersion, decision: "approve" }),
    });
    assert(approveNewerRuleVersion.status === 200,
      `Could not approve the replacement rule version (${approveNewerRuleVersion.status}).`);
    await activateRuleVersion(nextRuleVersion);
    pendingRuleVersionChangeResponse();
    const staleRuleVersionOperation = await operationUntil(ruleVersionEvent.operationId, ["DONE", "FAILED", "SUBMIT_UNKNOWN"]);
    assert(staleRuleVersionOperation.status === "DONE" && staleRuleVersionOperation.result?.judgmentOutcome === "UNKNOWN",
      "A delayed Bot verdict was accepted after its running rule version changed.");
    const staleRuleVersionVerdict = await database.query(
      `SELECT verdict_row.outcome, verdict_row.evidence_ids AS "evidenceIds",
              rule_version.version AS "ruleVersion"
         FROM monitor_events event_row
         JOIN rule_versions rule_version
           ON rule_version.organization_id = event_row.organization_id
          AND rule_version.project_id = event_row.project_id AND rule_version.id = event_row.rule_version_id
         JOIN verdicts verdict_row
           ON verdict_row.organization_id = event_row.organization_id
          AND verdict_row.project_id = event_row.project_id AND verdict_row.event_id = event_row.id
        WHERE event_row.object_ref = $1 AND rule_version.rule_id = $2
        ORDER BY verdict_row.created_at DESC LIMIT 1`,
      [ruleVersionEvent.objectRef, result.botDraftRuleId],
    );
    assert(staleRuleVersionVerdict.rows[0]?.ruleVersion === pendingRuleVersion
      && staleRuleVersionVerdict.rows[0]?.outcome === "UNKNOWN"
      && staleRuleVersionVerdict.rows[0]?.evidenceIds?.length === 0,
    "The stale Bot reply retained a non-UNKNOWN verdict or evidence reference.");

    const sourceRevocationEvent = await createEvent("source-auth-revoked");
    await waitFor(() => typeof pendingSourceRevocationResponse === "function",
      "Bot response to pause while its source authorization is revoked", [api, worker]);
    const revokedSource = await database.query(
      `UPDATE capabilities SET status = 'UNAVAILABLE', version = version + 1, updated_at = now()
        WHERE id = $1 AND status = 'ACTIVE' RETURNING id`, [result.fixtureCapabilityId],
    );
    assert(revokedSource.rowCount === 1, "The source capability was not active before the revocation race.");
    pendingSourceRevocationResponse();
    const revokedSourceOperation = await operationUntil(sourceRevocationEvent.operationId, ["DONE", "FAILED", "SUBMIT_UNKNOWN"]);
    const revokedSourceVerdict = await database.query(
      `SELECT verdict_row.outcome, verdict_row.evidence_ids AS "evidenceIds"
         FROM monitor_events event_row
         JOIN verdicts verdict_row
           ON verdict_row.organization_id = event_row.organization_id
          AND verdict_row.project_id = event_row.project_id AND verdict_row.event_id = event_row.id
        WHERE event_row.object_ref = $1
        ORDER BY verdict_row.created_at DESC LIMIT 1`,
      [sourceRevocationEvent.objectRef],
    );
    assert(revokedSourceOperation.status === "DONE" && revokedSourceOperation.result?.judgmentOutcome === "UNKNOWN"
      && revokedSourceVerdict.rows[0]?.outcome === "UNKNOWN"
      && revokedSourceVerdict.rows[0]?.evidenceIds?.length === 0,
    "A delayed Bot verdict was accepted after its source capability became unavailable.");
    const restoredSource = await database.query(
      `UPDATE capabilities SET status = 'ACTIVE', version = version + 1, updated_at = now()
        WHERE id = $1 AND status = 'UNAVAILABLE' RETURNING id`, [result.fixtureCapabilityId],
    );
    assert(restoredSource.rowCount === 1, "The fixture source capability was not restored after the revocation race.");

    const sourceVersionChangeEvent = await createEvent("source-auth-version-change");
    await waitFor(() => typeof pendingSourceRevocationResponse === "function",
      "Bot response to pause while its source credential reference changes", [api, worker]);
    const rotatedCredential = await database.query(
      `UPDATE capabilities SET credential_ref = $2, version = version + 1, updated_at = now()
        WHERE id = $1 AND status = 'ACTIVE' AND credential_ref IS NULL RETURNING id`,
      [result.fixtureCapabilityId, "secret-store/fixture-rotated-during-request"],
    );
    assert(rotatedCredential.rowCount === 1, "The fixture source credential reference was not empty before rotation.");
    pendingSourceRevocationResponse();
    const changedSourceVersionOperation = await operationUntil(sourceVersionChangeEvent.operationId, ["DONE", "FAILED", "SUBMIT_UNKNOWN"]);
    const changedSourceVersionVerdict = await database.query(
      `SELECT verdict_row.outcome, verdict_row.evidence_ids AS "evidenceIds"
         FROM monitor_events event_row
         JOIN verdicts verdict_row
           ON verdict_row.organization_id = event_row.organization_id
          AND verdict_row.project_id = event_row.project_id AND verdict_row.event_id = event_row.id
        WHERE event_row.object_ref = $1
        ORDER BY verdict_row.created_at DESC LIMIT 1`,
      [sourceVersionChangeEvent.objectRef],
    );
    assert(changedSourceVersionOperation.status === "DONE"
      && changedSourceVersionOperation.result?.judgmentOutcome === "UNKNOWN"
      && changedSourceVersionVerdict.rows[0]?.outcome === "UNKNOWN"
      && changedSourceVersionVerdict.rows[0]?.evidenceIds?.length === 0,
    "A delayed Bot verdict was accepted after the source credential reference changed.");
    const restoredCredential = await database.query(
      `UPDATE capabilities SET credential_ref = NULL, version = version + 1, updated_at = now()
        WHERE id = $1 AND credential_ref = $2 RETURNING id`,
      [result.fixtureCapabilityId, "secret-store/fixture-rotated-during-request"],
    );
    assert(restoredCredential.rowCount === 1, "The fixture source credential reference was not restored after rotation.");

    const lostEvent = await createEvent("lost");
    const lostOperation = await operationUntil(lostEvent.operationId, ["SUBMIT_UNKNOWN"]);
    const ambiguousRetryResponse = await fetch(`${baseUrl}/api/monitor/operations/${lostOperation.operationId}/retries`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ requestId: `bot-ambiguous-retry-${randomUUID()}`, expectedVersion: lostOperation.version, confirmResubmission: true }),
    });
    const ambiguousRetry = await ambiguousRetryResponse.json();
    assert(ambiguousRetryResponse.status === 409 && ambiguousRetry.error?.code === "BOT_RETRY_NOT_ELIGIBLE",
      "An ambiguous Bot submission was incorrectly made eligible for manual retry.");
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
    worker = launch(["--experimental-strip-types", "server/worker.ts"], botWorkerEnv(botId), "Recovered monitor worker");
    await waitFor(() => worker.stdout.includes("monitor worker ") && worker.stdout.includes(" started "),
      "recovered Monitor worker startup", [api, worker]);
    const crashOperation = await operationUntil(crashEvent.operationId, ["SUBMIT_UNKNOWN"]);
    const recoveredEvents = (await (await fetch(`${baseUrl}/api/monitor/events`, { headers: { cookie } })).json()).items;
    const recoveredEvent = recoveredEvents.find((item) => item.title.includes(crashEvent.objectRef));
    assert(recoveredEvent?.verdict === "UNKNOWN", "Worker restart did not persist UNKNOWN for the interrupted Bot result.");

    await stop(worker);
    worker = launch(["--experimental-strip-types", "server/worker.ts"], botWorkerEnv(needsDataBotId), "Needs data monitor worker");
    await waitFor(() => worker.stdout.includes("monitor worker ") && worker.stdout.includes(" started "),
      "needs_data Monitor worker startup", [api, worker]);

    const needsDataObjectType = `needs_data_${randomUUID().slice(0, 8)}`;
    const needsDataObjectRef = `needs-data-${randomUUID()}`;
    const supplementalNote = `supplemental-note-${randomUUID()}`;
    const supplementalStatus = "supplemental-status-" + randomUUID();
    const needsDataPayload = {
      riskFlag: true,
      supplementalNote,
      supplementalStatus,
      summary: "Synthetic supplemental read fixture.",
    };
    const capabilityResponse = await fetch(`${baseUrl}/api/monitor/capabilities`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        requestId: `t07-needs-data-capability-${randomUUID()}`,
        name: `Needs data source ${randomUUID().slice(0, 8)}`,
        domain: "release verification",
        objectType: needsDataObjectType,
        scope: "fixture project",
        freshnessSeconds: 60,
        sourceType: "DATA_SOURCE",
        sourceRef: `fixture://t07-needs-data-${randomUUID()}`,
        inputContract: { type: "object", properties: {} },
        outputContract: {
          type: "object",
          required: ["riskFlag", "supplementalNote", "supplementalStatus"],
          properties: {
            riskFlag: { type: "boolean" },
            supplementalNote: { type: "string" },
            supplementalStatus: { type: "string" },
          },
        },
      }),
    });
    const capability = await capabilityResponse.json();
    assert(capabilityResponse.status === 201 && capability.id, `Needs data capability create failed (${capabilityResponse.status}).`);
    needsDataCapabilityId = capability.id;

    const collectorResponse = await fetch(`${baseUrl}/api/monitor/collectors`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        requestId: `t07-needs-data-collector-${randomUUID()}`,
        name: `Needs data collector ${randomUUID().slice(0, 8)}`,
        sourceType: "DATA_SOURCE",
        cadenceSeconds: 60,
        definition: {
          capabilityId: capability.id,
          objectType: needsDataObjectType,
          sampleEvents: [{
            sourceEventId: `needs-data-sample-${randomUUID()}`,
            objectType: needsDataObjectType,
            objectRef: needsDataObjectRef,
            happenedAt: new Date(Date.now() - 60 * 60 * 1_000).toISOString(),
            sourceObservedAt: new Date().toISOString(),
            payload: needsDataPayload,
          }],
        },
      }),
    });
    const collector = await collectorResponse.json();
    assert(collectorResponse.status === 201 && collector.id, `Needs data collector create failed (${collectorResponse.status}).`);
    const collectorReviewResponse = await fetch(`${baseUrl}/api/monitor/collectors/${collector.id}/versions/1/reviews`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ requestId: `t07-needs-data-collector-review-${randomUUID()}`, expectedVersion: 1, decision: "approve" }),
    });
    assert(collectorReviewResponse.status === 200, `Needs data collector review failed (${collectorReviewResponse.status}).`);
    const collectorActivationResponse = await fetch(`${baseUrl}/api/monitor/collectors/${collector.id}/actions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ requestId: `t07-needs-data-collector-activate-${randomUUID()}`, expectedVersion: 1, action: "activate" }),
    });
    assert(collectorActivationResponse.status === 200, `Needs data collector activation failed (${collectorActivationResponse.status}).`);

    // Activation immediately polls sampleEvents. Let that event finish while no rule
    // targets its unique objectType; this keeps the explicit event below as the only
    // Bot conversation for this objectRef while still testing the active collector.
    await waitFor(async () => {
      const sample = await database.query(
        `SELECT id FROM source_events WHERE source_id = $1 AND object_ref = $2
          ORDER BY received_at DESC LIMIT 1`, [capability.id, needsDataObjectRef],
      );
      const sourceEventId = sample.rows[0]?.id;
      if (!sourceEventId) return false;
      const evaluation = await database.query(
        `SELECT status FROM jobs WHERE kind = 'source.event.evaluate' AND aggregate_id = $1
          ORDER BY created_at DESC LIMIT 1`, [sourceEventId],
      );
      return evaluation.rows[0]?.status === "DONE";
    }, "needs_data collector sample to finish without a matching rule", [api, worker]);

    const ruleResponse = await fetch(`${baseUrl}/api/monitor/rules`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        requestId: `t07-needs-data-rule-${randomUUID()}`,
        name: `Needs data rule ${randomUUID().slice(0, 8)}`,
        summary: "T07 supplemental field loopback fixture",
        severity: "HIGH",
        definition: {
          objectType: needsDataObjectType,
          capabilityId: capability.id,
          checks: [{ id: "risk-flag", field: "riskFlag", operator: "equals", value: true, outcome: "RISK", reason: "Synthetic risk fixture." }],
        },
      }),
    });
    const rule = await ruleResponse.json();
    assert(ruleResponse.status === 201 && rule.id, `Needs data rule create failed (${ruleResponse.status}).`);
    const ruleReviewResponse = await fetch(`${baseUrl}/api/monitor/rules/${rule.id}/versions/1/reviews`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ requestId: `t07-needs-data-rule-review-${randomUUID()}`, expectedVersion: 1, decision: "approve" }),
    });
    assert(ruleReviewResponse.status === 200, `Needs data rule review failed (${ruleReviewResponse.status}).`);
    const ruleActivationResponse = await fetch(`${baseUrl}/api/monitor/rules/${rule.id}/actions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ requestId: `t07-needs-data-rule-activate-${randomUUID()}`, expectedVersion: 1, action: "activate" }),
    });
    assert(ruleActivationResponse.status === 200, `Needs data rule activation failed (${ruleActivationResponse.status}).`);

    const needsDataSourceEventBody = {
      requestId: `t07-needs-data-event-${randomUUID()}`,
      sourceEventId: `needs-data-event-${randomUUID()}`,
      objectType: needsDataObjectType,
      objectRef: needsDataObjectRef,
      payload: needsDataPayload,
    };
    const needsDataSourceEventResponse = await fetch(`${baseUrl}/api/monitor/sources/${capability.id}/events`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(needsDataSourceEventBody),
    });
    const needsDataEventResponseBody = await needsDataSourceEventResponse.json();
    assert(needsDataSourceEventResponse.status === 202 && needsDataEventResponseBody.operationId,
      `Needs data source event create failed (${needsDataSourceEventResponse.status}).`);
    await waitFor(() => apiCalls.some((item) => item.method === "POST" && item.objectRef === needsDataObjectRef),
      "first Bot needs_data request", [api, worker]);
    await waitFor(() => typeof pendingNeedsDataResponse === "function",
      "first asynchronous needs_data thread inspection", [api, worker]);
    const beforeSupplementalReadCalls = apiCalls.filter((item) => item.method === "POST" && item.objectRef === needsDataObjectRef);
    assert(beforeSupplementalReadCalls.length === 1 && typeof pendingNeedsDataResponse === "function",
      "The needs_data fixture did not pause after its first Bot thread inspection.");
    const inspectOperation = await database.query(
      `SELECT operation_id AS "operationId", payload->>'operationId' AS "payloadOperationId"
         FROM jobs WHERE kind = 'source.event.inspect' AND aggregate_id = $1
         ORDER BY created_at DESC LIMIT 1`,
      [needsDataEventResponseBody.sourceEventId],
    );
    assert(inspectOperation.rows[0]?.operationId === null
      && inspectOperation.rows[0]?.payloadOperationId === needsDataEventResponseBody.operationId,
    "The asynchronous Bot inspection must keep its parent operation in payload without completing it with the inspection job.");
    const initialEventItems = (await (await fetch(`${baseUrl}/api/monitor/events`, { headers: { cookie } })).json()).items;
    const initialNeedsDataEvent = initialEventItems.find((item) => item.objectType === needsDataObjectType && item.title.includes(needsDataObjectRef));
    assert(initialNeedsDataEvent && initialNeedsDataEvent.evidenceCount > 0,
      "The initial needs_data event was missing its original source evidence.");
    const evidenceCountBeforeSupplementalRead = initialNeedsDataEvent.evidenceCount;
    pendingNeedsDataResponse();

    const needsDataOperation = await operationUntil(needsDataEventResponseBody.operationId, ["DONE", "FAILED", "SUBMIT_UNKNOWN"]);
    assert(needsDataOperation.status === "DONE" && needsDataOperation.result?.judgmentOutcome === "VALIDATED",
      "A successful supplemental read did not finish with a validated Bot verdict.");
    const needsDataCalls = apiCalls.filter((item) => item.method === "POST" && item.objectRef === needsDataObjectRef);
    assert(needsDataCalls.length === 3, "Expected three needs_data POSTs across two data rounds.");
    assert(needsDataCalls[0].bodyThread === undefined
      && needsDataCalls[1].bodyThread === needsDataCalls[0].thread
      && needsDataCalls[2].bodyThread === needsDataCalls[0].thread
      && needsDataCalls[1].thread === needsDataCalls[0].thread
      && needsDataCalls[2].thread === needsDataCalls[0].thread,
    "The needs_data continuation did not POST on the original Bot thread.");
    assert(needsDataCalls[1].promptInput.evidence.some((item) => item.fields?.supplementalNote === supplementalNote),
      "The first supplemental field was missing from the second Bot prompt.");
    const finalPromptEvidence = needsDataCalls[2].promptInput.evidence;
    assert(finalPromptEvidence.length === 3
      && finalPromptEvidence.some((item) => item.fields?.supplementalNote === supplementalNote)
      && finalPromptEvidence.some((item) => item.fields?.supplementalStatus === supplementalStatus),
    "The second follow-up prompt did not retain both supplemental evidence records.");
    assert(needsDataOperation.result?.supplementalEvidenceIds?.length === 2,
      "The operation result did not retain both supplemental evidence references.");
    const finalEventItems = (await (await fetch(`${baseUrl}/api/monitor/events`, { headers: { cookie } })).json()).items;
    const finalNeedsDataEvent = finalEventItems.find((item) => item.objectType === needsDataObjectType && item.title.includes(needsDataObjectRef));
    assert(finalNeedsDataEvent && finalNeedsDataEvent.evidenceCount > evidenceCountBeforeSupplementalRead,
      "The supplemental read did not add evidence to the needs_data event.");
    const verdictEvidence = await database.query(
      "SELECT evidence_ids AS \"evidenceIds\" FROM verdicts WHERE event_id = $1 ORDER BY created_at DESC LIMIT 1",
      [finalNeedsDataEvent.id],
    );
    assert(verdictEvidence.rows[0]?.evidenceIds?.length === 3,
      "The final verdict did not retain references to the original evidence and both supplemental rounds.");

    const postCountAfterUnknown = apiCalls.filter((item) => item.method === "POST" && item.authorized).length;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const postCountAfterWait = apiCalls.filter((item) => item.method === "POST" && item.authorized).length;
    assert(postCountAfterWait === postCountAfterUnknown, "An ambiguous or interrupted Bot POST was automatically resent.");

    const allPosts = apiCalls.filter((item) => item.method === "POST" && item.authorized);
    const botHealthPosts = allPosts.filter((item) => item.objectRef?.startsWith("bot-unavailable-")
      || item.objectRef?.startsWith("bot-recovered-"));
    const posts = allPosts.filter((item) => !botHealthPosts.includes(item));
    const gets = apiCalls.filter((item) => item.method === "GET" && item.authorized);
    const draftPosts = posts.filter((item) => item.promptInput?.contract === "monitor.request-config-draft.v1");
    const asyncThread = posts.find((item) => item.objectRef.startsWith("pass-"))?.thread;
    const verifiedThreads = new Set([asyncThread, waitingApprovalOperation.result.thread, repeatedDraftPost.thread]);
    const flowGets = gets.filter((item) => verifiedThreads.has(item.thread));
    assert(posts.length === 15, `Expected fifteen Bot POSTs including two rule drafts, a stale-version check, and two source-authorization checks; observed ${posts.length}.`);
    assert(draftPosts.length === 2, `Expected two request-config draft POSTs; observed ${draftPosts.length}.`);
    assert(flowGets.length === 5
      && flowGets.filter((item) => item.thread === asyncThread && item.status === "completed").length === 1
      && flowGets.filter((item) => item.thread === waitingApprovalOperation.result.thread).map((item) => item.status).join(",") === "needs_approval,completed"
      && flowGets.filter((item) => item.thread === repeatedDraftPost.thread).map((item) => item.status).join(",") === "needs_approval,completed",
    `Expected five verified thread inspections (working plus two approval flows); observed ${flowGets.length}.`);
    assert(apiCalls.every((item) => item.authorized), "A Bot API request did not use the configured fixture key.");

    // Exercise the simulated source through the real API and resident Worker. Stop
    // the worker while both configs are prepared so the activation poll cannot
    // race rule approval; then let its normal polling loop drain the full chain.
    await stop(worker);
    const simulatedUserId = `worker-smoke-${randomUUID().slice(0, 8)}`;
    async function postAdmin(path, body, expectedStatus, label) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST", headers: authHeaders, body: JSON.stringify(body),
      });
      const data = await response.json();
      assert(response.status === expectedStatus,
        `${label} failed (${response.status}): ${data.error?.code ?? "unexpected response"}.`);
      return data;
    }

    const simulatedOutputContract = {
      type: "object",
      properties: {
        userId: { type: "string" },
        eventType: { type: "string" },
        riskScore: { type: "integer" },
        synthetic: { type: "boolean" },
      },
      required: ["userId", "eventType", "riskScore", "synthetic"],
    };
    const simulatedCapability = await postAdmin("/api/monitor/capabilities", {
      requestId: `sim-user-capability-${randomUUID()}`,
      name: "Worker smoke simulated user activity",
      domain: "local simulation",
      objectType: "user_activity",
      scope: { userId: simulatedUserId },
      freshnessSeconds: 86_400,
      sourceType: "DATA_SOURCE",
      sourceRef: `fixture://simulated-user/${simulatedUserId}`,
      inputContract: { type: "object", properties: {} },
      outputContract: simulatedOutputContract,
    }, 201, "Simulated user capability creation");

    const unrelatedUserId = `${simulatedUserId}-other`;
    const unrelatedCapability = await postAdmin("/api/monitor/capabilities", {
      requestId: `sim-user-other-capability-${randomUUID()}`,
      name: "Unrelated user activity capability",
      domain: "local simulation",
      objectType: "user_activity",
      scope: { userId: unrelatedUserId },
      freshnessSeconds: 86_400,
      sourceType: "DATA_SOURCE",
      sourceRef: `fixture://simulated-user/${unrelatedUserId}`,
      inputContract: { type: "object", properties: {} },
      outputContract: simulatedOutputContract,
    }, 201, "Unrelated user activity capability creation");
    const unrelatedCollector = await postAdmin("/api/monitor/collectors", {
      requestId: `sim-user-other-collector-${randomUUID()}`,
      name: "Unrelated user activity collector",
      sourceType: "DATA_SOURCE",
      cadenceSeconds: 86_400,
      definition: {
        capabilityId: unrelatedCapability.id,
        objectType: "user_activity",
        parameters: {},
      },
    }, 201, "Unrelated capability collector creation");
    await postAdmin(`/api/monitor/collectors/${unrelatedCollector.id}/versions/1/reviews`, {
      requestId: `sim-user-other-collector-review-${randomUUID()}`,
      expectedVersion: 1,
      decision: "approve",
      comment: "Approved cross-capability isolation fixture.",
    }, 200, "Unrelated capability collector approval");
    await postAdmin(`/api/monitor/collectors/${unrelatedCollector.id}/actions`, {
      requestId: `sim-user-other-collector-activate-${randomUUID()}`,
      expectedVersion: 1,
      action: "activate",
    }, 200, "Unrelated capability collector activation");
    const unrelatedRule = await postAdmin("/api/monitor/rules", {
      requestId: `sim-user-other-rule-${randomUUID()}`,
      name: "Unrelated capability activity rule",
      summary: "Confirms same-object-type rules stay bound to their own capability.",
      severity: "HIGH",
      definition: {
        capabilityId: unrelatedCapability.id,
        objectType: "user_activity",
        checks: [{
          id: "other-capability-synthetic-activity",
          field: "synthetic",
          operator: "equals",
          value: true,
          outcome: "RISK",
          reason: "This rule belongs only to its own capability.",
        }],
      },
    }, 201, "Unrelated capability rule creation");
    await postAdmin(`/api/monitor/rules/${unrelatedRule.id}/versions/1/reviews`, {
      requestId: `sim-user-other-rule-review-${randomUUID()}`,
      expectedVersion: 1,
      decision: "approve",
      comment: "Approved cross-capability isolation fixture.",
    }, 200, "Unrelated capability rule approval");
    await postAdmin(`/api/monitor/rules/${unrelatedRule.id}/actions`, {
      requestId: `sim-user-other-rule-activate-${randomUUID()}`,
      expectedVersion: 1,
      action: "activate",
    }, 200, "Unrelated capability rule activation");
    await postAdmin(`/api/monitor/collectors/${unrelatedCollector.id}/actions`, {
      requestId: `sim-user-other-collector-pause-${randomUUID()}`,
      expectedVersion: 1,
      action: "pause",
    }, 200, "Unrelated capability collector pause");
    // Keep this approved rule active for the scope-isolation check without
    // running its one-shot activation poll in the simulated Bot workflow.
    await database.query(
      "DELETE FROM jobs WHERE kind = 'collector.poll' AND aggregate_id = $1 AND status = 'QUEUED'",
      [unrelatedCollector.id],
    );

    const simulatedCollector = await postAdmin("/api/monitor/collectors", {
      requestId: `sim-user-collector-${randomUUID()}`,
      name: "Worker smoke simulated user collector",
      sourceType: "DATA_SOURCE",
      cadenceSeconds: 86_400,
      definition: {
        capabilityId: simulatedCapability.id,
        objectType: "user_activity",
        parameters: {},
      },
    }, 201, "Simulated user collector creation");
    await postAdmin(`/api/monitor/collectors/${simulatedCollector.id}/versions/1/reviews`, {
      requestId: `sim-user-collector-review-${randomUUID()}`,
      expectedVersion: 1,
      decision: "approve",
      comment: "Local resident Worker integration fixture.",
    }, 200, "Simulated user collector approval");

    const simulatedRule = await postAdmin("/api/monitor/rules", {
      requestId: `sim-user-rule-${randomUUID()}`,
      name: "Worker smoke synthetic activity rule",
      summary: "Routes generated user activity through the local Bot and evidence path.",
      severity: "HIGH",
      definition: {
        capabilityId: simulatedCapability.id,
        objectType: "user_activity",
        checks: [{
          id: "synthetic-user-activity",
          field: "synthetic",
          operator: "equals",
          value: true,
          outcome: "RISK",
          reason: "Synthetic user activity fixture entered the risk path.",
        }],
      },
    }, 201, "Simulated user rule creation");
    await postAdmin(`/api/monitor/rules/${simulatedRule.id}/versions/1/reviews`, {
      requestId: `sim-user-rule-review-${randomUUID()}`,
      expectedVersion: 1,
      decision: "approve",
      comment: "Local resident Worker integration fixture.",
    }, 200, "Simulated user rule approval");

    await postAdmin(`/api/monitor/collectors/${simulatedCollector.id}/actions`, {
      requestId: `sim-user-collector-activate-${randomUUID()}`,
      expectedVersion: 1,
      action: "activate",
    }, 200, "Simulated user collector activation");
    await postAdmin(`/api/monitor/rules/${simulatedRule.id}/actions`, {
      requestId: `sim-user-rule-activate-${randomUUID()}`,
      expectedVersion: 1,
      action: "activate",
    }, 200, "Simulated user rule activation");

    const simulatedBotCallStart = apiCalls.length;
    worker = launch(["--experimental-strip-types", "server/worker.ts"], botWorkerEnv(simulatedUserBotId), "Simulated user monitor worker");
    await waitFor(() => worker.stdout.includes("monitor worker ") && worker.stdout.includes(" started "),
      "simulated user Monitor worker startup", [api, worker]);

    let throttledHealth;
    await waitFor(async () => {
      const response = await fetch(`${baseUrl}/api/monitor/health`, { headers: { cookie } });
      throttledHealth = await response.json();
      return response.ok && throttledHealth.metrics?.botRateLimitedJobs >= 1
        && throttledHealth.metrics?.botRateLimitEvents24h >= 1
        && throttledHealth.issues?.some((issue) => issue.id === "bot-rate-limited");
    }, "upstream Bot rate limit to appear in scoped health", [api, worker], 5_000);
    const throttledRetry = await database.query(
      `SELECT operation.id AS "operationId", operation.status AS "operationStatus",
              operation.result->>'status' AS "resultStatus", operation.error->>'code' AS "operationError",
              retry.status AS "retryStatus", retry.last_error->>'code' AS "retryError",
              retry.last_error->>'source' AS "retrySource"
         FROM jobs AS retry
         JOIN operations AS operation
           ON operation.organization_id = retry.organization_id
          AND operation.project_id = retry.project_id AND operation.id = retry.operation_id
        WHERE retry.kind = 'source.event.bot_submit' AND retry.status = 'QUEUED'
          AND retry.last_error->>'code' = 'BOT_API_RATE_LIMITED'
          AND retry.last_error->>'source' = 'upstream'
        ORDER BY retry.created_at DESC LIMIT 1`,
    );
    assert(throttledRetry.rows.length === 1
      && throttledRetry.rows[0].operationStatus === "RUNNING"
      && throttledRetry.rows[0].resultStatus === "RETRY_QUEUED"
      && throttledRetry.rows[0].operationError === "BOT_RATE_LIMITED"
      && throttledRetry.rows[0].retryError === "BOT_API_RATE_LIMITED"
      && throttledRetry.rows[0].retrySource === "upstream",
    "The upstream rate-limited Bot submission was not durably queued for retry.");

    const simulatedCountsQuery = `SELECT
      (SELECT count(*)::integer FROM source_events
        WHERE source_id = $1 AND payload->>'userId' = $2 AND payload->>'synthetic' = 'true') AS "sourceEvents",
      (SELECT count(*)::integer FROM monitor_events WHERE source_event_id IN
        (SELECT id FROM source_events WHERE source_id = $1 AND payload->>'userId' = $2)) AS events,
      (SELECT count(*)::integer FROM verdicts WHERE outcome = 'RISK' AND event_id IN
        (SELECT id FROM monitor_events WHERE source_event_id IN
          (SELECT id FROM source_events WHERE source_id = $1 AND payload->>'userId' = $2))) AS "riskVerdicts",
      (SELECT count(*)::integer FROM evidence WHERE event_id IN
        (SELECT id FROM monitor_events WHERE source_event_id IN
          (SELECT id FROM source_events WHERE source_id = $1 AND payload->>'userId' = $2))) AS evidence,
      (SELECT count(*)::integer FROM tickets WHERE event_id IN
        (SELECT id FROM monitor_events WHERE source_event_id IN
          (SELECT id FROM source_events WHERE source_id = $1 AND payload->>'userId' = $2))) AS tickets,
      (SELECT count(*)::integer FROM notifications WHERE channel = 'in-app' AND status = 'DELIVERED'
        AND ticket_id IN (SELECT id FROM tickets WHERE event_id IN
          (SELECT id FROM monitor_events WHERE source_event_id IN
            (SELECT id FROM source_events WHERE source_id = $1 AND payload->>'userId' = $2)))) AS "deliveredNotifications",
      (SELECT count(*)::integer FROM jobs WHERE kind = 'source.event.evaluate' AND status = 'DONE'
        AND payload->>'sourceId' = $1) AS "completedEvaluationJobs"`;
    let simulatedWorkflowCounts;
    await waitFor(async () => {
      const rows = await database.query(simulatedCountsQuery, [simulatedCapability.id, simulatedUserId]);
      simulatedWorkflowCounts = rows.rows[0];
      return Object.values(simulatedWorkflowCounts).every((count) => count === 5);
    }, "simulated user events, Bot verdicts, evidence, tickets, and notifications", [api, worker], 30_000);

    const simulatedBotCalls = apiCalls.slice(simulatedBotCallStart).filter((item) =>
      item.method === "POST" && item.objectRef?.startsWith(`sim-user/${simulatedUserId}/`));
    const simulatedPostCounts = new Map();
    for (const call of simulatedBotCalls) simulatedPostCounts.set(call.objectRef, (simulatedPostCounts.get(call.objectRef) ?? 0) + 1);
    assert(simulatedBotCalls.length === 6 && simulatedBotCalls.every((item) => item.authorized)
      && simulatedPostCounts.size === 5 && [...simulatedPostCounts.values()].filter((count) => count === 2).length === 1
      && simulatedBotCalls.filter((item) => item.httpStatus === 429).length === 1,
    `Expected five simulated events plus one rate-limited retry; observed ${simulatedBotCalls.length} Bot POSTs.`);
    const resumedOperation = await database.query(
      "SELECT status, result->>'status' AS result_status FROM operations WHERE id = $1",
      [throttledRetry.rows[0].operationId],
    );
    assert(resumedOperation.rows[0]?.status === "DONE" && resumedOperation.rows[0]?.result_status === "DONE",
      "The Bot rate-limited operation did not resume and finish after the retry window.");

    const adminEventsResponse = await fetch(`${baseUrl}/api/monitor/events`, { headers: { cookie } });
    const adminEvents = await adminEventsResponse.json();
    const simulatedAdminEvents = adminEvents.items.filter((item) =>
      item.objectType === "user_activity" && item.title.includes(`sim-user/${simulatedUserId}/`));
    assert(simulatedAdminEvents.length === 5 && simulatedAdminEvents.every((item) =>
      item.verdict === "RISK" && item.evidenceCount > 0),
    "The admin event API did not expose all simulated RISK events with evidence.");
    const simulatedDetailResponse = await fetch(`${baseUrl}/api/monitor/events/${simulatedAdminEvents[0].id}`, {
      headers: { cookie },
    });
    const simulatedDetail = await simulatedDetailResponse.json();
    assert(simulatedDetailResponse.ok && simulatedDetail.event?.verdict === "RISK"
      && simulatedDetail.evidence.length > 0
      && simulatedDetail.notifications.some((item) => item.status === "DELIVERED"),
    "The admin event detail API did not expose its verdict, evidence, and delivered notification.");

    const viewerLogin = await fetch(`${baseUrl}/api/monitor/fixture-login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ identityId: "fixture-viewer" }),
    });
    const viewerSession = await viewerLogin.json();
    const viewerCookie = viewerLogin.headers.getSetCookie?.()[0]?.split(";")[0];
    assert(viewerLogin.ok && viewerSession.csrfToken && viewerCookie,
      "Could not create the synthetic viewer session for simulated-event visibility.");
    const viewerEventsResponse = await fetch(`${baseUrl}/api/monitor/events`, { headers: { cookie: viewerCookie } });
    const viewerEvents = await viewerEventsResponse.json();
    const simulatedViewerEvents = viewerEvents.items.filter((item) =>
      item.objectType === "user_activity" && item.title.includes(`sim-user/${simulatedUserId}/`));
    assert(simulatedViewerEvents.length === 5 && simulatedViewerEvents.every((item) => item.verdict === "RISK"),
      "The authorized viewer could not read the simulated risk event list.");
    const viewerDetailResponse = await fetch(`${baseUrl}/api/monitor/events/${simulatedViewerEvents[0].id}`, {
      headers: { cookie: viewerCookie },
    });
    const viewerDetail = await viewerDetailResponse.json();
    assert(viewerDetailResponse.ok && viewerDetail.event?.verdict === "RISK"
      && viewerDetail.evidence.length > 0,
    "The authorized viewer could not read evidence for a simulated risk event.");
    const simulatedSourceWorkflow = {
      ...simulatedWorkflowCounts,
      mockBotPosts: simulatedBotCalls.length,
      upstreamRateLimitedPosts: simulatedBotCalls.filter((item) => item.httpStatus === 429).length,
      recoveredRateLimitedOperations: resumedOperation.rows[0]?.status === "DONE" ? 1 : 0,
      healthObservedRateLimitedJobs: throttledHealth.metrics.botRateLimitedJobs,
      healthObservedRateLimitEvents24h: throttledHealth.metrics.botRateLimitEvents24h,
      adminVisibleEvents: simulatedAdminEvents.length,
      viewerVisibleEvents: simulatedViewerEvents.length,
      viewerVisibleEvidence: viewerDetail.evidence.length,
    };

    await stop(worker);
    const requireAllLoadBots = process.env.MONITOR_LOAD_REQUIRE_ALL_BOTS === "true";
    const requestedLoadTasks = Number(process.env.MONITOR_LOAD_TASKS ?? 4);
    if (requireAllLoadBots) {
      assert(Number.isInteger(requestedLoadTasks) && requestedLoadTasks >= mixedLoadBotCount,
        "MONITOR_LOAD_TASKS must be at least MONITOR_LOAD_BOT_COUNT when requiring every Bot instance to receive work.");
    }
    for (let index = 0; index < mixedLoadBotCount; index += 1) {
      const loadBotId = `monitorbot-load-${randomUUID().slice(0, 8)}-${index + 1}`;
      mixedLoadBotIds.add(loadBotId);
      const loadWorker = launch(["--experimental-strip-types", "server/worker.ts"], {
        ...botWorkerEnv(loadBotId), WORKER_POLL_MS: String(mixedLoadWorkerPollMs),
      },
        `Mixed-load Bot worker ${index + 1}/${mixedLoadBotCount}`);
      mixedLoadWorkers.push(loadWorker);
      await waitFor(() => loadWorker.stdout.includes("monitor worker ") && loadWorker.stdout.includes(" started "),
        `mixed-load Bot worker ${index + 1} startup`, [api, loadWorker]);
    }

    const mixedLoadCallStart = apiCalls.length;
    load = await runScript("tests/monitor/load/runner.mjs", baseUrl, {
      MONITOR_LOAD_MODE: "mixed",
      MONITOR_LOAD_BOT_COUNT: String(mixedLoadBotCount),
    });
    const mixedLoadBotCalls = apiCalls.slice(mixedLoadCallStart);
    const usedLoadBotIds = [...new Set(mixedLoadBotCalls
      .filter((item) => item.method === "POST" && item.botId)
      .map((item) => item.botId))].sort();
    load.botApiPostAttempts = mixedLoadBotCalls.filter((item) => item.method === "POST").length;
    load.botApiThreadGetCalls = mixedLoadBotCalls.filter((item) => item.method === "GET").length;
    load.monitoringTasks.botInstancesConfigured = mixedLoadBotCount;
    load.monitoringTasks.botInstancesUsed = usedLoadBotIds.length;
    load.monitoringTasks.botIdsUsed = usedLoadBotIds;
    load.monitoringTasks.workerPollIntervalMs = mixedLoadWorkerPollMs;
    load.monitoringTasks.botSubmitAttempts = load.botApiPostAttempts;
    load.monitoringTasks.botAttemptsPerAcceptedTask = load.monitoringTasks.accepted
      ? Number((load.botApiPostAttempts / load.monitoringTasks.accepted).toFixed(2))
      : null;
    load.monitoringTasks.botSendAttemptsPerTask = load.monitoringTasks.botAttemptsPerAcceptedTask;
    assert(mixedLoadBotCalls.every((item) => item.authorized), "A mixed-load Bot request did not use the synthetic fixture key.");
    assert(usedLoadBotIds.every((id) => mixedLoadBotIds.has(id)), "A mixed-load Bot request reached an unconfigured mock instance.");
    if (requireAllLoadBots) {
      assert(usedLoadBotIds.length === mixedLoadBotCount,
        `Expected work to reach all ${mixedLoadBotCount} configured mock Bots; observed ${usedLoadBotIds.length}.`);
    }
    const observationOnly = process.env.MONITOR_LOAD_OBSERVATION_ONLY === "true";
    if (observationOnly) {
      assert(load.observationOnly === true && load.acceptancePassed === false
        && load.monitoringTasks.failures.length === 0
        && load.monitoringTasks.unknownResults === 0,
      "Observation-only mode must report measurements without claiming acceptance or hiding request failures.");
    } else {
      assert(load.mode === "mixed" && load.monitoringTasks.completed === load.monitoringTasks.requested
        && load.monitoringTasks.unsettledAtEnd === 0,
      "Mixed-load monitoring tasks did not all reach a terminal result.");
    }
    if (Number(process.env.MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS ?? 0) > 0) {
      assert(load.monitoringTasks.healthObservation?.enabled
        && load.monitoringTasks.healthObservation.sampleCount > 0
        && load.monitoringTasks.healthObservation.sampleFailures === 0,
      "The configured mixed-load health sampler did not collect valid queue observations.");
    }
    const requestedViewerDuration = Number(process.env.MONITOR_LOAD_DURATION_MS ?? 0);
    if (requestedViewerDuration > 0) {
      assert(load.requestedViewerDurationMs === requestedViewerDuration
        && load.actualViewerDurationMs >= requestedViewerDuration
        && load.viewerIterationsPerIdentity?.min >= 1
        && load.monitoringTasks.arrivalWindowMs >= requestedViewerDuration - load.monitoringTasks.submissionIntervalMs
        && load.failedViewerWorkflows === 0,
      "The configured mixed soak did not span its duration or complete every viewer identity without failures.");
    }
    console.log(JSON.stringify({
      fixtureOnly: true,
      result,
      load,
      botPostCalls: posts.length,
      botHealthFixturePosts: botHealthPosts.length,
      botConfigDraftCalls: draftPosts.length,
      botThreadGetCalls: flowGets.length,
      otherPersistedThreadChecks: gets.length - flowGets.length,
      repeatedDraftVersion: repeatedDraftOperation.result?.ruleVersion,
      repeatedCollectorDraftVersion: repeatedDraftOperation.result?.collectorVersion,
      draftApprovalResumed: repeatedDraftOperation.status === "DONE",
      approvalStatus: approvalOperation.status,
      approvalResumedAfterBotApproval: approvalOperation.result?.judgmentOutcome === "VALIDATED",
      staleRuleVersionStatus: staleRuleVersionOperation.result?.judgmentOutcome,
      staleRuleVersionEvidenceCount: staleRuleVersionVerdict.rows[0]?.evidenceIds?.length,
      revokedSourceStatus: revokedSourceOperation.result?.judgmentOutcome,
      revokedSourceEvidenceCount: revokedSourceVerdict.rows[0]?.evidenceIds?.length,
      changedSourceAuthorizationStatus: changedSourceVersionOperation.result?.judgmentOutcome,
      changedSourceAuthorizationEvidenceCount: changedSourceVersionVerdict.rows[0]?.evidenceIds?.length,
      lostReceiptStatus: lostOperation.status,
      malformedVerdictStatus: invalidOperation.error?.code,
      botHealthAfterExplicitFailure: botUnavailableHealth.metrics.botConnectivity,
      healthObservedUnavailableBots: botUnavailableHealth.metrics.currentUnavailableBots,
      botHealthAfterSuccessfulCall: botRecoveryHealth.metrics.botConnectivity,
      healthObservedUnavailableBotsAfterSuccess: botRecoveryHealth.metrics.currentUnavailableBots,
      interruptedStatus: crashOperation.status,
      needsDataStatus: needsDataOperation.status,
      needsDataJudgment: needsDataOperation.result?.judgmentOutcome,
      needsDataThreadReused: needsDataCalls.slice(1).every((call) => call.bodyThread === needsDataCalls[0].thread),
      supplementalEvidenceAdded: finalNeedsDataEvent.evidenceCount > evidenceCountBeforeSupplementalRead,
      simulatedSourceWorkflow,
      ambiguousOrInterruptedPostResent: false,
      apiKeyInPrompt: false,
    }));
  } finally {
    pendingCrashResponse?.();
    pendingNeedsDataResponse?.();
    pendingRuleVersionChangeResponse?.();
    pendingSourceRevocationResponse?.();
    await database.end();
    await Promise.all(mixedLoadWorkers.map((handle) => stop(handle)));
    mixedLoadWorkers.length = 0;
    await stop(worker);
    await stop(api);
    if (server?.listening) await new Promise((resolve) => server.close(() => resolve()));
    if (socketServer?.listening) await new Promise((resolve) => socketServer.close(() => resolve()));
    if (socketPath) await unlink(socketPath).catch(() => undefined);
  }
}

main().catch(async (error) => {
  pendingCrashResponse?.();
  pendingRuleVersionChangeResponse?.();
  pendingSourceRevocationResponse?.();
  for (const handle of processes.slice().reverse()) await stop(handle);
  if (server?.listening) await new Promise((resolve) => server.close(() => resolve()));
  if (socketServer?.listening) await new Promise((resolve) => socketServer.close(() => resolve()));
  if (socketPath) await unlink(socketPath).catch(() => undefined);
  process.stderr.write(`${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
