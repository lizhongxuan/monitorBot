import os from "node:os";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

const base = new URL(process.env.MONITOR_BASE_URL ?? "http://127.0.0.1:4170");
if (base.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) {
  throw new Error("Load smoke test only supports a local loopback HTTP server.");
}

const mode = process.env.MONITOR_LOAD_MODE ?? "read-only";
if (mode !== "read-only" && mode !== "mixed") {
  throw new Error("MONITOR_LOAD_MODE must be read-only or mixed.");
}

function boundedInteger(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return value;
}

const count = 100;
const monitoringTaskCount = mode === "mixed" ? boundedInteger("MONITOR_LOAD_TASKS", 4, 1, 20) : 0;
const taskIntervalMs = boundedInteger("MONITOR_LOAD_TASK_INTERVAL_MS", 100, 0, 5_000);
const operationTimeoutMs = boundedInteger("MONITOR_LOAD_OPERATION_TIMEOUT_MS", 10_000, 500, 25_000);
const configuredBotCount = process.env.MONITOR_LOAD_BOT_COUNT === undefined
  ? null : boundedInteger("MONITOR_LOAD_BOT_COUNT", 0, 0, 100);
const memoryBefore = process.memoryUsage().rss;
const runId = randomUUID();

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function percentileSummary(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const percentile = (p) => sorted.length ? Math.round(sorted[Math.ceil(p * sorted.length) - 1] ?? 0) : null;
  return {
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: sorted.length ? Math.round(sorted.at(-1) ?? 0) : null,
  };
}

async function login(identityId) {
  const response = await fetch(new URL("/api/monitor/fixture-login", base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityId }),
  });
  const session = await response.json();
  if (!response.ok || !session.csrfToken) throw new Error(`Fixture login rejected (${response.status}).`);
  const cookie = response.headers.getSetCookie?.()[0]?.split(";")[0];
  if (!cookie) throw new Error("Fixture session cookie was not returned.");
  return { identityId, cookie, csrfToken: session.csrfToken };
}

async function jsonRequest(path, options = {}) {
  const response = await fetch(new URL(path, base), options);
  let data;
  try {
    data = response.status === 204 ? null : await response.json();
  } catch {
    data = null;
  }
  return { response, data };
}

const sessions = await Promise.all(Array.from({ length: count }, (_, index) => login(`fixture-load-${String(index + 1).padStart(4, "0")}`)));
const uniqueUsers = new Set(sessions.map((session) => session.identityId));
assert(uniqueUsers.size === count, "Load identities are not unique.");

let admin;
let monitoringTarget;
if (mode === "mixed") {
  admin = await login("fixture-admin");
  const authHeaders = { cookie: admin.cookie };
  const [rulesResult, capabilitiesResult] = await Promise.all([
    jsonRequest("/api/monitor/rules", { headers: authHeaders }),
    jsonRequest("/api/monitor/capabilities", { headers: authHeaders }),
  ]);
  assert(rulesResult.response.ok && Array.isArray(rulesResult.data?.items),
    `Could not list rules required for mixed load (${rulesResult.response.status}).`);
  assert(capabilitiesResult.response.ok && Array.isArray(capabilitiesResult.data?.items),
    `Could not list capabilities required for mixed load (${capabilitiesResult.response.status}).`);
  const capabilities = capabilitiesResult.data.items;
  const activeRules = rulesResult.data.items.filter((rule) => rule.status === "ACTIVE");
  for (const rule of activeRules) {
    const version = rule.versions?.find((item) => item.version === rule.approvedVersion && item.status === "APPROVED");
    const definition = version?.definition;
    const capabilityId = definition && typeof definition === "object" ? definition.capabilityId : undefined;
    const capability = capabilities.find((item) => item.id === capabilityId
      && ["DATA_SOURCE", "API"].includes(item.sourceType)
      && item.status === "AVAILABLE"
      && typeof item.objectType === "string" && item.objectType.length > 0);
    if (capability) {
      monitoringTarget = { capability, rule: { id: rule.id, version: version.version } };
      break;
    }
  }
  assert(monitoringTarget,
    "Mixed mode requires an active approved rule bound to an active DATA_SOURCE/API capability. Run the synthetic e2e setup first.");
}

const viewerLatencies = [];
const viewerFailures = [];
let visibleEventCount = 0;
let visibleEvidenceCount = 0;
let viewerReadCalls = 0;

async function runViewerWorkflows() {
  await Promise.all(sessions.map(async (session) => {
    const workflowStartedAt = performance.now();
    try {
      viewerReadCalls += 1;
      const listResponse = await fetch(new URL("/api/monitor/events", base), { headers: { cookie: session.cookie } });
      const list = await listResponse.json();
      if (!listResponse.ok || !Array.isArray(list.items)) {
        viewerFailures.push({ identityId: session.identityId, status: listResponse.status });
        viewerLatencies.push(performance.now() - workflowStartedAt);
        return;
      }
      visibleEventCount += list.items.length;
      const event = list.items.find((item) => typeof item.id === "string" && Number(item.evidenceCount) > 0);
      if (!event) {
        viewerFailures.push({ identityId: session.identityId, status: "no_event_with_evidence" });
        viewerLatencies.push(performance.now() - workflowStartedAt);
        return;
      }
      viewerReadCalls += 1;
      const detailResponse = await fetch(new URL(`/api/monitor/events/${encodeURIComponent(event.id)}`, base), {
        headers: { cookie: session.cookie },
      });
      const detail = await detailResponse.json();
      if (!detailResponse.ok || !Array.isArray(detail.evidence) || detail.evidence.length === 0) {
        viewerFailures.push({ identityId: session.identityId, status: detailResponse.ok ? "evidence_missing" : detailResponse.status });
        viewerLatencies.push(performance.now() - workflowStartedAt);
        return;
      }
      visibleEvidenceCount += detail.evidence.length;
      viewerLatencies.push(performance.now() - workflowStartedAt);
    } catch {
      viewerLatencies.push(performance.now() - workflowStartedAt);
      viewerFailures.push({ identityId: session.identityId, status: "connection_error" });
    }
  }));
}

async function runMonitoringTasks() {
  if (mode !== "mixed") {
    return {
      requested: 0,
      accepted: [],
      statuses: [],
      failures: [],
      unknown: 0,
      unsettled: 0,
      submitAttempts: 0,
      submitWindowMs: 0,
      pollCalls: 0,
      submissionLatencies: [],
      taskLatencies: [],
    };
  }

  const headers = {
    cookie: admin.cookie,
    "x-csrf-token": admin.csrfToken,
    "content-type": "application/json",
  };
  const accepted = [];
  const failures = [];
  const submissionLatencies = [];
  const taskLatencies = [];
  const submissionStartedAt = [];
  let submitAttempts = 0;
  let pollCalls = 0;
  const submitStartedAt = performance.now();
  await Promise.all(Array.from({ length: monitoringTaskCount }, async (_, index) => {
    const dueAt = submitStartedAt + index * taskIntervalMs;
    const remainingDelay = dueAt - performance.now();
    if (remainingDelay > 0) await new Promise((resolve) => setTimeout(resolve, remainingDelay));
    const submittedAt = performance.now();
    submissionStartedAt.push(submittedAt);
    const objectRef = `mixed-load-${runId.slice(0, 8)}-${String(index + 1).padStart(2, "0")}`;
    submitAttempts += 1;
    const requestStartedAt = performance.now();
    try {
      const { response, data } = await jsonRequest(`/api/monitor/sources/${encodeURIComponent(monitoringTarget.capability.id)}/events`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          requestId: `mixed-load-request-${runId}-${index + 1}`,
          sourceEventId: `mixed-load-source-${runId}-${index + 1}`,
          objectType: monitoringTarget.capability.objectType,
          objectRef,
          payload: { riskFlag: true, summary: "Synthetic mixed-load monitoring event." },
        }),
      });
      if (response.status !== 202 || typeof data?.operationId !== "string") {
        failures.push({ objectRef, status: response.status, code: data?.error?.code ?? "submission_rejected" });
        submissionLatencies.push(performance.now() - requestStartedAt);
        return;
      }
      submissionLatencies.push(performance.now() - requestStartedAt);
      accepted.push({ objectRef, operationId: data.operationId, submittedAt });
    } catch {
      submissionLatencies.push(performance.now() - requestStartedAt);
      failures.push({ objectRef, status: "connection_error" });
    }
  }));
  const firstSubmissionAt = Math.min(...submissionStartedAt);
  const lastSubmissionAt = Math.max(...submissionStartedAt);
  const submitWindowMs = Math.max(1, lastSubmissionAt - firstSubmissionAt + taskIntervalMs);

  const deadline = Date.now() + operationTimeoutMs;
  const statuses = new Map();
  const pending = new Set(accepted.map((item) => item.operationId));
  while (pending.size > 0 && Date.now() < deadline) {
    await Promise.all([...pending].map(async (operationId) => {
      pollCalls += 1;
      try {
        const { response, data } = await jsonRequest(`/api/monitor/operations/${encodeURIComponent(operationId)}`, {
          headers: { cookie: admin.cookie },
        });
        if (!response.ok || typeof data?.status !== "string") {
          statuses.set(operationId, `HTTP_${response.status}`);
          failures.push({ operationId, status: response.status, code: data?.error?.code ?? "operation_lookup_failed" });
          pending.delete(operationId);
          return;
        }
        statuses.set(operationId, data.status);
        if (["DONE", "FAILED", "SUBMIT_UNKNOWN"].includes(data.status)) {
          pending.delete(operationId);
          const item = accepted.find((candidate) => candidate.operationId === operationId);
          if (item) taskLatencies.push(performance.now() - item.submittedAt);
          if (data.status === "FAILED") failures.push({ operationId, status: data.status, code: data.error?.code ?? "operation_failed" });
        }
      } catch {
        statuses.set(operationId, "connection_error");
        failures.push({ operationId, status: "connection_error" });
        pending.delete(operationId);
      }
    }));
    if (pending.size > 0) await new Promise((resolve) => setTimeout(resolve, 200));
  }

  const unknown = [...statuses.values()].filter((status) => status === "SUBMIT_UNKNOWN").length;
  return {
    requested: monitoringTaskCount,
    accepted,
    statuses: accepted.map((item) => ({ operationId: item.operationId, status: statuses.get(item.operationId) ?? "UNSETTLED" })),
    failures,
    unknown,
    unsettled: pending.size,
    submitAttempts,
    submitWindowMs,
    pollCalls,
    submissionLatencies,
    taskLatencies,
  };
}

const startedAt = performance.now();
const [viewerElapsedMs, monitoringResult] = await Promise.all([
  (async () => {
    const viewerStartedAt = performance.now();
    await runViewerWorkflows();
    return performance.now() - viewerStartedAt;
  })(),
  runMonitoringTasks(),
]);
const elapsedMs = performance.now() - startedAt;
const memoryAfter = process.memoryUsage().rss;
const totalFailures = viewerFailures.length + monitoringResult.failures.length;
const combinedLatencies = [...viewerLatencies, ...monitoringResult.taskLatencies];
const acceptedTaskCount = monitoringResult.accepted.length;
const successfulTaskCount = monitoringResult.statuses.filter((item) => item.status === "DONE").length;
const taskArrivalRate = monitoringResult.submitWindowMs > 0
  ? Number((monitoringResult.submitAttempts / (monitoringResult.submitWindowMs / 1000)).toFixed(2)) : 0;
const acceptedTaskArrivalRate = monitoringResult.submitWindowMs > 0
  ? Number((acceptedTaskCount / (monitoringResult.submitWindowMs / 1000)).toFixed(2)) : 0;
const result = {
  test: mode === "mixed" ? "synthetic mixed viewer and monitoring-task burst" : "synthetic fixture event and evidence read burst",
  mode,
  fixtureOnly: true,
  identities: uniqueUsers.size,
  completedViewerWorkflows: viewerLatencies.length - viewerFailures.length,
  attemptedViewerWorkflows: viewerLatencies.length,
  viewerReadCalls,
  failedViewerWorkflows: viewerFailures.length,
  viewerFailures,
  monitoringTasks: {
    requested: monitoringResult.requested,
    accepted: acceptedTaskCount,
    target: monitoringTarget ? {
      ruleId: monitoringTarget.rule.id,
      ruleVersion: monitoringTarget.rule.version,
      capabilityId: monitoringTarget.capability.id,
    } : null,
    completed: successfulTaskCount,
    submitAttempts: monitoringResult.submitAttempts,
    sourceEventSubmitAttemptsPerRequestedTask: monitoringResult.requested ? Number((monitoringResult.submitAttempts / monitoringResult.requested).toFixed(2)) : null,
    botSendAttemptsPerTask: null,
    botCountN: configuredBotCount,
    botCountSource: configuredBotCount === null ? "unknown; not provided to this runner" : "MONITOR_LOAD_BOT_COUNT",
    arrivalRateLambdaPerSecond: taskArrivalRate,
    acceptedTaskArrivalRatePerSecond: acceptedTaskArrivalRate,
    arrivalWindowMs: Math.round(monitoringResult.submitWindowMs),
    sourceEventSubmissionLatencyMs: percentileSummary(monitoringResult.submissionLatencies),
    operationPollCalls: monitoringResult.pollCalls,
    unknownResults: monitoringResult.unknown,
    unsettledAtEnd: monitoringResult.unsettled,
    statuses: monitoringResult.statuses,
    failures: monitoringResult.failures,
    operationLatencyMs: percentileSummary(monitoringResult.taskLatencies),
  },
  combinedWorkflowCount: combinedLatencies.length,
  failedWorkflows: totalFailures,
  totalElapsedMs: Math.round(elapsedMs),
  combinedThroughputPerSecond: Number((combinedLatencies.length / (elapsedMs / 1000)).toFixed(1)),
  viewerThroughputPerSecond: Number((viewerLatencies.length / (viewerElapsedMs / 1000)).toFixed(1)),
  latencyMs: percentileSummary(combinedLatencies),
  viewerLatencyMs: percentileSummary(viewerLatencies),
  totalVisibleEventRows: visibleEventCount,
  totalVisibleEvidenceRecords: visibleEvidenceCount,
  processRssBytesBefore: memoryBefore,
  processRssBytesAfter: memoryAfter,
  cpuCount: os.cpus().length,
  loadAverage: os.loadavg(),
  thresholds: "not configured; measurement only",
};
console.log(JSON.stringify(result));
if (totalFailures || monitoringResult.unsettled > 0 || (mode === "mixed" && successfulTaskCount !== monitoringTaskCount)) process.exitCode = 1;
