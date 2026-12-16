import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { kiroCommand, kiroModels, probeKiro, requireListed, selectOption, useKiroProbe } from "./kiro-models.ts";

// A fake Kiro V3 agent, as kiro-cli 3.11 behaves: session/new lists no model; the
// list arrives in a config_option_update; each model's effortLevel comes with the switch.
const AGENT = String.raw`
const fs = require("node:fs");
const log = process.env.FAKE_LOG;
const models = ["auto", "claude-sonnet-5.5", "bad;rm", "refused", "glm-5"];
const effort = { "claude-sonnet-5.5": ["low", "high"], "auto": [] };
let buf = "";
const send = m => process.stdout.write(JSON.stringify(m) + "\n");
const options = current => [
  { type: "select", id: "mode", currentValue: "vibe", options: [{ value: "vibe", name: "Default" }] },
  { type: "select", id: "model", category: "model", currentValue: current, options: models.map(v => ({ value: v, name: v })) },
  ...(effort[current]?.length ? [{ type: "select", id: "effortLevel", category: "thought_level", currentValue: effort[current][0],
    options: effort[current].map(v => ({ value: v, name: v.toUpperCase() })) }] : []),
];
process.stdin.on("data", d => {
  buf += d;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (log) fs.appendFileSync(log, m.method + "\n");
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { authMethods: [{ id: "aws-builder-id" }], agentCapabilities: { sessionCapabilities: { delete: {} } } } });
    else if (m.method === "authenticate") send({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "session/new") {
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1", configOptions: [options("auto")[0]] } });
      // The agent asks the client for something during start-up; the probe must refuse it.
      send({ jsonrpc: "2.0", id: 900, method: "fs/read_text_file", params: { path: "/etc/hosts" } });
      setTimeout(() => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "config_option_update", configOptions: options("auto") } } }), 30);
    } else if (m.method === "session/set_config_option") {
      if (m.params.value === "refused") send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "secret internal text" } });
      else send({ jsonrpc: "2.0", id: m.id, result: { configOptions: options(m.params.value) } });
    } else if (m.method === "session/delete") send({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.id === 900) { if (log) fs.appendFileSync(log, "client-answer:" + JSON.stringify(m.error ?? m.result) + "\n"); }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

describe("Kiro's model list", () => {
  let dir = "";
  let agent = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "kiro-models-test-"));
    agent = join(dir, "agent.cjs");
    await writeFile(agent, AGENT);
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
  afterEach(() => useKiroProbe(undefined));

  it("reads every usable model and its thinking levels from the update after session/new, then deletes the session", async () => {
    const log = join(dir, "log.txt");
    process.env.FAKE_LOG = log;
    try {
      const models = await probeKiro({ command: process.execPath, args: [agent] });
      expect(models).toEqual([
        { id: "auto", label: "auto", levels: [] },
        { id: "claude-sonnet-5.5", label: "claude-sonnet-5.5", levels: ["low", "high"] },
        { id: "glm-5", label: "glm-5", levels: [] },
      ]);
      const calls = (await readFile(log, "utf8")).trim().split("\n");
      expect(calls).toContain("session/delete");
      expect(calls).toContain("authenticate");
      // The agent's own request was refused, not served.
      expect(calls.find(c => c.startsWith("client-answer:"))).toContain("-32601");
    } finally { delete process.env.FAKE_LOG; }
  });

  it("fails with a plain reason when the agent cannot start or lists nothing", async () => {
    await expect(probeKiro({ command: join(dir, "missing-kiro-cli"), args: [] })).rejects.toThrow(/启动不了|提前退出/);
    const silent = join(dir, "silent.cjs");
    await writeFile(silent, `process.stdin.on("data",d=>{for(const l of String(d).split("\\n").filter(Boolean)){const m=JSON.parse(l);
      process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:m.method==="session/new"?{sessionId:"s",configOptions:[]}:{}})+"\\n")}});`);
    await expect(probeKiro({ command: process.execPath, args: [silent] }, { listWaitMs: 100 })).rejects.toThrow("没有给出模型列表");
  });

  it("reads the select options defensively", () => {
    expect(selectOption([{ type: "select", id: "x", category: "thought_level", options: [{ value: "high", name: "\u202eHigh" }] }], "effort"))
      .toEqual({ id: "x", values: [{ value: "high", name: "high" }] });
    expect(selectOption("nope", "model")).toBeUndefined();
    expect(selectOption([{ type: "select", id: "model", options: [{ value: "../x" }, { value: "ok" }] }], "model")!.values.map(v => v.value)).toEqual(["ok"]);
  });

  it("runs only a kiro-cli the executor names (an existing absolute path, or kiro-cli on PATH)", () => {
    expect(kiroCommand({ cliCandidates: ["/nonexistent/kiro-cli"], cliDefault: "kiro-cli" })?.command).toBe("kiro-cli");
    expect(kiroCommand({ cliDefault: "/bin/sh" })).toBeUndefined();
    expect(kiroCommand({ cliDefault: "kiro-cli; rm -rf ~" })).toBeUndefined();
    expect(kiroCommand({})).toBeUndefined();
  });

  it("shares one read and retries a failure only after a while", async () => {
    let calls = 0;
    useKiroProbe(async () => { calls++; return [{ id: "m", label: "m", levels: [] }]; });
    const cmd = { command: "kiro-cli", args: [] };
    const [a, b] = await Promise.all([kiroModels(cmd, { waitMs: 1000 }), kiroModels(cmd, { waitMs: 1000 })]);
    expect(a.models).toEqual(b.models);
    expect(calls).toBe(1);
    expect((await kiroModels(cmd)).status).toBe("ready");
    expect(calls).toBe(1);
    useKiroProbe(async () => { calls++; throw new Error("boom"); });
    expect(await kiroModels(cmd, { waitMs: 1000 })).toEqual({ status: "failed", reason: "boom" });
    const t = Date.now();
    await kiroModels(cmd, { now: t + 10_000 });
    expect(calls).toBe(2);
    await kiroModels(cmd, { now: t + 120_000, waitMs: 100 });
    expect(calls).toBe(3);
    expect((await kiroModels(undefined)).status).toBe("failed");
    // Final review P2-9: right after a restart nothing is probed yet; a Kiro model other than the executor's own
    // "agent-default" is still never checked against the executor's catalog (which only holds that one).
    expect(requireListed("kiro", "never-probed")).toBe(false);
    expect(requireListed("kiro", "agent-default")).toBe(true);
    expect(requireListed("deepseek", "deepseek-chat")).toBe(true);
  });
});
