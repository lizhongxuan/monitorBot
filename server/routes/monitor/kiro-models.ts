// Kiro's real model and thinking-level lists, read from a Kiro session.
//
// kiro-cli 3.11 (V3 engine) no longer lists `model` in session/new's
// configOptions: it sends the list a moment later in a `config_option_update`,
// and each model's `effortLevel` (category thought_level) only after that model
// is selected. The local executor reads session/new alone, so its catalog for
// Kiro is just "agent-default". This module opens one throwaway Kiro session in
// an empty folder, with no tools, MCP servers or prompt (no credits are spent),
// reads both lists, deletes the session and stops the process.
//
// The executor accepts a model id outside its catalog when the request does not
// ask for `requireAvailableModel`, and at turn time it sets `model` and the
// thought-level option with session/set_config_option (its own driver code).
// MonitorBot only offers ids this probe read, so nothing free-form is sent.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

export interface KiroModel { id: string; label: string; levels: string[] }
export interface ProbeCommand { command: string; args: string[] }
export type KiroProbe = (cmd: ProbeCommand) => Promise<KiroModel[]>;

const SPAWN_ARGS = ["acp", "--agent-engine=v3", "--auth-method=cli"];
const CLIENT_META = { kiro: { hooks: { enabled: true, v2: true } } };
const AUTH_METHODS = ["aws-builder-id", "aws-iam-identity-center", "kiro-login"];
// Same shape the executor accepts for a discovered id: no traversal, quotes or shell metacharacters.
const USABLE_ID = /^[A-Za-z0-9][A-Za-z0-9 ._():[\]{}=,@+/:-]{0,199}$/;
const MAX_MODELS = 64;
const MAX_OUTPUT = 8 * 1024 * 1024;

type Json = Record<string, unknown>;
const record = (v: unknown): Json | undefined => v && typeof v === "object" && !Array.isArray(v) ? v as Json : undefined;
interface SelectOption { id: string; values: { value: string; name: string }[]; current?: string }

/** The `model` select, or the thought-level select (`effortLevel` on Kiro), in a configOptions list. */
export function selectOption(configOptions: unknown, which: "model" | "effort"): SelectOption | undefined {
  if (!Array.isArray(configOptions)) return;
  const found = configOptions.map(record).find(o => o && o.type === "select" && (which === "model"
    ? o.id === "model" || o.category === "model"
    : o.id === "effortLevel" || o.category === "thought_level" || o.category === "thinking"));
  if (!found || typeof found.id !== "string") return;
  const values = (Array.isArray(found.options) ? found.options : []).map(record).flatMap(o =>
    o && typeof o.value === "string" && USABLE_ID.test(o.value)
      ? [{ value: o.value, name: typeof o.name === "string" && o.name.length <= 200 && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(o.name) ? o.name : o.value }] : []);
  return { id: found.id, values, ...(typeof found.currentValue === "string" ? { current: found.currentValue } : {}) };
}

/**
 * The command that runs Kiro, from what the executor reports for its Kiro
 * instance: an absolute kiro-cli path that exists, or `kiro-cli` on PATH.
 */
export function kiroCommand(instance: { cliCandidates?: unknown; cliDefault?: unknown }): ProbeCommand | undefined {
  const candidates = [...(Array.isArray(instance.cliCandidates) ? instance.cliCandidates : []), instance.cliDefault];
  for (const c of candidates) {
    if (typeof c !== "string" || !/^kiro-cli(?:\.exe)?$/.test(basename(c))) continue;
    if (isAbsolute(c) ? existsSync(c) : c === "kiro-cli") return { command: c, args: SPAWN_ARGS };
  }
}

/** Opens one empty Kiro session and reads every model and each model's thinking levels. */
export async function probeKiro(cmd: ProbeCommand, { timeoutMs = 45_000, listWaitMs = 15_000, requestMs = 10_000 } = {}): Promise<KiroModel[]> {
  const cwd = await mkdtemp(join(tmpdir(), "monitorbot-kiro-models-"));
  const child = spawn(cmd.command, cmd.args, { cwd, env: process.env, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  let failure: Error | undefined;
  let seq = 0, bytes = 0, buffer = "";
  let sessionId: string | undefined;
  let latest: unknown;
  let onUpdate: (() => void) | undefined;
  const fail = (message: string) => {
    failure ??= new Error(message);
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(failure); }
    pending.clear();
    onUpdate?.();
  };
  const send = (message: unknown) => { if (!failure && child.stdin.writable) child.stdin.write(JSON.stringify(message) + "\n"); };
  const request = (method: string, params: unknown): Promise<Json> => failure ? Promise.reject(failure) : new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("Kiro 没有及时回应")); }, requestMs);
    pending.set(id, { resolve, reject, timer });
    send({ jsonrpc: "2.0", id, method, params });
  });
  const receive = (line: string) => {
    let m: Json | undefined;
    try { m = record(JSON.parse(line)); } catch { return; }
    if (!m) return;
    if (typeof m.method === "string" && m.id !== undefined) {
      // Nothing is granted: no file, terminal, tool or permission request.
      send(m.method === "session/request_permission"
        ? { jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "cancelled" } } }
        : { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Unavailable while reading models" } });
      return;
    }
    if (m.method === "session/update") {
      const params = record(m.params), update = record(params?.update);
      if (sessionId && params?.sessionId === sessionId && update?.sessionUpdate === "config_option_update") {
        latest = update.configOptions;
        onUpdate?.();
      }
      return;
    }
    if (typeof m.id !== "number") return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    // Kiro's own error text is not shown; the usual cause is a missing sign-in.
    if (m.error !== undefined) p.reject(new Error("Kiro 拒绝了请求，可能还没登录"));
    else p.resolve(record(m.result) ?? {});
  };
  child.on("error", () => fail("kiro-cli 启动不了"));
  child.on("close", () => fail("kiro-cli 提前退出了"));
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > MAX_OUTPUT) return fail("kiro-cli 输出过多");
    buffer += chunk.toString("utf8");
    for (let i = buffer.indexOf("\n"); i >= 0 && !failure; i = buffer.indexOf("\n")) {
      receive(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
    }
  });
  const overall = setTimeout(() => fail("读取超时"), timeoutMs);
  const waitFor = (test: () => boolean, ms: number) => new Promise<void>(resolve => {
    if (test() || failure) return resolve();
    const timer = setTimeout(() => { onUpdate = undefined; resolve(); }, ms);
    onUpdate = () => { if (test() || failure) { clearTimeout(timer); onUpdate = undefined; resolve(); } };
  });
  try {
    const init = await request("initialize", { protocolVersion: 1, clientInfo: { name: "monitorbot-model-list", version: "1" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, _meta: CLIENT_META } });
    const methods = Array.isArray(init.authMethods) ? init.authMethods.map(record).map(m => m?.id) : [];
    const method = AUTH_METHODS.find(id => methods.includes(id));
    // Kiro keeps its own sign-in; a refused authenticate still lets session/new answer for a signed-in account.
    if (method) await request("authenticate", { methodId: method }).catch(() => undefined);
    const created = await request("session/new", { cwd, mcpServers: [] });
    if (typeof created.sessionId !== "string") throw new Error("Kiro 没有开出会话");
    sessionId = created.sessionId;
    if (selectOption(created.configOptions, "model")?.values.length) latest = created.configOptions;
    await waitFor(() => !!selectOption(latest, "model")?.values.length, listWaitMs);
    if (failure) throw failure;
    const list = selectOption(latest, "model");
    if (!list?.values.length) throw new Error("Kiro 没有给出模型列表");
    const models: KiroModel[] = [];
    for (const { value, name } of list.values.slice(0, MAX_MODELS)) {
      let levels: string[] = [];
      try {
        const reply = await request("session/set_config_option", { sessionId, configId: list.id, value });
        const options = selectOption(reply.configOptions, "model")?.current === value ? reply.configOptions : latest;
        if (selectOption(options, "model")?.current === value) levels = selectOption(options, "effort")?.values.map(v => v.value) ?? [];
      } catch {
        if (failure) throw failure;
        // A model Kiro refuses to switch to is not offered.
        continue;
      }
      models.push({ id: value, label: name, levels });
    }
    if (!models.length) throw new Error("Kiro 一个模型都没接受");
    return models;
  } finally {
    clearTimeout(overall);
    // Kiro advertises sessionCapabilities.delete; an agent without it answers an error, which is ignored.
    if (sessionId && !failure) await request("session/delete", { sessionId }).catch(() => undefined);
    fail("done");
    try { child.stdin.end(); } catch { /* already closed */ }
    const exited = child.exitCode !== null ? Promise.resolve() : new Promise<void>(r => child.once("close", () => r()));
    await Promise.race([exited, new Promise(r => setTimeout(r, 1500))]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

// One shared read per process: a fresh list for 30 minutes, a failure retried after a minute.
const FRESH_MS = 30 * 60_000;
const RETRY_MS = 60_000;
// Unit tests never start a real kiro-cli by accident (it would spend nothing, but it is slow and machine-specific).
const real: KiroProbe = cmd => process.env.VITEST ? Promise.reject(new Error("测试里不启动 kiro-cli")) : probeKiro(cmd);
let probe: KiroProbe = real;
let state: { models?: KiroModel[]; at?: number; reason?: string; failedAt?: number; running?: Promise<void> } = {};
const listed = new Set<string>();

/** Tests replace the probe and clear what was read. */
export function useKiroProbe(next: KiroProbe | undefined) {
  probe = next ?? real;
  state = {};
  listed.clear();
}

export interface KiroList { models?: KiroModel[]; status: "ready" | "loading" | "failed"; reason?: string }

/**
 * What is known now, never waiting longer than `waitMs`. A stale or missing
 * list starts one read in the background; `force` reads again even when fresh.
 */
export async function kiroModels(cmd: ProbeCommand | undefined, { waitMs = 0, force = false, now = Date.now() } = {}): Promise<KiroList> {
  if (!cmd) return { status: "failed", reason: "找不到 kiro-cli" };
  const fresh = state.at !== undefined && now - state.at < FRESH_MS;
  const cooling = state.failedAt !== undefined && now - state.failedAt < RETRY_MS;
  if (!state.running && (force || (!fresh && !cooling))) {
    state.running = probe(cmd).then(models => { state = { models, at: Date.now() }; },
      (e: unknown) => { state = { ...(state.models ? { models: state.models, at: state.at! } : {}), failedAt: Date.now(),
        reason: e instanceof Error ? e.message : "unknown" }; })
      .finally(() => { delete state.running; });
  }
  if (state.running && waitMs > 0) await Promise.race([state.running, new Promise(r => setTimeout(r, waitMs))]);
  if (state.models) return { models: state.models, status: "ready" };
  return state.running ? { status: "loading" } : { status: "failed", ...(state.reason ? { reason: state.reason } : {}) };
}

/** Records that a model id came from the probe, not from the executor's own catalog. */
export function markProbed(instanceId: string, model: string) { listed.add(instanceId + "\n" + model); kiroInstances.add(instanceId); }
/** Kiro instances seen in this process; "kiro" is the executor's own id for its Kiro driver. */
const kiroInstances = new Set(["kiro"]);
export function markKiro(instanceId: string) { kiroInstances.add(instanceId); }
export const isKiro = (instanceId: string) => kiroInstances.has(instanceId);
/**
 * Whether a create or update may ask the executor to check the model against
 * its own catalog. A probed Kiro model is not in that catalog (see above).
 * Final review P2-9: the probe's list lives in memory, so right after a restart
 * it is empty. The executor's catalog for a Kiro instance only ever holds
 * "agent-default", so any other model there is never checked against it.
 * shortcut: a Kiro instance with another id is known only once engines() has
 * read it in this process; persist the driver kind if such ids appear.
 */
export function requireListed(instanceId: string, model: string): boolean {
  return !listed.has(instanceId + "\n" + model) && !(kiroInstances.has(instanceId) && model !== "agent-default");
}
