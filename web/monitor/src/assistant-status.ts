// UI P1-3 / P0-2: whether the local assistant service answers and whether the
// main Bot exists. One shared poller for every view (navigation, chat, health).
import { useEffect, useState } from "react";
import { request } from "./api";

export interface AssistantStatus {
  service: "online" | "offline" | "not_configured" | "unknown";
  mainBot: boolean;
  canCreate: boolean;
  // Before the main Bot exists: model services to pick from (more than one: the owner picks).
  services?: number;
}
export const STATUS_PATH = "/api/monitor/chats/assistant-status";
const POLL_MS = 30_000;
let current: AssistantStatus = { service: "unknown", mainBot: true, canCreate: false };
const listeners = new Set<(s: AssistantStatus) => void>();
let timer: ReturnType<typeof setInterval> | undefined;

async function poll() {
  try {
    const next = await request<AssistantStatus>(STATUS_PATH);
    current = { service: next.service, mainBot: !!next.mainBot, canCreate: !!next.canCreate,
      ...(typeof next.services === "number" ? { services: next.services } : {}) };
  } catch {
    // Not reachable at all (or no access): say nothing rather than guess.
    current = { ...current, service: "unknown" };
  }
  for (const l of listeners) l(current);
}

/** Read the status again now (after creating the main Bot, or on demand). */
export const refreshAssistantStatus = () => poll();

export function useAssistantStatus(enabled = true): AssistantStatus {
  const [status, setStatus] = useState(current);
  useEffect(() => {
    if (!enabled) return;
    listeners.add(setStatus);
    if (listeners.size === 1) {
      void poll();
      timer = setInterval(() => { if (!document.hidden) void poll(); }, POLL_MS);
    } else setStatus(current);
    return () => {
      listeners.delete(setStatus);
      if (!listeners.size && timer) { clearInterval(timer); timer = undefined; }
    };
  }, [enabled]);
  return status;
}

/** POST /chats/bots/main: create the main Bot on the first available model (or the chosen one). */
export async function createMainBot(choice?: { instanceId: string; model: string }) {
  await request<{ state: string }>("/api/monitor/chats/bots/main", { method: "POST", body: JSON.stringify(choice ?? {}) });
  await poll();
}
