// Routes below are relative to /api/monitor. Use the normal authenticated/CSRF client.
export interface ChatReference {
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
// GET /chats?before=<nextCursor> -> ChatPage<ChatSummary>
// GET /chats/:id?before=<nextCursor> -> ChatDetail, most recent 50 messages, oldest first.
export interface ChatPage<T> { items: T[]; nextCursor?: string }
export interface ChatDetail extends ChatSummary { messages: ChatMessage[]; nextCursor?: string }
// POST /chats/messages -> ChatDetail. New chat: omit chatId. Keep requestId for retries.
// POST /chats/:id/refresh body {} -> ChatDetail. Refresh WORKING and WAITING_APPROVAL by original thread.
export interface SendChatBody { chatId?: string; localOnly?: boolean; requestId: string; message: string }
// GET /chats/tasks?before=<nextCursor>&status=active|ended -> ChatPage<ChatTask>
// GET /chats/tasks/:id -> ChatTask
export interface ChatTask {
  id: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  summary: string;
  steps: { title: string; status: string; updatedAt: string }[];
  references: ChatReference[];
}
