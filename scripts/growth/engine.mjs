// Isolated nativeTurn transport adapted from the original row-selection trial.
// Disposable local OpenMausBot. Only in-memory synthetic, text-only turns and the model catalogue.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { native, verify, instruction } from "../../server/routes/monitor/native-bots.ts";
import { nativeTurn } from "../../server/routes/monitor/native-run.ts";
import { exchange } from "./receipts.mjs";
export const hash = (value) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
export const model = "deepseek-flash";
const instanceId = "openaiCompat";
const soul = instruction + "本轮只有虚构的测试文字。只根据本次输入作答，不要调用工具，不读写任何文件。";
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const free = async () => {
  const s = createServer();
  const p = await listen(s);
  await new Promise((r) => s.close(r));
  return p;
};
export async function withEngine(work, permit) {
  assert(
    process.env.DEEPSEEK_API_KEY && process.env.OMB_SOURCE,
    "Run with --env-file=.env and OMB_SOURCE pointing to the local OpenMausBot source",
  );
  const serverFile = resolve(process.env.OMB_SOURCE, "server/index.ts");
  const root = await mkdtemp("/tmp/mb-trial-");
  const proxyToken = randomUUID(),
    pending = new Map(),
    ids = new Set();
  const port = await free(),
    webhook = await free(),
    origin = "http://127.0.0.1:" + port;
  const relay = createServer(async (req, res) => {
    let rec, settle;
    try {
      assert(req.headers.authorization === "Bearer " + proxyToken, "relay authentication failed");
      const catalogue = req.url === "/v1/models" && req.method === "GET";
      assert(catalogue || (req.method === "POST" && req.url === "/v1/chat/completions"), "unexpected route");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      if (!catalogue) {
        const obj = JSON.parse(body),
          users = obj.messages.filter((m) => m.role === "user");
        const text = JSON.stringify(users);
        const tag = text.match(/MBTEST-[a-f0-9]{24}/g)?.at(-1);
        const match = pending.get(tag);
        assert(match && obj.model === model && users.length === 1, "unexpected model or prompt");
        assert(
          obj.messages.every((m) => ["user", "system", "developer"].includes(m.role)),
          "unexpected history",
        );
        assert(
          obj.messages.every(
            (m) =>
              typeof m.content === "string" ||
              (Array.isArray(m.content) && m.content.every((p) => p.type === "text" && typeof p.text === "string")),
          ),
          "only text",
        );
        assert(
          !obj.tools?.length &&
            !/data:.*;base64|\/Users\/(?!…)|file_id"|image_url":|input_file":/.test(body.toString()),
          "tool or private content",
        );
        assert(JSON.stringify(users).includes(JSON.stringify(match.prompt).slice(1, -1)), "payload changed");
        assert(!body.toString().includes(process.env.DEEPSEEK_API_KEY), "private content");
        if (permit && !(await permit())) throw Error("模型额度不足或评测已暂停");
        rec = {
          sentAt: new Date().toISOString(),
          model: obj.model,
          promptHash: hash(match.prompt),
          requestHash: hash(body),
          systemHash: hash(obj.messages.filter((m) => m.role !== "user")),
          tools: obj.tools?.length ?? 0,
          stream: obj.stream,
          temperature: obj.temperature,
        };
        settle = match.begin(rec);
      }
      const upstream = await fetch("https://api.deepseek.com" + req.url, {
        method: req.method,
        redirect: "error",
        headers: { Authorization: "Bearer " + process.env.DEEPSEEK_API_KEY, "content-type": "application/json" },
        ...(catalogue ? {} : { body }),
        signal: AbortSignal.timeout(95000),
      });
      if (rec) rec.http = upstream.status;
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      const data = [];
      for await (const block of upstream.body) {
        data.push(block);
        res.write(block);
      }
      if (rec) {
        const raw = Buffer.concat(data).toString();
        for (const line of rec.stream
          ? raw
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trim())
          : [raw]) {
          if (!line || line === "[DONE]") continue;
          let item;
          try {
            item = JSON.parse(line);
          } catch {
            continue;
          }
          if (item.id) rec.completionId = item.id;
          if (item.model) rec.returnedModel = item.model;
          if (item.usage) rec.usage = item.usage;
          if (item.choices?.[0]?.finish_reason) rec.finish = item.choices[0].finish_reason;
        }
        rec.endAt = new Date().toISOString();
      }
      res.end();
    } catch (err) {
      if (rec) rec.error = err.name;
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end('{"error":{"message":"experiment guard or connection failure"}}');
    } finally {
      settle?.();
    }
  });
  const relayPort = await listen(relay);
  const cwd = join(root, "home");
  await mkdir(cwd);
  const proc = spawn(process.execPath, ["--experimental-strip-types", serverFile], {
    cwd,
    env: {
      HOME: cwd,
      PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: cwd,
      LANG: "en_US.UTF-8",
      TZ: "Asia/Shanghai",
      OMB_DATA_DIR: join(root, "data"),
      OMB_PORT: String(port),
      OMB_WEBHOOK_PORT: String(webhook),
      OMB_OFF_THE_GRID: "1",
      OMB_TELEMETRY: "0",
      OMB_DAILY_CHECKIN: "0",
      OPENAI_COMPAT_URL: "http://127.0.0.1:" + relayPort + "/v1",
      OPENAI_COMPAT_MODEL: model,
      OPENAI_COMPAT_API_KEY: proxyToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.resume();
  proc.stderr.resume();
  const stop = () => proc.kill("SIGTERM");
  process.once("exit", stop);
  try {
    let ready;
    for (let i = 0; i < 100 && !ready && proc.exitCode === null; i++) {
      await sleep(250);
      ready = await native(origin, "instances").catch(() => undefined);
    }
    assert(ready, "Isolated OpenMausBot startup failed");
    const toolScope = { allow: [], deny: [] };
    const profile = {
      id: randomUUID(),
      name: "moni",
      instanceId,
      model,
      intensity: "",
      managed: { toolScope, cwd: null, soulHash: hash(soul) },
    };
    await native(origin, "bots", {
      id: profile.id,
      useDefaults: false,
      settings: { name: profile.name, soul, approvalMode: "ask", browser: false, toolScope },
      modelSelection: { instanceId, model },
      requireAvailableModel: true,
    });
    await verify(origin, profile, null, "check");
    const run = async (prompt) => {
      const tag = "MBTEST-" + randomUUID().replaceAll("-", "").slice(0, 24);
      const message = prompt + "\n请求校验码 " + tag + "（不用回复校验码）";
      const call = exchange(message);
      const { records } = call;
      const turnId = randomUUID(),
        start = Date.now();
      pending.set(tag, call);
      const base = { profile, turnId, refuseAll: true, failOnRefusal: true };
      let state;
      try {
        state = await nativeTurn(origin, { ...base, message, thread: null });
        const thread = state.thread;
        if (thread) {
          assert(!ids.has(thread), "reused thread");
          ids.add(thread);
        }
        let run = state.run;
        while (state.status === "WORKING" && Date.now() - start < 105000) {
          await sleep(450);
          state = await nativeTurn(origin, { ...base, thread, run });
          run = state.run ?? run;
        }
        const last = await call.settled();
        const ok =
          state.status === "READY" &&
          last?.http === 200 &&
          last?.completionId &&
          last.returnedModel === model &&
          last.finish === "stop" &&
          !run?.fallback;
        return {
          state: state.status,
          ok: !!ok,
          turnId,
          thread,
          tag,
          records,
          ms: Date.now() - start,
          display: state.answer ?? "",
          answer: state.raw ?? "",
        };
      } catch (err) {
        await call.settled();
        return {
          state: "EXCEPTION",
          ok: false,
          error: err.name,
          turnId,
          tag,
          records,
          ms: Date.now() - start,
          answer: "",
        };
      } finally {
        pending.delete(tag);
      }
    };
    return await work(run);
  } finally {
    process.off("exit", stop);
    if (proc.exitCode === null && proc.signalCode === null) {
      stop();
      await Promise.race([once(proc, "exit"), sleep(4000, undefined, { ref: false })]);
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    }
    relay.closeAllConnections();
    relay.close();
    await rm(root, { recursive: true, force: true });
  }
}
