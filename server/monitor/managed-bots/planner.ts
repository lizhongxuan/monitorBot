import { createHash } from "node:crypto";
import type { Binding } from "../../routes/monitor/native-bots.ts";

// Tool registry L1: the planning Bot's expected profile (no I/O; runner.ts sets it up upstream).
export const PLANNER_SOUL = "你是 moni 的规划助手。只按每条消息的要求回复，不调用工具，不派活，不对外发送。";
/**
 * Tool final audit P2-5 (was a guess from the instance id): the OpenMausBot driver kinds whose native tools a tool
 * scope can narrow, as OpenMausBot itself lists them ("native-and-mcp" in shared/tool-scope-support.ts). The kind
 * is the engine's own `driverKind` from GET /api/instances, whatever the instance is called.
 */
export const NATIVE_NARROWABLE: ReadonlySet<string> = new Set(["grok", "grokAgent", "piAgent", "openai-compat", "mistral", "minimax", "cerebras",
  "groq", "greenference", "modelgo", "meta"]);

/**
 * Memory line (docs/moni提示词-终版.md §6.2): the routing planner's own soul. PLANNER_SOUL stays for dispatch plans,
 * acceptance and titles. L3 added it with routerOf so ensurePlanner, retirePlanner and bot-tasks know it; L2 routes with
 * it (concurrent-messages.ts inspect). L2: it is the assistant itself, as its prompt says (「“我”是你」); 「你替……决定」
 * kept it a role serving someone else (L3 check: 「我服务的账号昵称是 moni」). Built per turn, so no upgrade chain.
 */
export const ROUTER_SOUL = "你是主人的个人助理。决定怎么回主人时只输出一个 JSON。要求直接回复新消息时只写给主人的正文。不调用工具，不派活，不对外发送。";

function planningBot(main: Binding, kind: string, name: string, soul: string, driverKind?: string, scope?: string): Binding {
  const h = createHash("sha256").update(kind + main.id + (scope ? "/"+scope : "")).digest("hex");
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[parseInt(h[16]!, 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const toolScope = { allow: driverKind && NATIVE_NARROWABLE.has(driverKind) ? [] : ["native:*"], deny: [] };
  return { id, name, instanceId: main.instanceId, model: main.model, intensity: main.intensity,
    managed: { toolScope, cwd: null, soulHash: createHash("sha256").update(soul).digest("hex") } };
}
/** The planning Bot of a main Bot. driverKind unknown (never read): native tools kept, the safe side (its cards are refused anyway). */
export function plannerOf(main: Binding, driverKind?: string, scope?:string): Binding {
  return planningBot(main, "moni-planner/", "moni·规划", PLANNER_SOUL, driverKind, scope);
}
/** The routing planner of a main Bot: named as the assistant (R0a: 「You are moni·规划」 made it say it was a planner). */
export function routerOf(main: Binding, driverKind?: string, scope?: string, name = main.name): Binding {
  return planningBot(main, "moni-router/", name, ROUTER_SOUL, driverKind, scope);
}
