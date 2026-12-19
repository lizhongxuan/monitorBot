// The upstream sessions behind one MonitorBot session: the main Bot's own
// thread for the main session, and for a task's sub-session the main Bot's
// planning threads plus the sub-Bot's trial and work threads. Read-only.

/** One upstream thread. id is opaque (a hash), never the upstream thread id. */
export interface UpstreamSession {
  id: string;
  bot: string;
  /** 主会话 / 安排 / 试跑 / 执行 */
  role: string;
  title: string;
  model?: string;
  live: boolean;
  updatedAt: number;
}
export interface UpstreamSessionList {
  items: UpstreamSession[];
  /** Threads this session used that the executor no longer has (deleted Bot or thread). */
  missing: number;
  warning?: string;
}

export type UpstreamEntry =
  | { id: string; at: number; kind: "sent"; text: string }
  | { id: string; at: number; kind: "reply"; text: string; final: boolean; failed?: boolean }
  | { id: string; at: number; kind: "tool"; name: string; activity?: string; target?: string; ok?: boolean; input?: string; output?: string; clipped?: boolean }
  /** answer: what happened to a confirmation card; by: who answered it. */
  | { id: string; at: number; kind: "card"; title: string; permission: boolean; question?: boolean;
      answer: "allow" | "deny" | "answer" | "dismissed" | "expired" | "stopped" | "undone" | "open";
      answerText?: string; by?: "monitorbot" | "person" | "automatic" }
  | { id: string; at: number; kind: "note"; text: string };

export interface UpstreamTranscript {
  session: UpstreamSession;
  entries: UpstreamEntry[];
  /** Opaque cursor for older entries. */
  before?: string;
}
