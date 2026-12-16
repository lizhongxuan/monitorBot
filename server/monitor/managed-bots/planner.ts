import { createHash } from "node:crypto";
import type { Binding } from "../../routes/monitor/native-bots.ts";

// Tool registry L1: the planning Bot's expected profile (no I/O; runner.ts sets it up upstream).
export const PLANNER_SOUL = "你是 moni 的规划助手。只按每条消息的要求回复，不调用工具，不派活，不对外发送。";
// Instance ids as OpenMausBot names them (openaiCompat, openai-compat-2, groq, ...).
const API_ENGINE = /^(?:openai-?compat|mistral|minimax|cerebras|groq|greenference|modelgo|meta)(?:$|[-_:\d])/i;

export function plannerOf(main: Binding): Binding {
  const h = createHash("sha256").update("moni-planner/" + main.id).digest("hex");
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[parseInt(h[16]!, 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
  // shortcut: the engine kind is read from the instance id; an API engine under another id keeps native tools (still no MCP).
  const toolScope = { allow: API_ENGINE.test(main.instanceId) ? [] : ["native:*"], deny: [] };
  return { id, name: "moni·规划", instanceId: main.instanceId, model: main.model, intensity: main.intensity,
    managed: { toolScope, cwd: null, soulHash: createHash("sha256").update(PLANNER_SOUL).digest("hex") } };
}
