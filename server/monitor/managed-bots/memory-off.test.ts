// Memory line L3 (docs/个人助理/MonitorBot记忆与学习设计方案.md §3, D2 A): the three kinds of Bot MonitorBot makes (the
// planner, the main Bot, a sub-Bot) run with OpenMausBot's own memory off, so OpenMausBot no longer injects 「这是你和此人
// 的多个会话之一……」 and 「(none yet)」. The fake below acts as OpenMausBot does on the three points that matter:
// creating a Bot takes a strict settings object (memoryEnabled in it is a 400), memory is on by default, and a Bot
// with a turn running refuses a memoryEnabled change (409). The real OpenMausBot is checked by tests/monitor/omb-memory-off.mjs.
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { instruction, mainInstruction, mainToolScope, verify, type Binding } from "../../routes/monitor/native-bots.ts";
import { ensurePlanner, plannerOf, PLANNER_SOUL, retirePlanner } from "./runner.ts";
import { conversationRouter, RESEARCH_SOUL, researcherOf, ROUTER_SOUL, routerOf } from "./planner.ts";
import { nativeSubmit } from "../../routes/monitor/native-run.ts";

interface FakeBot { [k: string]: unknown; id: string; memoryEnabled: boolean; busy: boolean }
const CREATE_SETTINGS = new Set(["name", "soul", "approvalMode", "browser", "browserProfile", "computer", "toolScope", "cwd"]);
const bots = new Map<string, FakeBot>();
const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
let server: Server, origin = "";

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const path = new URL(req.url!, "http://x").pathname.replace(/^\/api\//, "");
    calls.push({ method: req.method!, path, body });
    const json = (v: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
    if (req.method === "POST" && path === "bots") {
      // OpenMausBot new-bot-defaults.ts: the create settings are .strict(); memoryEnabled is not one of them.
      if (Object.keys(body.settings ?? {}).some(k => !CREATE_SETTINGS.has(k))) return json({ error: "Unrecognized key in settings" }, 400);
      if (bots.has(body.id)) return json({ error: "exists" }, 409);
      bots.set(body.id, { id: body.id, ...body.settings, modelSelection: body.modelSelection, memoryEnabled: true, busy: false });
      return json({ bot: bots.get(body.id) }, 201);
    }
    const m = /^bots\/([\w-]+)$/.exec(path);
    const bot = m && bots.get(m[1]!);
    if (!bot) return json({ error: "no such bot" }, 404);
    if (req.method === "GET") return json({ bot: { ...bot, tasks: bot.tasks ?? (bot.busy ? [{ threadId: "11111111-1111-4111-8111-111111111111", busy: true }] : []) } });
    if (req.method === "PATCH") {
      // OpenMausBot bot-patch.ts: a memory change while a turn runs is refused.
      if ("memoryEnabled" in body && bot.busy) return json({ error: "stop this bot's turn before changing its memory setting" }, 409);
      Object.assign(bot, body);
      return json({ bot });
    }
    return json({ error: "unexpected" }, 500);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
afterAll(() => { server.close(); });
beforeEach(() => { bots.clear(); calls.length = 0; });

const main: Binding = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "moni", instanceId: "local", model: "demo", intensity: "" };
const patches = () => calls.filter(c => c.method === "PATCH");

describe("L3: MonitorBot's Bots run with OpenMausBot's memory off", () => {
  it("reuses one restricted conversation identity per member, role and configuration",async()=>{
    const router=(owner=main,name="moni",review=false)=>conversationRouter(owner,"openai-compat",name,review);
    const profile=router();
    expect(profile.id).toBe(router().id);
    for(const other of [router({...main,id:"another"}),router(main,"new name"),router(main,"moni",true),
      router({...main,model:"other"}),router({...main,intensity:"effort:low"}),routerOf(main),plannerOf(main)])
      expect(other.id).not.toBe(profile.id);
    await ensurePlanner(origin,profile,ROUTER_SOUL);
    await ensurePlanner(origin,router(),ROUTER_SOUL);
    expect(calls.filter(c=>c.method==="POST")).toHaveLength(1);
    expect(bots.get(profile.id)).toMatchObject({memoryEnabled:false,browser:false,toolScope:{allow:[]}});
  });

  it("only retires the completed private thread, even beside an active sibling",async()=>{
    const profile=conversationRouter(main,"codex","moni",false);
    await ensurePlanner(origin,profile,ROUTER_SOUL);
    const bot=bots.get(profile.id)!;
    bot.mainThreadId="main";
    bot.tasks=[{threadId:"main"},{threadId:"active",busy:true},{threadId:"done",busy:false}];
    for(const thread of ["main","active","foreign","done"])await retirePlanner(origin,main,profile,thread);
    expect(calls.filter(c=>c.method==="DELETE").map(c=>c.path)).toEqual(["bots/"+profile.id+"/tasks/done"]);
    expect(bots.has(profile.id)).toBe(true);
  });

  it("only creates a missing profile on a new send, never on drift or resume",async()=>{
    const profile=conversationRouter(main,"codex","moni",false);
    let created=0;
    const send=(thread:string|null)=>nativeSubmit(origin,{profile,thread,message:"问题",turnId:"test",
      createIfMissing:async()=>{created++;await ensurePlanner(origin,profile,ROUTER_SOUL);}});
    await send("unknown");
    expect(created).toBe(0);
    await send(null);
    expect(created).toBe(1);
    const bot=bots.get(profile.id)!;
    bot.memoryEnabled=true;
    bot.busy=true;
    calls.length=0;
    expect((await send(null)).status).toBe("FAILED");
    bot.memoryEnabled=false;
    bot.toolScope={allow:["*"]};
    expect((await send(null)).status).toBe("FAILED");
    expect(created).toBe(1);
    expect(calls.some(c=>c.method==="POST")).toBe(false);
  });

  it("isolates public research by member and model, rejecting changes to its guest tools", async () => {
    const plan = {...main, driver:"openai-compat"};
    const worker = researcherOf(plan,"one");
    expect(worker.id).not.toBe(main.id);
    expect(worker.id).not.toBe(researcherOf(plan,"two").id);
    expect(worker.id).not.toBe(researcherOf({...plan,model:"different"},"one").id);
    await ensurePlanner(origin,worker,RESEARCH_SOUL);
    const actual = bots.get(worker.id)!;
    expect(actual).toMatchObject({memoryEnabled:false,computer:"browser",browserProfile:"guest",approvalMode:"ask",
      toolScope:{allow:["mcp:browser:agent_browser_open","mcp:browser:agent_browser_read","mcp:browser:agent_browser_snapshot"],deny:[]}});
    await ensurePlanner(origin,worker,RESEARCH_SOUL);
    actual.mcpServers=["mail"];
    await expect(ensurePlanner(origin,worker,RESEARCH_SOUL)).rejects.toThrow();
    actual.mcpServers=[];
    actual.browserProfile="owner";
    await expect(ensurePlanner(origin,worker,RESEARCH_SOUL)).rejects.toThrow();
  });
  it("the planner is created without memoryEnabled (a 400 otherwise) and PATCHed off right after", async () => {
    const planner = plannerOf(main, undefined, "route/t1");
    await ensurePlanner(origin, planner);
    const created = calls.find(c => c.method === "POST" && c.path === "bots")!;
    expect(created.body.settings).not.toHaveProperty("memoryEnabled");
    expect(bots.get(planner.id)?.memoryEnabled).toBe(false);
  });

  it("verify finds a managed Bot with memory on and turns it off (a sub-Bot or planner made before this)", async () => {
    const planner = plannerOf(main);
    await ensurePlanner(origin, planner);
    bots.get(planner.id)!.memoryEnabled = true;
    await verify(origin, planner, null, "check");
    expect(bots.get(planner.id)?.memoryEnabled).toBe(false);
    // Already off: no second PATCH.
    calls.length = 0;
    await verify(origin, planner, null, "check");
    expect(patches()).toEqual([]);
  });

  it("the main Bot: a busy Bot's 409 never fails the send; the memory PATCH is its own; the next idle send turns it off", async () => {
    const server = "moni0a1b2c3d";
    bots.set(main.id, { id: main.id, name: "moni", approvalMode: "ask", browser: true, browserProfile: "guest",
      soul: instruction + "你有一组 MonitorBot 工具（MCP 服务 " + server + "）：…旧版尾部",
      toolScope: mainToolScope(server), modelSelection: { instanceId: "local", model: "demo" }, memoryEnabled: true, busy: true });
    const p: Binding = { ...main, main: { server } };
    // Busy: the send goes on (no throw) and memory stays on for now.
    await expect(verify(origin, p, null, "send")).resolves.toBeTruthy();
    expect(bots.get(main.id)?.memoryEnabled).toBe(true);
    // memoryEnabled is never in the same PATCH as the soul or the tool scope (one 409 would fail them all).
    for (const c of patches()) expect("memoryEnabled" in c.body && Object.keys(c.body).length > 1, JSON.stringify(c.body)).toBe(false);
    expect(patches().some(c => "memoryEnabled" in c.body)).toBe(true);
    // Idle on the next send: off.
    bots.get(main.id)!.busy = false;
    await verify(origin, p, null, "send");
    expect(bots.get(main.id)?.memoryEnabled).toBe(false);
    expect(bots.get(main.id)?.soul).toBe(mainInstruction(server));
  });

  it("ROUTER_SOUL follow-ups (design §8): ensurePlanner takes the soul; the routing planner is named as the assistant; the shared one is never deleted", async () => {
    const route = routerOf(main, undefined, "route/t2");
    await ensurePlanner(origin, route, ROUTER_SOUL);
    expect(bots.get(route.id)).toMatchObject({ soul: ROUTER_SOUL, name: "moni", memoryEnabled: false });
    await expect(verify(origin, route, null, "check")).resolves.toBeTruthy();
    // The dispatch planner keeps PLANNER_SOUL and its own name.
    expect(plannerOf(main).name).toBe("moni·规划");
    expect(routerOf(main).id).not.toBe(plannerOf(main).id);
    // A soul that is not the profile's is refused before anything is created (verify would refuse that Bot forever).
    calls.length = 0;
    await expect(ensurePlanner(origin, routerOf(main, undefined, "route/t3"), PLANNER_SOUL)).rejects.toThrow();
    expect(calls.filter(c => c.method === "POST")).toEqual([]);
    // The shared routing planner (no scope) is never retired, as the shared dispatch planner is not.
    await ensurePlanner(origin, routerOf(main), ROUTER_SOUL);
    calls.length = 0;
    await retirePlanner(origin, main, routerOf(main), "11111111-1111-4111-8111-111111111111");
    expect(calls.filter(c => c.method === "DELETE")).toEqual([]);
  });

  it("neighbour: the owner's own Bot (not made by MonitorBot) keeps its memory", async () => {
    bots.set(main.id, { id: main.id, name: "我的 Bot", approvalMode: "ask", browser: true, browserProfile: "guest",
      modelSelection: { instanceId: "local", model: "demo" }, memoryEnabled: true, busy: false });
    await verify(origin, main, null, "send");
    expect(bots.get(main.id)?.memoryEnabled).toBe(true);
    expect(patches().some(c => "memoryEnabled" in c.body)).toBe(false);
  });
});
