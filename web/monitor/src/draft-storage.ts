import type { Actor } from "./types";

export const draftKey = (actor: Actor) =>
  "monitorBot:draft:" + JSON.stringify([actor.organizationId, actor.projectId, actor.authMode, actor.userId, [...actor.roles].sort()]) + ":";

export function readDraft(key: string) {
  try { return sessionStorage.getItem(key) ?? ""; }
  catch { return ""; }
}

export function saveDraft(key: string, value = "") {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
    return true;
  } catch { return false; }
}

export function clearDrafts(actor: Actor) {
  const prefix = draftKey(actor);
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  } catch { /* Browser storage may be disabled. */ }
}

// Keep a request ID for a retry across navigation and reloads. The message
// stays in its existing input draft, not in a second copy of the transcript.
export function beginMessage(key: string, message: string, localOnly: boolean) {
  const pending = readDraft(key + ":pending");
  const mode = localOnly ? "query:" : "chat:";
  if (pending.startsWith(mode) && readDraft(key).trim() === message
    && /^[a-f0-9-]{36}$/i.test(pending.slice(mode.length))) return pending.slice(mode.length);
  const requestId = crypto.randomUUID();
  saveDraft(key + ":pending", mode + requestId);
  return requestId;
}

export function finishMessage(key: string, requestId: string, text: string) {
  const pending = readDraft(key + ":pending");
  if (pending && !pending.endsWith(":" + requestId)) return false;
  if (pending) {
    saveDraft(key + ":pending");
    if (readDraft(key) !== text) return false;
    saveDraft(key);
  }
  return true;
}
