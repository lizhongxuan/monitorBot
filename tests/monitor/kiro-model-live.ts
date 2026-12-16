// Live check with the real, signed-in kiro-cli (spends a little Kiro quota):
// the main Bot's model and thinking level chosen in Bot 设置 really reach the
// Kiro session, and an existing thread moves to a new choice on its next send.
//
// Needs an isolated OpenMausBot whose `kiro-cli` on PATH is a shim that logs
// the ACP traffic (stdin to $KIRO_RPC_LOG.in, stdout to $KIRO_RPC_LOG.out):
//   OMB_ORIGIN=http://127.0.0.1:38899 KIRO_RPC_LOG=/tmp/kiroshim/rpc \
//   MONITOR_TEST_DATABASE_URL=postgres://…/x_test node --experimental-strip-types tests/monitor/kiro-model-live.ts
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { MonitorDatabase } from "../../server/monitor/store/database.ts";
import { applyMigrations } from "../../server/monitor/store/migrations.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import type { AppConfig } from "../../server/config.ts";
import type { BotDirectory } from "../../web/monitor/src/native-contract.ts";
import type { ChatDetail } from "../../web/monitor/src/chat-contract.ts";
import type { UpstreamSessionList, UpstreamTranscript } from "../../web/monitor/src/upstream-contract.ts";

const origin = process.env.OMB_ORIGIN ?? "";
const rpc = process.env.KIRO_RPC_LOG ?? "";
const url = process.env.MONITOR_TEST_DATABASE_URL;
if (!origin || !rpc || !isDisposableTestDatabaseUrl(url)) throw new Error("Set OMB_ORIGIN, KIRO_RPC_LOG and a disposable MONITOR_TEST_DATABASE_URL");
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error("FAILED: " + message); console.log("ok  " + message); };

/** Every set_config_option Kiro answered for one session, as {configId, value, current}. */
function configReplies(sinceIn: number, sinceOut: number) {
  const lines = (file: string, from: number) => readFileSync(file, "utf8").slice(from).split("\n").flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
  const asked = new Map<number, { configId: string; value: string }>();
  for (const m of lines(rpc + ".in", sinceIn)) if (m.method === "session/set_config_option") asked.set(m.id, m.params);
  return lines(rpc + ".out", sinceOut).flatMap(m => {
    const q = asked.get(m.id);
    if (!q || !Array.isArray(m.result?.configOptions)) return [];
    const current = (id: string) => m.result.configOptions.find((o: { id: string }) => o.id === id)?.currentValue;
    return [{ configId: q.configId, value: q.value, model: current("model"), effort: current("effortLevel") }];
  });
}
const size = (file: string) => { try { return readFileSync(file, "utf8").length; } catch { return 0; } };
const sizes = () => [size(rpc + ".in"), size(rpc + ".out")] as const;

const schema = "kiro_live_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: url, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
await pool.query("CREATE SCHEMA " + schema);
let botId = "";
const app = await (async () => {
  await applyMigrations(pool);
  await seedLocalFixture(pool);
  return createMonitorApp({ database, webRoot: "/nonexistent", config: { nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: url!,
    localFixtureAuth: true, sessionSecret: "kiro-live-test-only-session-secret-123456789012345", botApiRateLimit: 100, botApiRateWindowMs: 60_000,
    localTaskOrigin: origin, nativeBotIds: [], workspaceRoot: "/tmp/monitorbot-kiro-live" } as AppConfig });
})();
try {
  const res = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-super-admin" } });
  const headers = { cookie: String(res.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": res.json().csrfToken as string };
  const api = async <T>(method: "GET" | "POST", path: string, payload?: object) => {
    const r = await app.inject({ method, url: "/api/monitor/chats" + path, headers, ...(payload ? { payload } : {}) });
    if (r.statusCode >= 300) throw new Error(method + " " + path + " -> " + r.statusCode + " " + r.body);
    return r.json<T>();
  };
  // 1. Kiro's real list, read from a Kiro session.
  const directory = await api<BotDirectory>("GET", "/bots?refresh=1");
  const kiro = directory.engines.find(e => e.id === "kiro");
  assert(kiro && kiro.models.length > 1, `Kiro lists ${kiro?.models.length} models: ${kiro?.models.map(m => m.id).join(", ")}${kiro?.note ? " / note: " + kiro.note : ""}`);
  const pick = (id: string) => kiro!.models.find(m => m.id === id) ?? kiro!.models.find(m => m.levels.length && m.id !== "auto")!;
  const first = pick("claude-haiku-5.5"), second = pick("claude-sonnet-5.5");
  assert(first.levels.length && second.levels.length, `levels: ${first.id} [${first.levels}] · ${second.id} [${second.levels}]`);
  // 2. A main Bot on Kiro's default, then the owner picks a model and a level.
  const created = await api<{ id: string }>("POST", "/bots", { name: "moni", instanceId: "kiro", model: "agent-default" });
  botId = created.id;
  const low = first.levels.find(l => l.endsWith(":low")) ?? first.levels[0]!;
  const saved = await api<{ model: string; intensity: string }>("POST", "/bots/main/model", { instanceId: "kiro", model: first.id, intensity: low });
  assert(saved.model === first.id && saved.intensity === low, `saved ${saved.model} / ${saved.intensity}`);
  // 3. A message: the Kiro session must be switched before the prompt.
  const send = async (message: string, chatId?: string) => {
    const [i, o] = sizes();
    let chat = await api<ChatDetail>("POST", "/messages", { requestId: randomUUID(), message, ...(chatId ? { chatId } : {}) });
    for (let n = 0; n < 120 && chat.status !== "READY" && chat.status !== "FAILED"; n++) {
      await new Promise(r => setTimeout(r, 2000));
      // The page polls this way: refresh reads the upstream turn and settles it.
      chat = await api<ChatDetail>("POST", "/" + chat.id + "/refresh");
    }
    return { chat, replies: configReplies(i, o) };
  };
  // Known executor race (OpenMausBot kiro driver + kiro-cli 3.11): on a fresh Kiro process the model-switch
  // reply can come before that model's effortLevel list, and the executor then refuses the level for that
  // turn ("does not advertise variant"). Each such start is counted and a new chat is tried, up to 4 times.
  let one = await send("只回复两个字母：OK");
  for (let tries = 1; one.chat.status !== "READY" && tries < 4; tries++) {
    console.log(`upstream race on try ${tries}: ${one.chat.messages.at(-1)?.content.slice(0, 60)}`);
    one = await send("只回复两个字母：OK");
  }
  console.log("config replies:", JSON.stringify(one.replies));
  if (one.chat.status !== "READY") {
    const l = await api<UpstreamSessionList>("GET", "/upstream?chat=" + one.chat.id);
    for (const s of l.items) console.log("upstream", s.role, JSON.stringify((await api<UpstreamTranscript>("GET", "/upstream/" + s.id)).entries.map(e => [e.kind, e.at, "text" in e ? e.text.slice(0, 60) : ""])));
    const thread = (await pool.query<{ thread_id: string }>("SELECT thread_id FROM monitor_chats WHERE id=$1", [one.chat.id])).rows[0]?.thread_id;
    const raw = await (await fetch(origin + "/api/threads/" + thread + "/messages?limit=100", { headers: { Origin: origin } })).json() as { messages: object[] };
    for (const m of raw.messages) console.log("raw", JSON.stringify(m).slice(0, 400));
  }
  assert(one.chat.status === "READY", "first turn finished: " + one.chat.messages.at(-1)?.content.slice(0, 80));
  const level = low.split(":")[1];
  assert(one.replies.some(r => r.configId === "model" && r.value === first.id && r.model === first.id), `Kiro confirmed model ${first.id}`);
  assert(one.replies.some(r => r.configId === "effortLevel" && r.value === level && r.effort === level), `Kiro confirmed effortLevel ${level}`);
  // 4. A new choice; the same chat (its old thread) moves to it on the next send.
  const high = second.levels.find(l => l.endsWith(":high")) ?? second.levels.at(-1)!;
  await api("POST", "/bots/main/model", { instanceId: "kiro", model: second.id, intensity: high });
  const two = await send("再回复两个字母：OK", one.chat.id);
  console.log("config replies:", JSON.stringify(two.replies));
  assert(two.chat.status === "READY", "second turn finished in the same chat");
  assert(two.replies.some(r => r.configId === "model" && r.value === second.id && r.model === second.id), `Kiro confirmed model ${second.id}`);
  assert(two.replies.some(r => r.configId === "effortLevel" && r.value === high.split(":")[1] && r.effort === high.split(":")[1]), `Kiro confirmed effortLevel ${high}`);
  // 5. The upstream session is visible from the main chat, with what was sent and replied.
  const list = await api<UpstreamSessionList>("GET", "/upstream?chat=" + one.chat.id);
  assert(list.items.length >= 1, `upstream sessions: ${list.items.map(s => s.role + " " + (s.model ?? "")).join(" | ")}`);
  const t = await api<UpstreamTranscript>("GET", "/upstream/" + list.items[0]!.id);
  assert(t.entries.filter(e => e.kind === "sent").length >= 2 && t.entries.some(e => e.kind === "reply"), `transcript: ${t.entries.map(e => e.kind + (e.kind === "note" ? "(" + e.text + ")" : "")).join(",")}`);
  console.log("PASS");
} finally {
  if (botId) await fetch(origin + "/api/bots/" + botId, { method: "DELETE", headers: { Origin: origin } }).catch(() => undefined);
  await app.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
