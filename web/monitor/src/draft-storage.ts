import type { SendChatBody } from "./chat-contract";
import type { Actor } from "./types";

// Drafts and pending request IDs live in localStorage so a full quit and
// relaunch keeps them, and a retry after relaunch reuses the same requestId.
// Keys are scoped to the member and workspace; logging out clears them.
export const draftKey = (actor: Actor) =>
  "monitorBot:draft:" + JSON.stringify([actor.organizationId, actor.projectId, actor.authMode, actor.userId, [...actor.roles].sort()]) + ":";

// Earlier releases kept drafts in sessionStorage. Read them once so an
// upgrade inside an open tab loses nothing; the next save moves them.
function legacy(key: string) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}

export function readDraft(key: string) {
  try { return localStorage.getItem(key) ?? legacy(key) ?? ""; }
  catch { return legacy(key) ?? ""; }
}

export function saveDraft(key: string, value = "") {
  try { sessionStorage.removeItem(key); } catch { /* not available */ }
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
    return true;
  } catch { return false; }
}

export function clearDrafts(actor: Actor) {
  const prefix = draftKey(actor);
  for (const key of transient.keys()) if (key.startsWith(prefix)) transient.delete(key);
  for (const storage of ["localStorage", "sessionStorage"] as const) {
    try {
      const store = globalThis[storage];
      for (const key of Object.keys(store)) {
        if (key.startsWith(prefix)) store.removeItem(key);
      }
    } catch { /* Browser storage may be disabled. */ }
  }
}

// Keep a request ID for a retry across navigation, reloads and relaunch. The
// message stays in its existing input draft, not in a second copy of the transcript.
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

// An outbound request has a separate lifetime from the next editable draft.
// Keep file bytes in the open page only, never in persistent browser storage.
const transient = new Map<string, Map<string, SendChatBody>>();
const canPersist = (body: SendChatBody) => !body.attachment && !body.attachments;

export function readOutbox(key: string): SendChatBody[] {
  const items = new Map<string, SendChatBody>();
  const pending = transient.get(key);
  try {
    const saved = JSON.parse(readDraft(key + ":outgoing") || "[]");
    // Earlier versions stored just one request.
    for (const body of Array.isArray(saved) ? saved : [saved]) {
      // Keep the page's send order when an in-memory file precedes a persisted text.
      if (typeof body?.message === "string" && typeof body.requestId === "string" && canPersist(body) && !pending?.has(body.requestId))
        items.set(body.requestId, body);
    }
  } catch { /* Ignore malformed drafts. */ }
  for (const [id, body] of pending ?? []) items.set(id, body);
  return [...items.values()];
}

export function readOutgoing(key: string) {
  return readOutbox(key)[0];
}

export function saveOutgoing(key: string, body: SendChatBody) {
  const items = transient.get(key) ?? new Map<string, SendChatBody>();
  items.set(body.requestId, body);
  transient.set(key, items);
  if (canPersist(body)) saveDraft(key + ":outgoing", JSON.stringify(readOutbox(key).filter(canPersist)));
}

export function clearOutgoing(key: string, requestId: string) {
  const items = transient.get(key);
  items?.delete(requestId);
  if (!items?.size) transient.delete(key);
  const pending = readOutbox(key).filter(b => b.requestId !== requestId && canPersist(b));
  saveDraft(key + ":outgoing", pending.length ? JSON.stringify(pending) : "");
}
