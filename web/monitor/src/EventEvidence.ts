import type { EventDetail, EventEvidence } from "./types";

// Only the two summaries produced by connection.ts and connection-recovery.ts
// carry attempt times. Other sources retain their authorized excerpt verbatim.
function connectionAttempt(excerpt: string) {
  const fields = excerpt.split(" · ");
  const [user, at, id, result] = fields;
  if (!user || !at || !id || !result || !/^\d{4}-\d{2}-\d{2}T/.test(at) || !Number.isFinite(Date.parse(at))) return;
  if (fields.length === 6 && /^规则 v\d+$/.test(fields[4]!) && /^采集 v\d+$/.test(fields[5]!)
      && ["成功", "失败", "未知"].includes(result)) {
    return { at, user, result: result === "未知" ? "连接结果未知" : "连接" + result };
  }
  if (fields.length === 4 && ["连接成功", "连接未成功"].includes(result)) return { at, user, result };
}

export function describeEvidence(item: EventEvidence, connection: boolean) {
  const attempt = connection && item.excerpt ? connectionAttempt(item.excerpt) : undefined;
  return {
    id: item.id,
    attempt,
    at: attempt?.at ?? item.observedAt,
    text: attempt ? attempt.user + " · " + attempt.result : item.excerpt?.trim() || "无摘要",
  };
}

export function evidencePreview({ event, verdicts, evidence }: EventDetail) {
  // The API orders verdicts newest first and caps the evidence response at 100.
  // An empty or partially visible verdict must not inherit older observations.
  const latest = verdicts[0];
  const reason = latest?.reason?.trim();
  const ids = latest ? new Set(latest.evidenceIds) : null;
  const matched = ids ? evidence.filter(item => ids.has(item.id)) : evidence;
  const rows = matched.map(item => describeEvidence(item, event.objectType === "connection_attempt"))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return {
    latest,
    reason: reason && reason !== event.title && "模拟连接 · " + reason !== event.title ? reason : undefined,
    rows: rows.slice(0, 3).reverse(),
    total: ids?.size ?? rows.length,
    missing: (ids?.size ?? rows.length) - rows.length,
  };
}

// Keep the full event title for search and for any unrecognised rule format.
export function queueTitle(title: string) {
  const match = /^模拟连接 · (\S+) 在 (\d+) 分钟内连续 (\d+) 次连接失败$/.exec(title);
  return match ? match[1] + " · 连接失败" : title;
}

export function activityRows(detail: EventDetail, canInspect: boolean) {
  const records = detail.verdicts.map((item, index) => ({
    key: "verdict-" + index, at: item.createdAt, kind: "verdict" as const, item,
  }));
  const actions = canInspect ? detail.actions.map(item => ({
    key: "action-" + item.id, at: item.createdAt, kind: "action" as const, item,
  })) : [];
  const notices = canInspect ? detail.notifications.map(item => ({
    key: "notice-" + item.id, at: item.createdAt, kind: "notice" as const, item,
  })) : [];
  const ordered = [...actions, ...records, ...notices].sort((a,b) => Date.parse(b.at) - Date.parse(a.at));
  // Do not hide a change of verdict, rule or an intervening human decision.
  const groups: Array<(typeof ordered)[number] & { repeats: typeof records }> = [];
  for (const row of ordered) {
    const previous = groups.at(-1);
    if (previous?.kind === "verdict" && row.kind === "verdict"
      && previous.item.status === row.item.status && previous.item.reason === row.item.reason
      && previous.item.ruleVersion === row.item.ruleVersion) {
      previous.repeats.push(row);
    } else {
      groups.push({ ...row, repeats: [] });
    }
  }
  return groups;
}
