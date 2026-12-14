// Routes below are relative to /api/monitor. Use the normal authenticated/CSRF client.
// Retain read access to previously persisted headline cards. New searches use the Bot thread.
export type ChatReference = {
  kind: "news";
  id: string;
  title: string;
  publishedAt: string;
  source: string;
  url: string;
} | {
  kind: "event" | "task";
  id: string;
  title: string;
}
export interface ChatMessage {
  id: string;
  role: "USER" | "ASSISTANT";
  content: string;
  createdAt: string;
  references?: ChatReference[];
}
export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: string;
  status: "READY" | "SUBMITTING" | "WORKING" | "WAITING_APPROVAL" | "SUBMIT_UNKNOWN" | "FAILED";
}
// GET /chats?before=<nextCursor> -> ChatPage<ChatSummary> & { pendingGoals?: number }
// GET /chats/:id?before=<nextCursor> -> ChatDetail, most recent 50 messages, oldest first.
export interface ChatPage<T> { items: T[]; nextCursor?: string }
export interface ChatDetail extends ChatSummary { messages: ChatMessage[]; nextCursor?: string }
// POST /chats/messages -> ChatDetail. New chat: omit chatId. Keep requestId for retries.
// POST /chats/:id/refresh body {} -> ChatDetail. Refresh WORKING and WAITING_APPROVAL by original thread.
export interface SendChatBody { chatId?: string; localOnly?: boolean; requestId: string; message: string }
// POST /chats/goals -> ChatTask, /chats/goals/:id/refresh {} or /stop {version} -> ChatTask
export interface StartGoalBody { requestId: string; goal: string; chatId?: string }
export interface ChatGoal {
  chatId: string;
  target: string;
  version: number;
  botId: string;
  configVersion: string;
  upstreamStatus: string;
  canRefresh: boolean;
  canStop: boolean;
  answer?: string;
  thread?: string;
}
// GET /chats/tasks?before=<nextCursor>&status=active|ended|attention&kind=goal&chatId=<uuid> -> ChatPage<ChatTask>
// GET /chats/tasks/:id -> ChatTask
export interface ChatTask {
  goal?: ChatGoal;
  id: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  summary: string;
  steps: { title: string; status: string; updatedAt: string }[];
  references: ChatReference[];
}
