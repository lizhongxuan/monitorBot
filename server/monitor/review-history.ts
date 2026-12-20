import { confirmationTarget, type ConfirmationRequest } from "./authorization.ts";
import { toolLabel } from "../../web/monitor/src/tool-labels.ts";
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
    if (action.card) {
      const { title, context, choices } = action.card;
      const detail = [title && title !== action.title ? action.title : "", context,
        (action.options.length ? action.options : choices)?.join(" / "), action.detail].filter(Boolean).join("\n");
      return { headline: preview(title ?? action.title), ...(detail ? { detail: preview(detail, 2000) } : {}) };
    }
    const detail = action.questions?.map((q, i) => `${i + 1}. ${q.question}`).join("\n") ?? action.detail;
    return { headline: preview(action.title), ...(detail ? { detail: preview(detail, 2000) } : {}) };
  }
  const said = describeAction(action.tool, maskToolText(action.input), "助手");
  const command = /^(?:bash|shell|execute_bash|run_command|terminal)$/i.test(action.tool);
  const detail = command ? rawArgs(maskToolText(action.input)) : said.facts.join("\n");
  return { headline: preview(said.headline.replace(/^助手 /, "助手")), tool: preview(action.tool, 120),
    ...(said.target ? { target: preview(said.target) } : {}), ...(detail ? { detail: preview(detail, 2200) } : {}) };
}

export function reviewDelivery(outcome: string | undefined) {
  if (outcome === "unavailable") return { deliveryIssue: "请求已失效" };
  if (outcome === "unconfirmed") return { deliveryIssue: "未收到回执" };
  return {};
}

export interface ReviewRow {
  presentation?: import("../../web/monitor/src/chat-contract.ts").QuestionCard | null;
  id: string; task_revision: number; action: string; state: string; content_digest: string | null;
  decision: (TaskConfirmationBody & { review?: ReviewContent; outcome?: string; grouped?: true; message?: string; answeredAt?: string }) | null;
  request: ConfirmationRequest | null; expires_at: Date; created_at: Date; decided_at: Date | null; void_reason: string | null;
}

export function reviewedCard(c: ReviewRow, topic: string | undefined,
  explain: TaskConfirmationExplain | null, now: number): TaskReview | undefined {
  const d = c.decision;
  // An expiry, replacement or internal report without an owner decision is not a receipt.
  if (!d || c.state === "PENDING") return;
  const question = c.action === "question" || c.action === "rework.extend";
  const expired = c.state === "EXPIRED" || (c.state === "APPROVED" && c.expires_at.getTime() <= now);
  const note = c.state === "REVOKED" ? c.void_reason || "这次授权已作废" : expired ? "这次授权已过期" : "";
  // A separate grant on a tool task has its own scope, independent of the tool's explanation.
  const tool = c.request?.grant ? null : explain;
  const content: ReviewContent = d.review ?? (c.request ? {
    headline: tool?.what ?? (topic ? `允许这次${topic}吗？` : "操作授权"),
    target: confirmationTarget(c.action, c.request),
    ...(tool ? { detail: [tool.why, tool.impact, tool.rollback].join("\n") } : {}),
  } : {
    headline: question ? "任务提问" : "操作授权",
    detail: question ? "当时的问题原文未记录。" : "当时的操作参数未记录。",
  });
  // Older receipts stored a raw, generated heading. Keep the actual tool and
  // decision intact, and leave custom or authority-specific descriptions alone.
  const label = c.action==="tool.permission" && content.tool && toolLabel(content.tool);
  const headline = label && content.headline===`助手想使用工具「${content.tool}」` ? "助手想"+label : content.headline;
  // The presentation freezes with the decision. Keep the original facts and
  // headline available even when the owner saw a shorter question.
  const card = c.presentation;
  const title = question && !d.grouped ? card?.title ?? headline : headline;
  const detail = [title !== headline ? headline : "", content.detail, card?.context,
    question && !d.grouped && card?.choices?.join(" / ")].filter(Boolean).join("\n");
  const decided = d.answeredAt ? new Date(d.answeredAt) : c.decided_at;
  return { id: c.id, revision: c.task_revision, createdAt: c.created_at.toISOString(), decidedAt: decided?.toISOString() ?? null,
    ...reviewDelivery(d.outcome),
    behavior: d.behavior, ...(question ? { question: true } : {}),
    ...(c.action === "scope.expand" ? { scopeGrant: true } : {}),
    ...(c.action === "tool.permission" && d.behavior === "allow" && d.readKey && d.outcome === "allowed-once" ? { taskRead: true } : {}),
    ...(d.behavior === "answer" && d.message ? { answer: reviewAnswer(d.message, !!d.grouped) } : {}),
    headline: preview(title), ...(content.target ? { target: preview(content.target, c.action === "scope.expand" ? 5000 : 1000) } : {}),
    ...(content.tool ? { tool: preview(content.tool, 120) } : {}), ...(detail ? { detail: preview(detail, 2200) } : {}),
    ...(!d.review && c.action === "tool.permission" && c.content_digest ? { lookup: true } : {}),
    ...(note ? { note: preview(note) } : {}) };
}
