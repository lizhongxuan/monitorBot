// The main Bot's display name is a local preference (default "moni"). The
// server stores it at GET/PATCH /api/monitor/assistant; it never changes the
// upstream Bot configuration.
import { request } from "./api";
import { DEFAULT_ASSISTANT_NAME, type AssistantProfile } from "./task-contract";

export { DEFAULT_ASSISTANT_NAME, type AssistantProfile };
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
// The server is the source of truth. localStorage only caches the last name
// the server returned, so the first paint (and an offline reload) shows it
// before GET answers. A failed save throws: it is never kept locally as if saved.
export const assistantApi = {
  async get(): Promise<AssistantProfile> {
    const profile = await request<AssistantProfile>(path);
    const name = typeof profile?.name === "string" && profile.name.trim() ? profile.name : DEFAULT_ASSISTANT_NAME;
    writeLocal(name);
    return { name };
  },
  async save(name: string): Promise<AssistantProfile> {
    const profile = await request<AssistantProfile>(path, { method: "PATCH", body: JSON.stringify({ name }) });
    writeLocal(profile.name);
    return profile;
  },
  cached: readLocal,
};
