import os from "node:os";
import { performance } from "node:perf_hooks";

const base = new URL(process.env.MONITOR_BASE_URL ?? "http://127.0.0.1:4170");
if (base.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) {
  throw new Error("Load smoke test only supports a local loopback HTTP server.");
}

const count = 100;
const memoryBefore = process.memoryUsage().rss;

async function login(index) {
  const identityId = `fixture-load-${String(index + 1).padStart(4, "0")}`;
  const response = await fetch(new URL("/api/monitor/fixture-login", base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityId }),
  });
  const session = await response.json();
  if (!response.ok || !session.csrfToken) throw new Error(`Fixture login rejected (${response.status}).`);
  const cookie = response.headers.getSetCookie?.()[0]?.split(";")[0];
  if (!cookie) throw new Error("Fixture session cookie was not returned.");
  return { identityId, cookie };
}

const sessions = await Promise.all(Array.from({ length: count }, (_, index) => login(index)));
const uniqueUsers = new Set(sessions.map((session) => session.identityId));
if (uniqueUsers.size !== count) throw new Error("Load identities are not unique.");

const latencies = [];
const failures = [];
let visibleEventCount = 0;
let visibleEvidenceCount = 0;
let apiReadCalls = 0;
const startedAt = performance.now();
await Promise.all(sessions.map(async (session) => {
  const requestStartedAt = performance.now();
  try {
    apiReadCalls += 1;
    const listResponse = await fetch(new URL("/api/monitor/events", base), { headers: { cookie: session.cookie } });
    const list = await listResponse.json();
    if (!listResponse.ok || !Array.isArray(list.items)) {
      failures.push({ identityId: session.identityId, status: listResponse.status });
      latencies.push(performance.now() - requestStartedAt);
      return;
    }
    visibleEventCount += list.items.length;
    const event = list.items.find((item) => typeof item.id === "string" && Number(item.evidenceCount) > 0);
    if (!event) {
      failures.push({ identityId: session.identityId, status: "no_event_with_evidence" });
      latencies.push(performance.now() - requestStartedAt);
      return;
    }
    apiReadCalls += 1;
    const detailResponse = await fetch(new URL(`/api/monitor/events/${encodeURIComponent(event.id)}`, base), {
      headers: { cookie: session.cookie },
    });
    const detail = await detailResponse.json();
    if (!detailResponse.ok || !Array.isArray(detail.evidence) || detail.evidence.length === 0) {
      failures.push({ identityId: session.identityId, status: detailResponse.ok ? "evidence_missing" : detailResponse.status });
      latencies.push(performance.now() - requestStartedAt);
      return;
    }
    visibleEvidenceCount += detail.evidence.length;
    latencies.push(performance.now() - requestStartedAt);
  } catch {
    latencies.push(performance.now() - requestStartedAt);
    failures.push({ identityId: session.identityId, status: "connection_error" });
  }
}));
const elapsedMs = performance.now() - startedAt;
const memoryAfter = process.memoryUsage().rss;
const sorted = [...latencies].sort((left, right) => left - right);
const percentile = (p) => sorted.length ? Math.round(sorted[Math.ceil(p * sorted.length) - 1] ?? 0) : null;
const result = {
  test: "synthetic fixture event and evidence read burst",
  identities: uniqueUsers.size,
  completedViewerWorkflows: latencies.length,
  apiReadCalls,
  failedWorkflows: failures.length,
  totalElapsedMs: Math.round(elapsedMs),
  throughputPerSecond: Number((latencies.length / (elapsedMs / 1000)).toFixed(1)),
  latencyMs: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: Math.round(sorted.at(-1) ?? 0) },
  totalVisibleEventRows: visibleEventCount,
  totalVisibleEvidenceRecords: visibleEvidenceCount,
  processRssBytesBefore: memoryBefore,
  processRssBytesAfter: memoryAfter,
  cpuCount: os.cpus().length,
  loadAverage: os.loadavg(),
  thresholds: "not configured; measurement only",
};
console.log(JSON.stringify(result));
if (failures.length) process.exitCode = 1;
