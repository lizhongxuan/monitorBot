// 飞轮 design 3.3 「学习」: 同一问题首次适用时再犯的独立新任务 / 能检查该问题的新任务. Pure, like outcome.ts.
// A lesson is a capability's check item that failed in a committed acceptance (B · monitor_lesson_hits); it is
// learned at its first hit, and that task is its source (excluded). Every later task of the capability whose first
// committed acceptance judged that item is one applicable new task; it recurred when that first draft failed the item
// again (a later fix still counts as recurring). What the task's first attempt was sent (R2b · monitor_context_deliveries)
// is reported beside it, never mixed in: complete, unclear (only inherited, or no answer from the executor), not
// carried, or unknown (no delivery row). Tasks with no acceptance yet are 缺测; a task the lesson was sent to that
// cannot check its item is 用错范围.
import { ratio, type Ratio } from "./outcome.ts";

export interface LearningFacts {
  asOf: Date;
  tasks: { id: string; createdAt: Date }[];
  lessonHits: { recordId: string; capability: string; checkKey: string; taskId: string; at: Date }[];
  capabilities: { taskId: string; capability: string }[];
  firstDrafts: { taskId: string; revision: number; attempt: number; at: Date; items: Record<string, boolean> }[];
  deliveries: { taskId: string; revision: number; attempt: number; carry: string; receipt: string; at: Date; lessons: { id: string }[] }[];
}

/**
 * No 截断 column: lessons.ts fitTemplates sends a lesson line whole or not at all (its manifest's clipped is the literal
 * false), so a clipped delivery cannot exist. A line that does not fit is left out (manifest.skipped) and counts here as
 * 没带上. Design 3.3's 截断 is printed as that fact under the report (LIMITS).
 */
export interface Delivered { complete: number; unclear: number; notCarried: number; unknown: number; ineffective: number }
export interface LearningItem {
  capability: string; checkKey: string; learnedAt: Date; sourceTask: string;
  applicable: number; recurred: number; rate: Ratio;
  delivered: Delivered; untested: number; outOfScope: number; excluded: number;
}
export interface LearningReport { items: LearningItem[]; total: { applicable: number; recurred: number; rate: Ratio } }

const CONFIRMED = new Set(["accepted", "queued"]);

export function learningTally(f: LearningFacts): LearningReport {
  const now = f.asOf.getTime();
  const known = <T>(rows: readonly T[], when: (r: T) => Date) => rows.filter(r => when(r).getTime() <= now);
  const hits = known(f.lessonHits, h => h.at), tasks = known(f.tasks, t => t.createdAt);
  const drafts = new Map(known(f.firstDrafts, d => d.at).map(d => [d.taskId, d]));
  const capOf = new Map(f.capabilities.map(c => [c.taskId, c.capability]));
  const sentOf = new Map<string, LearningFacts["deliveries"]>();
  for (const d of known(f.deliveries, x => x.at)) sentOf.set(d.taskId, [...(sentOf.get(d.taskId) ?? []), d]);

  const lessons = new Map<string, { capability: string; checkKey: string; recordIds: Set<string>; first: LearningFacts["lessonHits"][number] }>();
  for (const h of [...hits].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const key = `${h.capability}\n${h.checkKey}`;
    const l = lessons.get(key);
    if (l) l.recordIds.add(h.recordId);
    else lessons.set(key, { capability: h.capability, checkKey: h.checkKey, recordIds: new Set([h.recordId]), first: h });
  }

  const items: LearningItem[] = [];
  for (const l of lessons.values()) {
    const learned = l.first.at.getTime();
    const delivered: Delivered = { complete: 0, unclear: 0, notCarried: 0, unknown: 0, ineffective: 0 };
    let applicable = 0, recurred = 0, untested = 0, outOfScope = 0, excluded = 0;
    for (const t of tasks) {
      if (capOf.get(t.id) !== l.capability) continue;
      if (t.id === l.first.taskId) { excluded++; continue; }
      if (t.createdAt.getTime() <= learned) continue;
      const draft = drafts.get(t.id);
      // What the attempt of the first draft was sent (the first attempt when nothing was judged yet).
      const sent = (sentOf.get(t.id) ?? []).filter(d => draft ? d.revision === draft.revision && d.attempt === draft.attempt : d.attempt <= 1);
      const carrying = sent.filter(d => d.lessons.some(x => l.recordIds.has(x.id)));
      if (!draft) { untested++; continue; }
      if (!(l.checkKey in draft.items)) { if (carrying.length) outOfScope++; continue; }
      applicable++;
      const didRecur = draft.items[l.checkKey] === false;
      if (didRecur) recurred++;
      if (!sent.length) delivered.unknown++;
      else if (carrying.some(d => d.carry === "new" && CONFIRMED.has(d.receipt))) {
        delivered.complete++;
        if (didRecur) delivered.ineffective++;
      }
      else if (carrying.length) delivered.unclear++;
      else delivered.notCarried++;
    }
    items.push({ capability: l.capability, checkKey: l.checkKey, learnedAt: l.first.at, sourceTask: l.first.taskId, applicable, recurred,
      rate: ratio(recurred, applicable), delivered, untested, outOfScope, excluded });
  }
  items.sort((a, b) => a.capability.localeCompare(b.capability) || a.checkKey.localeCompare(b.checkKey));
  const applicable = items.reduce((n, i) => n + i.applicable, 0), recurred = items.reduce((n, i) => n + i.recurred, 0);
  return { items, total: { applicable, recurred, rate: ratio(recurred, applicable) } };
}
