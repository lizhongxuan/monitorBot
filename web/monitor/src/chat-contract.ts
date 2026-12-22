// Routes below are relative to /api/monitor. Use the normal authenticated/CSRF client.
export const ASSISTANT_NOT_CONNECTED = "本机助手服务未连接，消息尚未发出。请在「Bot 设置」检查连接后重试。";
// Retain read access to previously persisted headline cards. New searches use the Bot thread.
export type DigestAlternative = "snapshot" | "scheduled";
export type DigestDecision = DigestAlternative | "decline";
export type ChatReference = {
  kind:"digest";
  id:string;
  title:string;
  branch:string;
  at:string;
  declined?: boolean;
  limited?: { first:"snapshot"; sha:string; checkedAt:string } | { first:"scheduled" };
  taskId?:string;
  ended?:boolean;
  expired?:boolean;
} | {
  kind:"branch";
  id:string;
  title:string;
  revision:string;
  branch:string|null;
  state?:"applied"|"expired";
} | {
  kind: "news";
  id: string;
  title: string;
  publishedAt: string;
  source: string;
  url: string;
} | {
  kind: "event" | "task" | "request" | "gap";
  id: string;
  title: string;
  /** A registration without model copy is a system status, not an assistant turn. */
  statusOnly?: true;
}
export interface MessageQuote { author: string; text: string; file?: { deliveryId: string; index: number } }
export interface AttachmentReference { id:string; name:string; missing:boolean }
export interface ChatMessage {
  /** Inert receipt data, never model input. */
  reminder?: import("./reminder-contract").ReminderView;
  /** Turn that this separate, permanent introduction belongs to. */
  lookupFor?: string;
  decision?: Pick<import("./my-settings-contract").SettingAskView,
    "title" | "status" | "reason" | "yes" | "no" | "said" | "lines" | "resolvedAt">;
  localDelivery?: import("./local-delivery-contract").LocalDeliveryView;
  configChange?: string;
  /** Names in delivery order. The message id and index address the server-verified file. */
  files?: string[];
  digestTask?: string;
  digestEnded?: boolean;
  publicBrief?: boolean;
  digestSources?: string[];
  fileRevision?: number;
  attachment?: AttachmentReference;
  attachments?: AttachmentReference[];
  /** Local, inert text. Never copied into the next model turn or a message quote. */
  filePreview?: string;
  startIssue?: { detail: string; retryable: boolean };
  replyTo?: MessageQuote;
  id: string;
  role: "USER" | "ASSISTANT" | "NOTICE";
  update?: import("./reminder-contract").CommitUpdate;
  /** This member's receipt for a verified commit, even outside the latest reminders page. */
  updateState?: "SHOWN" | "READ";
  noticeKind?: "RECOVERY" | "ALERT";
  responseFailure?: string[];
  invalidPlan?: boolean;
  retryVersion?: number;
  content: string;
  createdAt: string;
  receipts?: string[];
  reviews?: ChatReview[];
  steps?: import('./bot-task').TaskActivity[];
  quotedEvent?: {id:string;title:string};
  references?: ChatReference[];
}
export type ChatReview = import("./task-contract").ReviewReceipt & {
  receiptIndex?: number;
}
export interface ChatSummary {
  pinned?: boolean;
  nativeBot?: string;
  id: string;
  title: string;
  updatedAt: string;
  status: "READY" | "SUBMITTING" | "WORKING" | "WAITING_APPROVAL" | "SUBMIT_UNKNOWN" | "FAILED";
}
// GET /chats?before=<nextCursor> -> 10 chats including the pinned chat on page one. ChatPage<ChatSummary> & { pendingGoals?: number }
// GET /chats/:id?before=<nextCursor> -> ChatDetail, most recent 50 messages, oldest first.
export interface ChatPage<T> { items: T[]; nextCursor?: string }
// Only for local task questions. Choice text is the whole reply. There is
// deliberately no action, value, tool name or permission in this contract.
export const TASK_QUESTION_PREFIX = "moni-ask:";
export const taskQuestionId = (taskId: string, revision: number, attempt: number) =>
  `${TASK_QUESTION_PREFIX}${taskId}:${revision}:${attempt}`;
export interface QuestionCard {
  title?: string;
  context?: string;
  choices?: string[];
  placeholder?: string;
}

// Only the current turn can have an active action. Its opaque ID binds the
// displayed operation to the upstream request without exposing the thread.
export type ChatAction = { id: string; turnId: string; createdAt?: string } & (
  | { kind: "permission"; tool: string; input: string; canAllow: boolean; singleUse?: true }
  // plain (design round 11, "子 Bot 说做不下去" cards): the one line in view. plainBy: moni wrote it, or it is the
  // first sentence of the sub-Bot's words (moni could not answer in time).
  | { kind: "question"; card?: QuestionCard; questions?:import("./question-set").Question[]; title: string; detail: string; options: string[]; plain?: string; plainBy?: "moni" | "first-sentence" }
);
export type ChatDecision = { actionId: string } & (
  | { behavior: "allow" | "deny" }
  | { behavior: "answer"; message: string }
);
export interface ChatDetail extends ChatSummary {
  context?: import("./omb/omb-types").OmbContextReading;
  liveTool?: string | undefined;
  acceptedRequestIds?: string[]; routing?: string[]; lookingUp?: boolean; superseded?: boolean; streams?:{id:string;queued:boolean;research?:boolean;announced?:boolean;uncertain?:boolean;progress?:string}[]; liveTurn?: string; liveProgress?: string; acceptedRequestId?: string; toolsUnavailable?: string; pending?: ChatAction; messages: ChatMessage[]; nextCursor?: string }
// POST /chats/messages -> ChatDetail. New chat: omit chatId. Keep requestId for retries.
// POST /chats/:id/refresh body {} -> ChatDetail. Refresh WORKING and WAITING_APPROVAL by original thread.
export interface ChatAttachment { name:string; mime:string; data:string; savedId?:string; versionId?:string }
export interface SendChatBody {
  replyTo?: MessageQuote; eventId?:string; mode?:"goal"; attachment?:ChatAttachment;
  /** Ordered local input copies in a single main-chat message, without file paths. */
  attachments?: Pick<ChatAttachment,"name"|"mime"|"data">[];
  nativeBot?:string; chatId?: string; localOnly?: boolean; requestId: string; message: string;
}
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
