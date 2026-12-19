import { describeAction, rawArgs } from "../../web/monitor/src/action-text.ts";
import type { ChatAction } from "../../web/monitor/src/chat-contract.ts";
import type { ReviewContent, TaskConfirmationBody, TaskConfirmationExplain, TaskReview } from "../../web/monitor/src/task-contract.ts";
import { maskToolText } from "../routes/monitor/shared.ts";

const preview = (value: string, max = 1000) => {
  const text = maskToolText(value.trim());
  return text.length > max ? text.slice(0, max) + "…（已截断）" : text;
};

export function reviewAnswer(message: string, grouped: boolean) {
  if (grouped) {
    // The multi-question form has already validated one array of choices per question.
    try {
      const rows: string[][] = JSON.parse(message);
      return preview(rows.map((row, i) => `${i + 1}. ${row.join("、") || "未回答"}`).join("\n"), 4000);
    } catch { /* Older cards can have a plain text reply. */ }
  }
  return preview(message, 4000);
}

// The executor replaces pending on its next poll. Keep a bounded description
// with the decision while the server still holds the exact card it validated.
// Never copy a file body, the executor request or a reusable permission.
export function reviewSnapshot(action: ChatAction): ReviewContent {
  if (action.kind === "question") {
    const detail = action.questions?.map((q, i) => `${i + 1}. ${q.question}`).join("\n") ?? action.detail;
    return { headline: preview(action.title), ...(detail ? { detail: preview(detail, 2000) } : {}) };
  }
  const said = describeAction(action.tool, maskToolText(action.input), "助手");
  const command = /^(?:bash|shell|execute_bash|run_command|terminal)$/i.test(action.tool);
  const detail = command ? rawArgs(maskToolText(action.input)) : said.facts.join("\n");
  return { headline: preview(said.headline.replace(/^助手 /, "助手")), tool: preview(action.tool, 120),
    ...(said.target ? { target: preview(said.target) } : {}), ...(detail ? { detail: preview(detail, 2200) } : {}) };
}

export interface ReviewRow {
  id: string; task_revision: number; action: string; state: string; content_digest: string | null;
  decision: (TaskConfirmationBody & { review?: ReviewContent; grouped?: true; message?: string; answeredAt?: string }) | null;
  request: { target?: string } | null; expires_at: Date; created_at: Date; decided_at: Date | null; void_reason: string | null;
}

// Old executor receipts have no confirmation ID. Only recover the tool name
// when all decisions and receipts in this run unambiguously name the same tool.
export function legacyTool(cards: ReviewRow[], receipts: string[] | null, revision: number) {
  if (!receipts?.length || new Set(receipts).size !== 1) return;
  const match = /^(已允许一次|已拒绝) · (.+)$/.exec(receipts[0]!);
  if (!match) return;
  const permissions = cards.filter(c => c.action === "tool.permission" && c.task_revision === revision && c.decision);
  if (permissions.length === receipts.length && permissions.every(c => c.decision?.behavior === (match[1] === "已拒绝" ? "deny" : "allow")))
    return preview(match[2]!, 120);
}

export function reviewedCard(c: ReviewRow, topic: string | undefined, oldTool: string | undefined,
  explain: TaskConfirmationExplain | null, now: number): TaskReview | undefined {
  const d = c.decision;
  // An expiry, replacement or internal report without an owner decision is not a receipt.
  if (!d || c.state === "PENDING") return;
  const question = c.action === "question" || c.action === "rework.extend";
  const expired = c.state === "EXPIRED" || (c.state === "APPROVED" && c.expires_at.getTime() <= now);
  const note = c.state === "REVOKED" ? c.void_reason || "这次授权已作废" : expired ? "这次授权已过期" : "";
  const content: ReviewContent = d.review ?? (c.request ? {
    headline: explain?.what ?? (topic ? `允许这次${topic}吗？` : "操作授权"),
    ...(c.request.target ? { target: c.request.target } : {}),
    ...(explain ? { detail: [explain.why, explain.impact, explain.rollback].join("\n") } : {}),
  } : {
    headline: question ? "任务提问" : oldTool ? describeAction(oldTool, "", "助手").headline.replace(/^助手 /, "助手") : "操作授权",
    ...(oldTool ? { tool: oldTool } : {}), detail: question ? "当时的问题原文未记录。" : "当时的操作参数未记录。",
  });
  const decided = d.answeredAt ? new Date(d.answeredAt) : c.decided_at;
  return { id: c.id, revision: c.task_revision, createdAt: c.created_at.toISOString(), decidedAt: decided?.toISOString() ?? null,
    behavior: d.behavior, ...(question ? { question: true } : {}),
    ...(c.action === "scope.expand" ? { scopeGrant: true } : {}),
    ...(d.behavior === "answer" && d.message ? { answer: reviewAnswer(d.message, !!d.grouped) } : {}),
    headline: preview(content.headline), ...(content.target ? { target: preview(content.target) } : {}),
    ...(content.tool ? { tool: preview(content.tool, 120) } : {}), ...(content.detail ? { detail: preview(content.detail, 2200) } : {}),
    ...(!d.review && c.action === "tool.permission" && c.content_digest ? { lookup: true } : {}),
    ...(note ? { note: preview(note) } : {}) };
}
