import { request } from "./api";
import type { ChatPage, ChatTask } from "./chat-contract";

const path = "/api/monitor/chats";
const post = (suffix: string, body: object) => request<ChatTask>(path + "/goals" + suffix, {
  method: "POST", body: JSON.stringify(body), timeoutMs: 60_000,
});
export const goalApi = {
  start: (requestId: string, goal: string, chatId?: string) =>
    post("", { requestId, goal, ...(chatId ? { chatId } : {}) }),
  refresh: (id: string) => post("/" + encodeURIComponent(id) + "/refresh", {}),
  stop: (id: string, version: number) => post("/" + encodeURIComponent(id) + "/stop", { version }),
  list: ({ chatId, attention, before }: { chatId?: string; attention?: boolean; before?: string }) => {
    const query = new URLSearchParams({ kind: "goal" });
    if (attention) query.set("status", "attention");
    if (chatId) query.set("chatId", chatId);
    if (before) query.set("before", before);
    return request<ChatPage<ChatTask>>(path + "/tasks?" + query);
  },
};
