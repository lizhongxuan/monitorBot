import { randomUUID } from "node:crypto";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function isLoopback(hostname) {
  const host = hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

const monitorBase = new URL(process.env.MONITOR_BASE_URL ?? "http://127.0.0.1:4170");
assert(monitorBase.protocol === "http:" && isLoopback(monitorBase.hostname),
  "Real Bot smoke only accepts a loopback MonitorBot URL.");

const botBaseText = process.env.OPENMAUSBOT_BASE_URL;
const botId = process.env.OPENMAUSBOT_BOT_ID;
assert(botBaseText && botId && process.env.OPENMAUSBOT_API_KEY,
  "OpenMausBot URL, Bot ID, or Bot API key is not configured in the local environment.");
const botBase = new URL(botBaseText);
assert(botBase.protocol === "http:" && isLoopback(botBase.hostname) && botBase.port === "28800",
  "Real Bot smoke is restricted to the local OpenMausBot webhook on port 28800.");

const timeoutMs = Number(process.env.MONITOR_E2E_OPERATION_TIMEOUT_MS ?? "180000");
assert(Number.isInteger(timeoutMs) && timeoutMs >= 30_000 && timeoutMs <= 300_000,
  "MONITOR_E2E_OPERATION_TIMEOUT_MS must be from 30000 through 300000.");

async function api(auth, method, path, body) {
  const response = await fetch(new URL(path, monitorBase), {
    method,
    headers: {
      ...(auth ? { cookie: auth.cookie } : {}),
      ...(auth && !["GET", "HEAD", "OPTIONS"].includes(method) ? { "x-csrf-token": auth.csrfToken } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let data = null;
  if (response.status !== 204) {
    try { data = await response.json(); } catch { data = null; }
  }
  return { status: response.status, data };
}

function requireStatus(result, expected, label) {
  assert(result.status === expected,
    label + " failed with HTTP " + result.status + " (" + (result.data?.error?.code ?? "no error code") + ").");
  return result.data;
}

async function loginAdmin() {
  const response = await fetch(new URL("/api/monitor/fixture-login", monitorBase), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityId: "fixture-admin" }),
  });
  const data = await response.json();
  const cookie = response.headers.getSetCookie?.()[0]?.split(";")[0];
  assert(response.ok && data.csrfToken && cookie, "Local fixture admin login failed.");
  return { cookie, csrfToken: data.csrfToken };
}

async function waitForOperation(auth, operationId) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "not_checked";
  while (Date.now() < deadline) {
    const response = await api(auth, "GET", "/api/monitor/operations/" + operationId);
    requireStatus(response, 200, "Operation poll");
    lastStatus = response.data.status;
    if (["DONE", "FAILED", "SUBMIT_UNKNOWN"].includes(lastStatus)) return response.data;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("Real Bot operation timed out; last status was " + lastStatus + ".");
}

async function waitForCollectorPoll(auth, baselineEvents, baselineSuccessfulPolls) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const response = await api(auth, "GET", "/api/monitor/health");
    requireStatus(response, 200, "Health poll");
    const metrics = response.data.metrics;
    if (metrics.sourceEvents > baselineEvents
      && metrics.successfulCollectorPollJobs24h > baselineSuccessfulPolls) {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("The fixture collector did not finish its initial sample poll.");
}

async function pauseConfig(auth, kind, id, version, runId) {
  if (!id) return;
  try {
    await api(auth, "POST", "/api/monitor/" + kind + "/" + id + "/actions", {
      requestId: "real-needs-data-cleanup-" + kind + "-" + runId,
      expectedVersion: version,
      action: "pause",
    });
  } catch { /* Cleanup is best effort; all created values are synthetic and isolated. */ }
}

const options = await (await fetch(new URL("/api/monitor/auth/options", monitorBase))).json();
assert(options.fixtureLoginEnabled,
  "Fixture authentication must be enabled on the loopback MonitorBot API.");
const admin = await loginAdmin();
const runId = randomUUID();
const objectType = "real_needs_data_" + runId.slice(0, 8);
const objectRef = "synthetic-needs-data-" + runId;
const noteValue = "release-blocked-" + runId.slice(0, 8);
const skillRef = "fixture://real-skill-guidance-" + runId;
const skillContent = "For this synthetic release review, use only the approved rule and cited evidence. Use needs_data only for authorized fields missing from the current evidence. If multiple authorized fields are needed, request them together when possible. Do not issue a final verdict until the required fields are present. If the authorized supplemental note confirms release-blocked, retain the configured risk outcome.";
let capabilityId;
let collectorId;
let ruleId;
let collectorVersion = 1;
let ruleVersion = 1;

try {
  const before = requireStatus(await api(admin, "GET", "/api/monitor/health"), 200, "Initial health read");
  const baselineEvents = before.metrics.sourceEvents;
  const baselineSuccessfulPolls = before.metrics.successfulCollectorPollJobs24h;

  requireStatus(await api(admin, "POST", "/api/monitor/capabilities", {
    requestId: "real-needs-data-skill-" + runId,
    name: "Synthetic release review guidance " + runId.slice(0, 8),
    domain: "real model smoke",
    objectType,
    scope: "fixture project",
    freshnessSeconds: 300,
    sourceType: "SKILL",
    sourceRef: skillRef,
    skillContent,
  }), 201, "Versioned Skill creation");

  const capability = requireStatus(await api(admin, "POST", "/api/monitor/capabilities", {
    requestId: "real-needs-data-capability-" + runId,
    name: "Synthetic authorized supplemental source " + runId.slice(0, 8),
    domain: "real model smoke",
    objectType,
    scope: "fixture project",
    freshnessSeconds: 300,
    sourceType: "sample",
    sourceRef: "fixture://real-needs-data-" + runId,
    outputContract: {
      type: "object",
      required: ["riskFlag", "supplementalNote", "approvalState"],
      properties: {
        riskFlag: { type: "boolean" },
        supplementalNote: { type: "string" },
        approvalState: { type: "string" },
      },
    },
  }), 201, "Capability creation");
  capabilityId = capability.id;

  const sampleTime = new Date().toISOString();
  const collector = requireStatus(await api(admin, "POST", "/api/monitor/collectors", {
    requestId: "real-needs-data-collector-" + runId,
    name: "Synthetic supplemental collector " + runId.slice(0, 8),
    sourceType: "DATA_SOURCE",
    definition: {
      capabilityId,
      objectType,
      parameters: {},
      sampleEvents: [{
        sourceEventId: "supplemental-seed-" + runId,
        objectType,
        objectRef,
        happenedAt: new Date(Date.now() - 60_000).toISOString(),
        sourceObservedAt: sampleTime,
        payload: {
          riskFlag: true,
          supplementalNote: noteValue,
          approvalState: "approved",
          summary: "Synthetic source row available only to the approved fixture collector.",
        },
      }],
    },
  }), 201, "Collector creation");
  collectorId = collector.id;

  requireStatus(await api(admin, "POST",
    "/api/monitor/collectors/" + collectorId + "/versions/1/reviews", {
      requestId: "real-needs-data-collector-review-" + runId,
      expectedVersion: 1,
      decision: "approve",
    }), 200, "Collector approval");
  requireStatus(await api(admin, "POST",
    "/api/monitor/collectors/" + collectorId + "/actions", {
      requestId: "real-needs-data-collector-activate-" + runId,
      expectedVersion: 1,
      action: "activate",
    }), 200, "Collector activation");
  await waitForCollectorPoll(admin, baselineEvents, baselineSuccessfulPolls);

  const rule = requireStatus(await api(admin, "POST", "/api/monitor/rules", {
    requestId: "real-needs-data-rule-" + runId,
    name: "Synthetic supplemental-note risk " + runId.slice(0, 8),
    summary: "Real model smoke for authorized missing fields.",
    severity: "HIGH",
    skillRef,
    definition: {
      objectType,
      capabilityId,
      checks: [{
        id: "blocked-release-has-approved-record",
        allOf: [
          { field: "supplementalNote", operator: "contains", value: "release-blocked" },
          { field: "approvalState", operator: "equals", value: "approved" },
        ],
        outcome: "RISK",
        reason: "The authorized note marks the synthetic release as blocked and its approval record is present.",
      }],
    },
  }), 201, "Rule creation");
  ruleId = rule.id;

  requireStatus(await api(admin, "POST",
    "/api/monitor/rules/" + ruleId + "/versions/1/reviews", {
      requestId: "real-needs-data-rule-review-" + runId,
      expectedVersion: 1,
      decision: "approve",
    }), 200, "Rule approval");
  requireStatus(await api(admin, "POST",
    "/api/monitor/rules/" + ruleId + "/actions", {
      requestId: "real-needs-data-rule-activate-" + runId,
      expectedVersion: 1,
      action: "activate",
    }), 200, "Rule activation");

  const submitted = requireStatus(await api(admin, "POST",
    "/api/monitor/sources/" + capabilityId + "/events", {
      requestId: "real-needs-data-event-" + runId,
      sourceEventId: "real-needs-data-event-" + runId,
      objectType,
      objectRef,
      happenedAt: new Date().toISOString(),
      payload: {
        riskFlag: true,
        summary: "Synthetic event omits two fields that the approved source can provide.",
      },
    }), 202, "Synthetic event submission");
  assert(submitted.operationId, "Source event did not create a persistent operation.");

  const operation = await waitForOperation(admin, submitted.operationId);
  assert(operation.status === "DONE" && operation.result?.status === "DONE",
    "Real Bot did not complete the supplemental-data operation.");
  assert(operation.result.botId === botId && typeof operation.result.thread === "string",
    "The operation did not report the configured OpenMausBot Bot and its thread.");
  const dataRound = Number(operation.result.dataRound);
  assert(dataRound >= 1 && dataRound <= 2
    && Array.isArray(operation.result.supplementalEvidenceIds)
    && operation.result.supplementalEvidenceIds.length === dataRound,
    "The real Bot did not request and receive authorized supplemental evidence within the round limit.");
  assert(operation.result.judgmentOutcome === "VALIDATED",
    "The final real Bot response was not accepted by the verdict contract.");
  const skillSnapshot = operation.result.judgmentPlan?.targets?.find((target) => target.ruleId === ruleId)?.skillSnapshot;
  assert(skillSnapshot?.skillRef === skillRef && skillSnapshot.capabilityVersion === 1
    && skillSnapshot.contentSha256 && skillSnapshot.content === skillContent,
    "The persisted Bot judgment plan did not retain the exact registered Skill version.");
  const targetPlan = operation.result.judgmentPlan?.targets?.find((target) => target.ruleId === ruleId);
  const supplementalFieldSets = Array.isArray(targetPlan?.supportingEvidence)
    ? targetPlan.supportingEvidence.slice(1).map((item) => Object.keys(item.fields ?? {}).sort())
    : [];
  const supplementalFields = new Set(supplementalFieldSets.flat());
  assert(supplementalFields.has("supplementalNote") && supplementalFields.has("approvalState")
    && supplementalFieldSets.every((fields) => fields.every((field) => ["supplementalNote", "approvalState"].includes(field))),
  "The real Bot did not retrieve exactly the two authorized fields from the approved fixture source.");
  assert(Array.isArray(operation.result.results)
    && operation.result.results.some((item) => item.outcome === "RISK"),
    "The final verdict did not honor the approved matching risk rule.");

  const eventList = requireStatus(await api(admin, "GET", "/api/monitor/events"), 200, "Event list");
  const event = eventList.items.find((item) => item.title.includes(objectRef));
  assert(event, "The real needs_data event was not persisted.");
  const detail = requireStatus(await api(admin, "GET", "/api/monitor/events/" + event.id), 200, "Event detail");
  assert(detail.event.verdict === "RISK"
    && detail.event.evidenceCount === 1 + operation.result.supplementalEvidenceIds.length
    && detail.ticket,
    "Supplemental evidence, the risk verdict, or the ticket were not persisted.");

  console.log(JSON.stringify({
    fixtureOnly: true,
    realOpenMausBot: true,
    verdict: detail.event.verdict,
    dataRound: operation.result.dataRound,
    supplementalEvidenceCount: operation.result.supplementalEvidenceIds.length,
    supplementalFieldSets,
    evidenceCount: detail.event.evidenceCount,
    ticketCreated: Boolean(detail.ticket),
    skillGuidanceVersion: skillSnapshot.capabilityVersion,
    skillGuidanceSha256: skillSnapshot.contentSha256,
    validation: operation.result.validation,
  }));
} finally {
  await pauseConfig(admin, "rules", ruleId, ruleVersion, runId);
  await pauseConfig(admin, "collectors", collectorId, collectorVersion, runId);
}
