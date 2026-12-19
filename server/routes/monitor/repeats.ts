// Flywheel S8 (design D14 "结果只交付一次"): the same hand-over said again, and 「这个再做一份」. Shared by the scripted
// main session (chat.ts) and the routed one (concurrent-messages.ts), which call these the same way.
import type { StoreTransaction } from "../../monitor/store/types.ts";

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];

/**
 * What the owner's words were, without spaces and the closing 。！？ (or ASCII . ! ?), so 「帮我做个五子棋。」 and
 * 「帮我做个五子棋」 match. R3 review P1-1: every other mark is part of the meaning (+08:00 / -08:00, -5 / 5, 1.5 / 15,
 * A>B / AB). R3b P3-1: spaces between two digits stay as one ("1 5" is not "15").
 */
export const sameWords = (s: string) => s.trim().replace(/\s+/gu, (gap, at: number, all: string) =>
  /\d/.test(all[at - 1] ?? "") && /\d/.test(all[at + gap.length] ?? "") ? " " : "")
  .replace(/[。！？.!?]+$/u, "").toLowerCase();
const POINTS_BACK = /它|他们|它们|这个|那个|这张|那张|这份|那份|这些|那些|上面|刚才|前面|之前|同样|一样的/;
const OPEN_STATUSES = ["QUEUED", "RUNNING", "CHECKING", "NEEDS_CONFIRM", "PAUSING", "PAUSED", "UNKNOWN"];
/**
 * Test case D14: an open task (not finished, failed or cancelled) whose first requirement is these same words, or
 * (flywheel S8, design D14 "结果只交付一次") one done in the last 24 hours. An open one wins over a done one.
 * shortcut: exact words only; a reworded repeat goes to the main Bot, whose prompt checks task_progress first.
 * shortcut: done ones count for 24 hours, so the same words on another day (a daily ask) are new; widen if owners repeat later.
 */
export async function openTwin(tx: StoreTransaction, said: string): Promise<{ id: string; title: string; status: string } | undefined> {
  // Real base: 「把它导出成 csv 文件」 said again about another table matched the first one. Words that point back at
  // the conversation (它、这个、刚才…) mean something new each time, so they are never a repeat.
  if (POINTS_BACK.test(said)) return;
  const want = sameWords(said);
  if (!want) return;
  const rows = (await tx.query<{ id: string; title: string; status: string; spec: string }>(`SELECT t.id,t.title,t.status,r.spec FROM monitor_tasks t
      JOIN monitor_task_revisions r ON r.organization_id=t.organization_id AND r.project_id=t.project_id AND r.user_id=t.user_id
        AND r.task_id=t.id AND r.revision=1
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.kind='task' AND t.native_run->>'mainTurn' IS NULL
      AND (t.status = ANY($4) OR (t.status='DONE' AND t.updated_at > clock_timestamp() - interval '24 hours'))
    ORDER BY (t.status='DONE'), t.created_at DESC LIMIT 50`, [...owner(tx), OPEN_STATUSES])).rows;
  return rows.find(r => sameWords(/^用户在主会话里最后说：「([\s\S]*?)」\n/.exec(r.spec)?.[1] ?? r.spec) === want);
}
export const twinAnswer = (twin: { title: string; status: string }) => twin.status === "PAUSED"
  ? `「${twin.title}」之前交给我了，现在暂停着。说「继续」就接着做，已有的不用重做。`
  : twin.status === "DONE" ? `「${twin.title}」已经做好了，结果在上面。要重新做一份，就说「再做一份」。`
  : `「${twin.title}」已经在做了，做好告诉你。`;

/** Flywheel S8 (design D14 "用户明确要求再做一份时允许新建"): the owner asks, in so many words, for the last result again. */
export const REDO = /^(?:这个|这件|这份|那个|那件|那份|刚才那个|上面那个|刚才的|上面的)?(?:再做|重做|重新做|再来)(?:一份|一遍|一次|一个)?[。！!.]?$/u;
/** Probe Pb (r24d, r24f): 再做一份 inside a longer sentence, which goes to the planner: still another result, not an edit. */
export const NEW_COPY = /(?:再|另|另外|重新)(?:做|出|来)一份/u;
/**
 * The newest task of this session that is done, its latest requirement, and the open task (if any) that already has
 * that same requirement. shortcut: 「这个」 is the newest done task; a request naming another one goes to the main Bot.
 * A main-session lookup's receipt (release 0c82440, native_run.mainTurn) is not a hand-over: neither a repeat nor a copy.
 */
export async function redoTarget(tx: StoreTransaction, chatId: string) {
  const done = (await tx.query<{ id: string; title: string; revision: number; spec: string }>(`SELECT t.id,t.title,t.revision,r.spec FROM monitor_tasks t
      JOIN monitor_task_revisions r ON r.organization_id=t.organization_id AND r.project_id=t.project_id AND r.user_id=t.user_id
        AND r.task_id=t.id AND r.revision=t.revision
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.kind='task' AND t.parent_chat_id=$4 AND t.status='DONE'
      AND t.native_run->>'mainTurn' IS NULL
    ORDER BY t.updated_at DESC, t.created_at DESC LIMIT 1`, [...owner(tx), chatId])).rows[0];
  if (!done) return;
  const open = (await tx.query<{ title: string; status: string }>(`SELECT t.title,t.status FROM monitor_tasks t
      JOIN monitor_task_revisions r ON r.organization_id=t.organization_id AND r.project_id=t.project_id AND r.user_id=t.user_id
        AND r.task_id=t.id AND r.revision=t.revision
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.kind='task' AND t.status = ANY($4) AND r.spec=$5
    ORDER BY t.created_at DESC LIMIT 1`, [...owner(tx), OPEN_STATUSES, done.spec])).rows[0];
  return { done, open };
}
