// The main Bot's display name is a local preference (default "moni"). It is
// stored by the server at /api/monitor/assistant and never changes the
// upstream Bot configuration.
import { MonitorApiError, request } from "./api";

export const DEFAULT_ASSISTANT_NAME = "moni";
export interface AssistantProfile { name: string }
const path = "/api/monitor/assistant";
const localKey = "monitorBot:assistantName";

export function validateAssistantName(raw: string, taken: string[] = []): string | { error: string } {
  const name = raw.normalize("NFKC").trim();
  if (!name) return { error: "请填写名字。" };
  if ([...name].length > 32) return { error: "名字最多 32 个字。" };
  if (/[\p{Cc}\p{Cf}]/u.test(name)) return { error: "名字里不能有控制字符。" };
  if (taken.some(other => other.trim() === name)) return { error: "不能与子 Bot 重名。" };
  return name;
}

function readLocal() {
  try { return localStorage.getItem(localKey) || DEFAULT_ASSISTANT_NAME; } catch { return DEFAULT_ASSISTANT_NAME; }
}
function writeLocal(name: string) {
  try { localStorage.setItem(localKey, name); } catch { /* storage disabled: keep the in-memory name */ }
}
const missing = (e: unknown) => e instanceof MonitorApiError && (e.status === 404 || e.status === 405);

// shortcut: until the backend ships GET/PATCH /assistant, a 404 falls back to
// this browser's localStorage; remove the fallback once the route is merged.
export const assistantApi = {
  async get(): Promise<AssistantProfile> {
    try {
      const profile = await request<AssistantProfile>(path);
      const name = typeof profile?.name === "string" && profile.name.trim() ? profile.name : DEFAULT_ASSISTANT_NAME;
      writeLocal(name);
      return { name };
    } catch (e) {
      if (missing(e)) return { name: readLocal() };
      throw e;
    }
  },
  async save(name: string): Promise<AssistantProfile> {
    try {
      const profile = await request<AssistantProfile>(path, { method: "PATCH", body: JSON.stringify({ name }) });
      writeLocal(profile.name);
      return profile;
    } catch (e) {
      if (missing(e)) { writeLocal(name); return { name }; }
      throw e;
    }
  },
  cached: readLocal,
};
