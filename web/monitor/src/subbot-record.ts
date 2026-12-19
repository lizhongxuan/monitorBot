// D6 改进档案 + D7 评价账 on the sub-Bot page: what GET /api/monitor/managed-bots/:id/record answers, and the
// plain words the page shows (kept here, apart from the component, for unit tests).
import { request } from "./api";

/**
 * carry (飞轮 P0-02, server lessons.ts LessonView): template = a reviewed check, filled from each new task's own
 * requirement and carried when it fits; over_count = such a check past the first 5; free_text = a note (moni's, or from
 * before the templates), only kept on this page, never carried.
 */
export interface SubBotLesson { id: string; lesson: string; hits: number; carried: boolean; carry: "template" | "over_count" | "free_text";
  source: string | null; lastHitAt: string }
export interface SubBotScorecard { tasks: number; firstPass: number; reworks: number; lastFailedAt: string | null }
export interface SubBotRecordView { capability: string; scorecard: SubBotScorecard; lessons: SubBotLesson[]; total: number; invalidated: number; retired: number }

export const subBotRecordApi = {
  get: (botId: string, signal?: AbortSignal) =>
    request<SubBotRecordView>(`/api/monitor/managed-bots/${encodeURIComponent(botId)}/record`, signal ? { signal } : {}),
  invalidate: (lessonId: string) =>
    request<{ invalidated: true }>(`/api/monitor/improvement-records/${encodeURIComponent(lessonId)}/invalidate`, { method: "POST", body: "{}" }),
};

const when = (iso: string) => new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
  .format(new Date(iso));

/** The four fixed numbers, no rates (D7). */
export function scorecardCells(s: SubBotScorecard): [string, string][] {
  return [["任务数", `${s.tasks} 个`], ["一次通过", `${s.firstPass} 个`], ["返工次数", `${s.reworks} 次`], ["最近失败", s.lastFailedAt ? when(s.lastFailedAt) : "没有"]];
}

export function scorecardNote(s: SubBotScorecard, main: string): string {
  return "按这类活算：同类活的子 Bot 共用这些数，重建子 Bot 也不清零。" +
    (s.tasks < 20 ? `任务还不到 20 个，这些数只给 ${main} 交活时参考，不用来自动挑子 Bot。` : `这些数只给 ${main} 交活时参考，不用来自动挑子 Bot。`);
}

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
