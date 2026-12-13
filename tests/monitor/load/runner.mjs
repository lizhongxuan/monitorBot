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
const viewerDurationMs = boundedInteger("MONITOR_LOAD_DURATION_MS", 0, 0, 120_000);
const viewerIntervalMs = boundedInteger("MONITOR_LOAD_VIEWER_INTERVAL_MS", 1_000, 250, 5_000);
const monitoringTaskCount = mode === "mixed" ? boundedInteger("MONITOR_LOAD_TASKS", 4, 1, 100) : 0;
const defaultTaskIntervalMs = viewerDurationMs > 0 && mode === "mixed"
  ? Math.max(1, Math.floor(viewerDurationMs / monitoringTaskCount)) : 100;
const taskIntervalMs = boundedInteger("MONITOR_LOAD_TASK_INTERVAL_MS", defaultTaskIntervalMs, 0, 120_000);
const healthSampleIntervalMs = mode === "mixed"
  ? boundedInteger("MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS", 0, 0, 5_000) : 0;
const operationTimeoutMs = boundedInteger("MONITOR_LOAD_OPERATION_TIMEOUT_MS", 10_000, 500, 25_000);
const observationOnly = process.env.MONITOR_LOAD_OBSERVATION_ONLY === "true";
const configuredBotCount = process.env.MONITOR_LOAD_BOT_COUNT === undefined
  ? null : boundedInteger("MONITOR_LOAD_BOT_COUNT", 0, 0, 100);
const runId = randomUUID();

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function percentileSummary(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const percentile = (p) => sorted.length ? Math.round(sorted[Math.ceil(p * sorted.length) - 1] ?? 0) : null;
  return {
    min: sorted.length ? Math.round(sorted[0] ?? 0) : null,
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
  const viewerStartedAt = performance.now();
  const deadline = viewerDurationMs > 0 ? viewerStartedAt + viewerDurationMs : null;
  const iterationsPerIdentity = [];
  await Promise.all(sessions.map(async (session) => {
    let iteration = 0;
    do {
      iteration += 1;
      const workflowStartedAt = performance.now();
      try {
        viewerReadCalls += 1;
        const listResponse = await fetch(new URL("/api/monitor/events", base), { headers: { cookie: session.cookie } });
        const list = await listResponse.json();
        if (!listResponse.ok || !Array.isArray(list.items)) {
          viewerFailures.push({ identityId: session.identityId, iteration, status: listResponse.status });
          viewerLatencies.push(performance.now() - workflowStartedAt);
        } else {
          visibleEventCount += list.items.length;
          const event = list.items.find((item) => typeof item.id === "string" && Number(item.evidenceCount) > 0);
          if (!event) {
            viewerFailures.push({ identityId: session.identityId, iteration, status: "no_event_with_evidence" });
            viewerLatencies.push(performance.now() - workflowStartedAt);
          } else {
            viewerReadCalls += 1;
            const detailResponse = await fetch(new URL(`/api/monitor/events/${encodeURIComponent(event.id)}`, base), {
              headers: { cookie: session.cookie },
            });
            const detail = await detailResponse.json();
            if (!detailResponse.ok || !Array.isArray(detail.evidence) || detail.evidence.length === 0) {
              viewerFailures.push({ identityId: session.identityId, iteration,
                status: detailResponse.ok ? "evidence_missing" : detailResponse.status });
            } else {
              visibleEvidenceCount += detail.evidence.length;
            }
            viewerLatencies.push(performance.now() - workflowStartedAt);
          }
        }
      } catch {
        viewerLatencies.push(performance.now() - workflowStartedAt);
        viewerFailures.push({ identityId: session.identityId, iteration, status: "connection_error" });
      }
      const remaining = deadline === null ? 0 : deadline - performance.now();
      if (deadline === null || remaining <= 0) break;
      const waitMs = Math.min(Math.max(0, viewerIntervalMs - (performance.now() - workflowStartedAt)), remaining);
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    } while (deadline !== null && performance.now() < deadline);
    iterationsPerIdentity.push(iteration);
  }));
  return { elapsedMs: performance.now() - viewerStartedAt, iterationsPerIdentity };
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
      healthObservation: { enabled: false, sampleCount: 0, sampleFailures: 0 },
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
  const statuses = new Map();
  const pending = new Set();
  let submitAttempts = 0;
  let pollCalls = 0;
  let healthSampling = healthSampleIntervalMs > 0;
  let healthSampleFailures = 0;
  const healthSamples = [];
  const submitStartedAt = performance.now();

  const healthSampler = (async () => {
    while (healthSampling) {
      try {
        const { response, data } = await jsonRequest("/api/monitor/health", {
          headers: { cookie: admin.cookie },
        });
        const metrics = data?.metrics;
        if (!response.ok || !metrics || typeof metrics !== "object") {
          healthSampleFailures += 1;
        } else {
          healthSamples.push({
            queuedJobs: Number(metrics.queuedJobs ?? 0),
            runningJobs: Number(metrics.runningJobs ?? 0),
            activeOperations: Number(metrics.activeOperations ?? 0),
            oldestReadyJobWaitSeconds: Number(metrics.oldestReadyJobWaitSeconds ?? 0),
            botRateLimitedJobs: Number(metrics.botRateLimitedJobs ?? 0),
          });
        }
      } catch {
        healthSampleFailures += 1;
      }
      if (healthSampling) await new Promise((resolve) => setTimeout(resolve, healthSampleIntervalMs));
    }
  })();

  async function pollOperation(item) {
    const deadline = Date.now() + operationTimeoutMs;
    pending.add(item.operationId);
    while (Date.now() < deadline) {
      pollCalls += 1;
      try {
        const { response, data } = await jsonRequest(`/api/monitor/operations/${encodeURIComponent(item.operationId)}`, {
          headers: { cookie: admin.cookie },
        });
        if (!response.ok || typeof data?.status !== "string") {
          statuses.set(item.operationId, `HTTP_${response.status}`);
          failures.push({ operationId: item.operationId, status: response.status,
            code: data?.error?.code ?? "operation_lookup_failed" });
          pending.delete(item.operationId);
          return;
        }
        statuses.set(item.operationId, data.status);
        if (["DONE", "FAILED", "SUBMIT_UNKNOWN"].includes(data.status)) {
          pending.delete(item.operationId);
          taskLatencies.push(performance.now() - item.submittedAt);
          if (data.status === "FAILED") failures.push({ operationId: item.operationId, status: data.status,
            code: data.error?.code ?? "operation_failed" });
          return;
        }
      } catch {
        statuses.set(item.operationId, "connection_error");
        failures.push({ operationId: item.operationId, status: "connection_error" });
        pending.delete(item.operationId);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    statuses.set(item.operationId, "UNSETTLED");
  }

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
      const item = { objectRef, operationId: data.operationId, submittedAt };
      accepted.push(item);
      await pollOperation(item);
    } catch {
      submissionLatencies.push(performance.now() - requestStartedAt);
      failures.push({ objectRef, status: "connection_error" });
    }
  }));
  healthSampling = false;
  await healthSampler;
  const firstSubmissionAt = Math.min(...submissionStartedAt);
  const lastSubmissionAt = Math.max(...submissionStartedAt);
  const submitWindowMs = Math.max(1, lastSubmissionAt - firstSubmissionAt + taskIntervalMs);
  const unknown = [...statuses.values()].filter((status) => status === "SUBMIT_UNKNOWN").length;
  const healthMetricMax = (name) => healthSamples.length
    ? Math.max(...healthSamples.map((sample) => sample[name])) : 0;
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
    healthObservation: {
      enabled: healthSampleIntervalMs > 0,
      intervalMs: healthSampleIntervalMs,
      sampleCount: healthSamples.length,
      sampleFailures: healthSampleFailures,
      maxQueuedJobs: healthMetricMax("queuedJobs"),
      maxRunningJobs: healthMetricMax("runningJobs"),
      maxActiveOperations: healthMetricMax("activeOperations"),
      maxOldestReadyJobWaitSeconds: healthMetricMax("oldestReadyJobWaitSeconds"),
      maxBotRateLimitedJobs: healthMetricMax("botRateLimitedJobs"),
    },
  };
}

const memoryBefore = process.memoryUsage().rss;
const processCpuBefore = process.cpuUsage();
const rssSamples = [memoryBefore];
const memorySampler = setInterval(() => rssSamples.push(process.memoryUsage().rss), 1_000);
memorySampler.unref();
const startedAt = performance.now();
const [viewerResult, monitoringResult] = await Promise.all([
  runViewerWorkflows(),
  runMonitoringTasks(),
]);
const viewerElapsedMs = viewerResult.elapsedMs;
const elapsedMs = performance.now() - startedAt;
clearInterval(memorySampler);
const memoryAfter = process.memoryUsage().rss;
rssSamples.push(memoryAfter);
const processCpuUsage = process.cpuUsage(processCpuBefore);
const processCpuTimeMs = (processCpuUsage.user + processCpuUsage.system) / 1_000;
const totalFailures = viewerFailures.length + monitoringResult.failures.length;
const combinedLatencies = [...viewerLatencies, ...monitoringResult.taskLatencies];
const acceptedTaskCount = monitoringResult.accepted.length;
const successfulTaskCount = monitoringResult.statuses.filter((item) => item.status === "DONE").length;
const acceptancePassed = totalFailures === 0 && monitoringResult.unknown === 0
  && monitoringResult.unsettled === 0
  && (mode !== "mixed" || successfulTaskCount === monitoringTaskCount);
const taskArrivalRate = monitoringResult.submitWindowMs > 0
  ? Number((monitoringResult.submitAttempts / (monitoringResult.submitWindowMs / 1000)).toFixed(2)) : 0;
const acceptedTaskArrivalRate = monitoringResult.submitWindowMs > 0
  ? Number((acceptedTaskCount / (monitoringResult.submitWindowMs / 1000)).toFixed(2)) : 0;
const result = {
  test: mode === "mixed" ? "synthetic mixed viewer and monitoring-task run"
    : viewerDurationMs > 0 ? "synthetic sustained event and evidence read run" : "synthetic fixture event and evidence read burst",
  mode,
  fixtureOnly: true,
  observationOnly,
  acceptancePassed: observationOnly ? false : acceptancePassed,
  identities: uniqueUsers.size,
  requestedViewerDurationMs: viewerDurationMs,
  viewerIntervalMs,
  actualViewerDurationMs: Math.round(viewerElapsedMs),
  viewerIterationsPerIdentity: percentileSummary(viewerResult.iterationsPerIdentity),
  completedViewerWorkflows: viewerLatencies.length - viewerFailures.length,
  attemptedViewerWorkflows: viewerLatencies.length,
  viewerReadCalls,
  failedViewerWorkflows: viewerFailures.length,
  viewerFailures,
  monitoringTasks: {
    requested: monitoringResult.requested,
    submissionIntervalMs: taskIntervalMs,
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
    operationObservedLatencyMs: percentileSummary(monitoringResult.taskLatencies),
    healthObservation: monitoringResult.healthObservation,
  },
  combinedWorkflowCount: combinedLatencies.length,
  failedWorkflows: totalFailures,
  totalElapsedMs: Math.round(elapsedMs),
  combinedThroughputPerSecond: Number((combinedLatencies.length / (elapsedMs / 1000)).toFixed(1)),
  viewerThroughputPerSecond: Number((viewerLatencies.length / (viewerElapsedMs / 1000)).toFixed(1)),
  viewerApiRequestsPerSecond: Number((viewerReadCalls / (viewerElapsedMs / 1000)).toFixed(1)),
  latencyMs: percentileSummary(combinedLatencies),
  viewerLatencyMs: percentileSummary(viewerLatencies),
  totalVisibleEventRows: visibleEventCount,
  totalVisibleEvidenceRecords: visibleEvidenceCount,
  processRssBytesBefore: memoryBefore,
  processRssBytesPeakSampled: Math.max(...rssSamples),
  processRssBytesAfter: memoryAfter,
  processCpuTimeMs: Math.round(processCpuTimeMs),
  processCpuUtilizationOfOneCorePercent: Number((processCpuTimeMs / elapsedMs * 100).toFixed(1)),
  processCpuUtilizationOfHostPercent: Number((processCpuTimeMs / elapsedMs / os.cpus().length * 100).toFixed(2)),
  cpuCount: os.cpus().length,
  loadAverage: os.loadavg(),
  thresholds: "not configured; measurement only",
};
console.log(JSON.stringify(result));
if (totalFailures || monitoringResult.unknown > 0
  || (!observationOnly && (monitoringResult.unsettled > 0 || (mode === "mixed" && successfulTaskCount !== monitoringTaskCount)))) {
  process.exitCode = 1;
}
