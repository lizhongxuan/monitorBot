import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../config.ts";
import { growthView, validSample, WEEK, type GrowthSample, type GrowthStatus } from "./growth-result.ts";
import { modelBudgetLeft } from "./model-budget.ts";
import { localScope } from "./personal.ts";
import type { MonitorDatabase } from "./store/database.ts";
import { appendAudit } from "./store/repositories.ts";

const timeout = 30 * 60_000;
const maxCalls = 24 * 2 + 12 * 4;
export const weeklySeed = "a6e88a341e456a89";
type Dependencies = {
  now: () => number;
  available: () => boolean;
  remaining: () => Promise<number>;
  charge: (id: string, runId: string) => Promise<boolean>;
  run: (path: string, signal: AbortSignal, permit: (id: string) => Promise<boolean>) => Promise<void>;
};

function readSample(file: string): GrowthSample | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (validSample(value)) return value;
  } catch {
    /* Missing or interrupted publications are never a baseline. */
  }
}

export function growthDirectory(profile: NonNullable<AppConfig["personal"]>) {
  return resolve(
    process.env.MONITOR_HOME?.trim() || join(homedir(), "Library", "Application Support", "MonitorBot"),
    "growth",
    profile,
  );
}

// A numbered directory is both the lock across local servers and the durable
// weekly reservation. A crash never leads to another paid run on each restart.
export function growthSchedule(root: string, deps: Dependencies) {
  const paused = join(root, "paused");
  const ensureRoot = () => mkdirSync(root, { recursive: true, mode: 0o700 });
  const slot = (n: number) => join(root, String(n).padStart(8, "0"));
  let active: AbortController | undefined;
  let waiting: GrowthStatus = "waiting";
  function read() {
    const ids = existsSync(root)
      ? readdirSync(root)
          .filter((n) => /^\d{8}$/.test(n))
          .sort()
          .reverse()
      : [];
    const n = Number(ids[0] ?? 0);
    const dir = slot(n);
    const latest = n ? readSample(join(dir, "result.json")) : undefined;
    const results: GrowthSample[] = [];
    for (const id of ids) {
      const sample = id === ids[0] ? latest : readSample(join(root, id, "result.json"));
      if (sample) results.push(sample);
      if (results.length === 2) break;
    }
    const stamp = Number(n && existsSync(join(dir, "start")) && readFileSync(join(dir, "start"), "utf8"));
    const start = n ? (Number.isSafeInteger(stamp) && stamp > 0 ? stamp : statSync(dir).birthtimeMs) : 0;
    const due = n ? start + WEEK : 0;
    const now = deps.now();
    const disabled = existsSync(paused);
    let status: GrowthStatus;
    if (disabled) status = "paused";
    else if (!deps.available()) status = "unavailable";
    else if (now >= due) status = waiting;
    else if (latest) status = "ready";
    else
      status =
        existsSync(join(dir, "failed")) ||
        existsSync(join(dir, "cancelled")) ||
        existsSync(join(dir, "result.json")) ||
        now - start >= timeout
          ? "failed"
          : "running";
    return { n, status, view: growthView(status, disabled || now >= due ? null : due, results[0], results[1]) };
  }
  async function tick() {
    if (active) return;
    const controller = new AbortController();
    active = controller;
    let claimed: string | undefined;
    const deadline = setTimeout(() => controller.abort(), timeout);
    try {
      waiting = "waiting";
      const { n, status } = read();
      if (status !== "waiting") return;
      if ((await deps.remaining()) < maxCalls) {
        waiting = "budget";
        return;
      }
      if (controller.signal.aborted || existsSync(paused)) return;
      ensureRoot();
      const dir = slot(n + 1);
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return;
        throw e;
      }
      claimed = dir;
      writeFileSync(join(dir, "start"), String(deps.now()), { mode: 0o600 });
      const stopped = () => controller.signal.aborted || existsSync(paused) || existsSync(join(dir, "cancelled"));
      const runId = randomUUID();
      let calls = 0;
      await deps.run(dir, controller.signal, async (id) => {
        if (stopped() || ++calls > maxCalls) return false;
        return (await deps.charge(id, runId)) && !stopped();
      });
      const verified = join(dir, "verified.json");
      if (stopped() || !readSample(verified)) throw Error("评测未完成");
      renameSync(verified, join(dir, "result.json"));
    } catch {
      if (claimed) writeFileSync(join(claimed, "failed"), "", { mode: 0o600 });
      else waiting = "unavailable";
    } finally {
      clearTimeout(deadline);
      active = undefined;
    }
  }
  return {
    tick,
    view: () => read().view,
    setEnabled(enabled: boolean) {
      ensureRoot();
      if (enabled) rmSync(paused, { force: true });
      else {
        const { n, status } = read();
        writeFileSync(paused, "", { mode: 0o600 });
        if (n && status === "running") writeFileSync(join(slot(n), "cancelled"), "", { mode: 0o600 });
        active?.abort();
      }
      return read().view;
    },
    stop: () => active?.abort(),
  };
}

export function localGrowth(profile: NonNullable<AppConfig["personal"]>, db: MonitorDatabase) {
  const scope = localScope(profile);
  const source =
    process.env.OMB_SOURCE?.trim() ||
    [
      join(homedir(), "Desktop/bot-project/OpenMausBot"),
      fileURLToPath(new URL("../../../OpenMausBot", import.meta.url)),
    ].find((p) => existsSync(join(p, "server/index.ts")));
  const bundled = join(homedir(), ".monitorbot-pg/pg18/node_modules/@embedded-postgres/darwin-arm64/native/bin");
  const pg =
    process.env.PG18_BIN?.trim() ||
    [bundled, ...(process.env.PATH ?? "").split(delimiter)].find(
      (dir) => dir && existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl")),
    );
  const script = fileURLToPath(new URL("../../scripts/growth/scheduled.mjs", import.meta.url));
  return growthSchedule(growthDirectory(profile), {
    now: Date.now,
    available: () =>
      !!process.env.DEEPSEEK_API_KEY?.trim() &&
      !!source &&
      existsSync(join(source, "server/index.ts")) &&
      !!pg &&
      existsSync(join(pg, "initdb")) &&
      existsSync(join(pg, "pg_ctl")) &&
      existsSync(script),
    remaining: () => db.transaction(scope, async (tx) => (await modelBudgetLeft(tx)).left),
    charge: (id, runId) =>
      db.transaction(scope, async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext('growth.model'),hashtext($1))", [scope.projectId]);
        if (!(await modelBudgetLeft(tx)).left) return false;
        await appendAudit(tx, {
          action: "growth.model.request",
          objectType: "growth",
          objectId: runId,
          details: { callId: id },
          outcome: "ALLOWED",
        });
        return true;
      }),
    run: (dir, signal, permit) =>
      new Promise<void>((done, fail) => {
        const child = fork(script, [dir, weeklySeed], {
          execArgv: ["--experimental-strip-types"],
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          env: {
            HOME: homedir(),
            PATH: process.env.PATH,
            OMB_SOURCE: source,
            PG18_BIN: pg,
            DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
          },
        });
        const cancel = () => child.kill("SIGTERM");
        signal.addEventListener("abort", cancel, { once: true });
        child.on("message", async (msg: unknown) => {
          if (!msg || typeof msg !== "object" || !("id" in msg) || typeof msg.id !== "string") return;
          const { id } = msg;
          const allowed = await permit(id).catch(() => false);
          if (child.connected)
            child.send({ id, allowed }, (e) => {
              if (e) cancel();
            });
        });
        child.once("error", fail);
        child.once("exit", (code) => {
          signal.removeEventListener("abort", cancel);
          if (code === 0) done();
          else fail(Error("评测未完成"));
        });
      }),
  });
}
