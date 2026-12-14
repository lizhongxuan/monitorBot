import { readDraft, saveDraft } from "./draft-storage";

export interface GoalDraft {
  text: string;
  requestId: string;
  submitted: boolean;
}

export function loadGoalDraft(key: string): GoalDraft {
  try {
    const saved = JSON.parse(readDraft(key)) as GoalDraft;
    if (typeof saved.text === "string" && saved.text.length <= 2000 && typeof saved.submitted === "boolean"
      && typeof saved.requestId === "string" && /^[0-9a-f-]{36}$/i.test(saved.requestId)) return saved;
  } catch { /* Empty or outdated draft. */ }
  return { text: "", requestId: crypto.randomUUID(), submitted: false };
}

// A lost response may already have created a task. Retries keep the exact same body and ID.
export function editGoalDraft(previous: GoalDraft, text: string): GoalDraft {
  return previous.submitted && previous.text.trim() !== text.trim()
    ? { text, requestId: crypto.randomUUID(), submitted: false }
    : { ...previous, text };
}

export function saveGoalDraft(key: string, draft: GoalDraft) {
  return saveDraft(key, draft.text ? JSON.stringify(draft) : "");
}

export function finishGoalDraft(key: string, id: string) {
  if (loadGoalDraft(key).requestId === id) saveDraft(key);
}
