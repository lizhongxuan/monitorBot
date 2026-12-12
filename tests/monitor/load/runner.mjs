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
let visibleRequestCount = 0;
const startedAt = performance.now();
await Promise.all(sessions.map(async (session) => {
  const requestStartedAt = performance.now();
  try {
    const response = await fetch(new URL("/api/monitor/requests", base), { headers: { cookie: session.cookie } });
    const data = await response.json();
    latencies.push(performance.now() - requestStartedAt);
    if (!response.ok || !Array.isArray(data.items)) {
      failures.push({ identityId: session.identityId, status: response.status });
      return;
    }
    visibleRequestCount += data.items.length;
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
  test: "synthetic fixture read burst",
  identities: uniqueUsers.size,
  simultaneousReads: latencies.length,
  failedReads: failures.length,
  totalElapsedMs: Math.round(elapsedMs),
  throughputPerSecond: Number((latencies.length / (elapsedMs / 1000)).toFixed(1)),
  latencyMs: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: Math.round(sorted.at(-1) ?? 0) },
  totalVisibleRequestRows: visibleRequestCount,
  processRssBytesBefore: memoryBefore,
  processRssBytesAfter: memoryAfter,
  cpuCount: os.cpus().length,
  loadAverage: os.loadavg(),
  thresholds: "not configured; measurement only",
};
console.log(JSON.stringify(result));
if (failures.length) process.exitCode = 1;
