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
