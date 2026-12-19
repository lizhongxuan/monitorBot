// Improvement records shown on the sub-Bot page.
import { request } from "./api";

/**
 * carry (飞轮 P0-02, server lessons.ts LessonView): template = a reviewed check, filled from each new task's own
 * requirement and carried when it fits; over_count = such a check past the first 5; free_text = a note (moni's, or from
 * before the templates), only kept on this page, never carried.
 */
export interface SubBotLesson { id: string; lesson: string; hits: number; carried: boolean; carry: "template" | "over_count" | "free_text";
  source: string | null; lastHitAt: string }
export interface SubBotRecordView { capability: string; lessons: SubBotLesson[]; total: number; invalidated: number; retired: number }

export const subBotRecordApi = {
  get: (botId: string, signal?: AbortSignal) =>
    request<SubBotRecordView>(`/api/monitor/managed-bots/${encodeURIComponent(botId)}/record`, signal ? { signal } : {}),
  invalidate: (lessonId: string) =>
    request<{ invalidated: true }>(`/api/monitor/improvement-records/${encodeURIComponent(lessonId)}/invalidate`, { method: "POST", body: "{}" }),
};

const CARRY_NOTE: Record<SubBotLesson["carry"], string> = { template: "", over_count: "暂不带上（同类检查最多带 5 条）", free_text: "只记下，不带给新任务" };

export function lessonMeta(l: SubBotLesson): string {
  return [`犯过 ${l.hits} 次`, l.source ? `最近一次：${l.source}返工` : "", CARRY_NOTE[l.carry] ?? CARRY_NOTE.free_text].filter(Boolean).join(" · ");
}

export function lessonsHeader(r: SubBotRecordView): string {
  return `审过的检查按新任务的要求带上，最多 5 条 · 共 ${r.total} 条`;
}

export function lessonsFoot(r: SubBotRecordView): string {
  const put = [r.invalidated ? `${r.invalidated} 条已作废` : "", r.retired ? `${r.retired} 条已自动去掉` : ""].filter(Boolean).join("、");
  return "犯得多的在前。换了子 Bot，档案还在。连续 30 个同类活没再犯，会自动去掉。" + (put ? `另有 ${put}，在主会话说「撤回」可以放回来。` : "");
}

/** 定法 12 with the review's change: 作废, not 删除, and it can be put back. */
export const invalidateAsk = (kind: string) =>
  `作废以后，交给它做「${kind}」这类活时不再带上这条。同类活的子 Bot 共用这一份，会一起作废。想放回来，在主会话说「撤回」。`;
