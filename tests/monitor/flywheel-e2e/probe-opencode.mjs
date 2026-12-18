// One-off probe: can a local OpenCode (agent with file tools) reach DeepSeek through a token relay?
//   node --env-file=<main>/.env tests/monitor/flywheel-e2e/probe-opencode.mjs
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { openCodeConfig } from "./stack.mjs";

const token = randomUUID();
const relay = createServer(async (req, res) => {
  if (req.headers.authorization !== "Bearer " + token) { res.writeHead(401); return res.end(); }
  const chunks = []; for await (const c of req) chunks.push(c);
  const up = await fetch("https://api.deepseek.com" + req.url.replace(/^\/v1/, "/v1"), { method: req.method,
    headers: { Authorization: "Bearer " + process.env.DEEPSEEK_API_KEY, "content-type": "application/json" }, ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}) });
  console.log("relay", req.method, req.url, up.status);
  res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" });
  for await (const b of up.body) res.write(b);
  res.end();
});
relay.listen(0, "127.0.0.1"); await once(relay, "listening");
const home = await mkdtemp("/tmp/flya-oc-");
const work = join(home, "work"); await mkdir(work);
await mkdir(join(home, ".config/opencode"), { recursive: true });
await writeFile(join(home, ".config/opencode/opencode.json"), JSON.stringify(openCodeConfig(`http://127.0.0.1:${relay.address().port}/v1`, token), null, 2));
const p = spawn("opencode", ["run", "-m", "flya/deepseek-flash", "在当前目录创建 a.txt，内容是 hello。只做这一件事。"], { cwd: work,
  env: { HOME: home, PATH: "/opt/homebrew/bin:/usr/bin:/bin", TMPDIR: home }, stdio: ["ignore", "pipe", "pipe"] });
p.stdout.on("data", d => process.stdout.write(d)); p.stderr.on("data", d => process.stdout.write(d));
const timer = setTimeout(() => p.kill("SIGTERM"), 150_000);
await once(p, "exit"); clearTimeout(timer);
console.log("file:", await readFile(join(work, "a.txt"), "utf8").catch(e => "missing " + e.code));
relay.close(); await rm(home, { recursive: true, force: true });
