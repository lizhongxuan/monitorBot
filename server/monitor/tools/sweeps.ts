import { sweepLocalCases, sweepLocalDrafts } from "../local-deliveries.ts";
import { randomUUID } from "node:crypto";
import type { MonitorDatabase } from "../store/database.ts";
import type { StoreScope, StoreTransaction } from "../store/types.ts";
import { appendAudit, enqueueJob } from "../store/repositories.ts";
import { expireTemporaryBots } from "./handlers.ts";
import { sweepInvestigations } from "../investigations.ts";
import { dropOldOutputs } from "../../routes/monitor/planner-output.ts";
import { scheduledUpkeep } from "../bot-settings.ts";
import { purgeForgotten } from "../memory/owner-memory.ts";

// The tool line's timed work, run by the worker every few seconds (database only, no model call):
// - design 6.11 / audit P1-9: a rule or collector moni paused is resumed at its deadline and the owner is told;
// - audit P2-6: a tool approval card that expired closes its call and its task, and the owner is told;
// - audit P2-7: an approved call whose run never came back ends its task instead of "正在执行" forever;
// - audit P2-14: a sub-Bot unused for 14 days is marked stale, for 30 days archived (never deleted).

export const STALE_DAYS = 14;
export const ARCHIVE_DAYS = 30;
/** An approved call still STARTED after this long is taken as interrupted (handlers time out in seconds). */
export const APPROVED_RUN_MS = 15 * 60_000;

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const cut = (s: string, n: number) => s.length > n ? s.slice(0, n - 1) + "…" : s;

async function notice(tx: StoreTransaction, key: string, title: string, body: string) {
  await tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,title,body)
    VALUES ($1,$2,$3,$4,'NOTICE',$5,$6,$7) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING`,
    [randomUUID(), ...owner(tx), cut(key, 200), cut(title, 300), cut(body, 2000)]);
}

/** Tool approvals whose call ended without a result (UNKNOWN): their task says so instead of "正在执行". */
export async function closeInterruptedApprovals(tx: StoreTransaction) {
  await tx.query(`UPDATE monitor_tasks t SET status='FAILED',summary='执行到一半服务停了，没能确认这一步有没有做成：先核对现状，要做的话让 moni 重新发起（会再出一张卡）。'
    FROM monitor_tool_calls c WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.outcome='UNKNOWN' AND c.approval_task_id IS NOT NULL
      AND t.organization_id=c.organization_id AND t.project_id=c.project_id AND t.user_id=c.user_id AND t.id=c.approval_task_id AND t.status='RUNNING'`, owner(tx));
}

type Pause = { id: string; config_type: "rule" | "collector"; config_id: string; name: string; reason: string; running_version: number | null; current_version: number };

async function endPauses(tx: StoreTransaction, now: Date) {
  const due = (await tx.query<Pause>(`SELECT id,config_type,config_id,name,reason,running_version,current_version FROM monitor_config_pauses
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND ended_at IS NULL AND paused_until<=$4 ORDER BY paused_until LIMIT 50 FOR UPDATE SKIP LOCKED`,
    [...owner(tx), now])).rows;
  for (const p of due) {
    const table = p.config_type === "rule" ? "rules" : "collectors";
    const what = `${p.config_type === "rule" ? "规则" : "采集器"}「${p.name || p.config_id.slice(0, 8)}」`;
    // shortcut: resuming flips the status back without the route's activation checks; it restores exactly the state
    // the route had checked before the pause, and only when nothing changed since (same running and current version).
    const cur = (await tx.query<{ status: string; current_version: number; running_version: number | null }>(`SELECT status,current_version,running_version FROM ${table}
      WHERE organization_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE`, [tx.scope.organizationId, tx.scope.projectId, p.config_id])).rows[0];
    let end: "expired_resumed" | "expired_kept" | "already_running";
    let body: string;
    if (!cur) { end = "expired_kept"; body = `暂停到期了，但这个${p.config_type === "rule" ? "规则" : "采集器"}已经不在了。`; }
    else if (cur.status !== "PAUSED") { end = "already_running"; body = "暂停到期时它已经不是暂停状态（有人提前恢复或改过），没有再动它。"; }
    else if (cur.current_version !== p.current_version || cur.running_version !== p.running_version || cur.running_version === null) {
      end = "expired_kept";
      body = `暂停到期了，但暂停期间它的版本变了（现在第 ${cur.current_version} 版），为了不悄悄换上没确认的版本，没有自动恢复。请在「监控」页核对后再启用。`;
    } else {
      await tx.query(`UPDATE ${table} SET status='ACTIVE',updated_at=now() WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND status='PAUSED'`,
        [tx.scope.organizationId, tx.scope.projectId, p.config_id]);
      if (p.config_type === "collector") await enqueueJob(tx, { id: randomUUID(), kind: "collector.poll", aggregateType: "collector", aggregateId: p.config_id,
        dedupeKey: `collector.poll:${p.config_id}:${cur.running_version}:pause-end:${p.id}`, payload: { collectorId: p.config_id, collectorVersion: cur.running_version }, priority: 1 });
      end = "expired_resumed";
      body = `暂停到期，已按原样恢复（第 ${cur.running_version} 版）。暂停原因：${p.reason}`;
    }
    await tx.query(`UPDATE monitor_config_pauses SET ended_at=clock_timestamp(),end_reason=$2 WHERE id=$1`, [p.id, end]);
    await appendAudit(tx, { action: `${p.config_type}.pause.ended`, objectType: p.config_type, objectId: p.config_id, outcome: end === "expired_kept" ? "FAILED" : "SUCCEEDED",
      details: { pauseId: p.id, end } });
    await notice(tx, "pause:" + p.id, end === "expired_resumed" ? `${what}暂停到期，已恢复` : `${what}暂停到期，没有自动恢复`, body);
  }
  return due.length;
}

async function expireApprovals(tx: StoreTransaction, now: Date) {
  const rows = (await tx.query<{ id: string; tool: string; approval_task_id: string; title: string }>(`SELECT c.id,c.tool,c.approval_task_id,t.title
    FROM monitor_tool_calls c JOIN monitor_confirmations f ON f.organization_id=c.organization_id AND f.project_id=c.project_id AND f.user_id=c.user_id
      AND f.id=c.confirmation_id
    JOIN monitor_tasks t ON t.organization_id=c.organization_id AND t.project_id=c.project_id AND t.user_id=c.user_id AND t.id=c.approval_task_id
    WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.outcome='NEEDS_APPROVAL' AND f.state='PENDING' AND f.expires_at<=$4
    ORDER BY c.at LIMIT 50 FOR UPDATE OF c SKIP LOCKED`, [...owner(tx), now])).rows;
  for (const r of rows) {
    await tx.query(`UPDATE monitor_tool_calls SET outcome='DENIED',error_code='APPROVAL_EXPIRED',finished_at=clock_timestamp() WHERE id=$1`, [r.id]);
    await tx.query(`UPDATE monitor_confirmations SET state='EXPIRED' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND state='PENDING'
      AND expires_at<=$5`, [...owner(tx), r.approval_task_id, now]);
    await tx.query(`UPDATE monitor_tasks SET status='FAILED',summary='卡片过期了，你没有确认，所以没有执行。要做的话让 moni 重新发起。'
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND status='NEEDS_CONFIRM'`, [...owner(tx), r.approval_task_id]);
    await notice(tx, "approval-expired:" + r.id, cut(r.title.replace(/^(?:待你确认|等你决定)：/, "确认卡过期：") || "确认卡过期", 300),
      "这张确认卡在有效期内没有处理，已过期，没有执行。要做的话告诉 moni，它会重新发起一张卡。");
  }
  // Retest A P1-19: the owner answered the card (approve and settle run in two transactions) but the call never moved
  // on (the process stopped between them, or settling failed): after two minutes it is closed, nothing was executed,
  // the owner is told, and the card no longer holds one of the MAX_OPEN_CARDS places.
  const stuck = (await tx.query<{ id: string; approval_task_id: string; title: string; state: string }>(`SELECT c.id,c.approval_task_id,t.title,f.state
    FROM monitor_tool_calls c JOIN monitor_confirmations f ON f.organization_id=c.organization_id AND f.project_id=c.project_id AND f.user_id=c.user_id
      AND f.id=c.confirmation_id
    JOIN monitor_tasks t ON t.organization_id=c.organization_id AND t.project_id=c.project_id AND t.user_id=c.user_id AND t.id=c.approval_task_id
    WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.outcome='NEEDS_APPROVAL' AND f.state<>'PENDING'
      AND coalesce(f.decided_at,f.created_at)<=$4::timestamptz-interval '2 minutes'
    ORDER BY c.at LIMIT 50 FOR UPDATE OF c SKIP LOCKED`, [...owner(tx), now])).rows;
  for (const r of stuck) {
    await tx.query(`UPDATE monitor_tool_calls SET outcome='DENIED',error_code='APPROVAL_INTERRUPTED',finished_at=clock_timestamp() WHERE id=$1`, [r.id]);
    await tx.query(`UPDATE monitor_tasks SET status='FAILED',summary=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4
      AND status IN ('NEEDS_CONFIRM','RUNNING')`, [...owner(tx), r.approval_task_id,
      r.state === "APPROVED" ? "你同意了，但服务没能接着执行（中途停了），所以没有执行。要做的话让 moni 重新发起。" : "这张卡已经失效，没有执行。要做的话让 moni 重新发起。"]);
    await notice(tx, "approval-interrupted:" + r.id, cut(r.title.replace(/^(?:待你确认|等你决定)：/, "没有执行：") || "确认后没有执行", 300),
      "你处理了这张确认卡，但服务没能接着执行，所以什么都没做。要做的话告诉 moni，它会重新发起一张卡。");
  }
  // Audit P2-7: an approved call that never came back.
  await tx.query(`UPDATE monitor_tool_calls SET outcome='UNKNOWN',error_code='INTERRUPTED',finished_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND outcome='STARTED' AND approval_task_id IS NOT NULL
      AND at<$4::timestamptz-make_interval(secs=>$5::double precision/1000)`, [...owner(tx), now, APPROVED_RUN_MS]);
  await closeInterruptedApprovals(tx);
  return rows.length;
}

async function ageBots(tx: StoreTransaction, now: Date) {
  const set = async (state: "stale" | "archived", days: number, reason: string) => (await tx.query(`INSERT INTO monitor_asset_states
      (organization_id,project_id,user_id,asset_type,asset_id,state,reason)
    SELECT b.organization_id,b.project_id,b.user_id,'bot',b.id::text,$5,$6 FROM monitor_managed_bots b
      LEFT JOIN monitor_asset_states s ON s.organization_id=b.organization_id AND s.project_id=b.project_id AND s.user_id=b.user_id
        AND s.asset_type='bot' AND s.asset_id=b.id::text
    WHERE b.organization_id=$1 AND b.project_id=$2 AND b.user_id=$3 AND b.status='ACTIVE'
      AND b.last_used_at<$4::timestamptz-make_interval(days=>$7)
      AND (s.state IS NULL OR (s.state<>'archived' AND s.state<>$5 AND s.changed_at<$4::timestamptz-make_interval(days=>$7)))
      AND NOT EXISTS (SELECT 1 FROM monitor_tasks t WHERE t.organization_id=b.organization_id AND t.project_id=b.project_id AND t.user_id=b.user_id
        AND t.managed_bot_id=b.id::text AND t.status NOT IN ('DONE','FAILED','CANCELLED'))
    ON CONFLICT (organization_id,project_id,user_id,asset_type,asset_id) DO UPDATE SET state=EXCLUDED.state,reason=EXCLUDED.reason,changed_at=clock_timestamp()`,
    [...owner(tx), now, state, reason, days])).rowCount ?? 0;
  // Archive first: a Bot unused for 30 days goes straight to archived, never through stale on the same pass.
  const archived = await set("archived", ARCHIVE_DAYS, `${ARCHIVE_DAYS} 天没用，自动归档（没有删除，asset_archive restore 可恢复）`);
  const stale = await set("stale", STALE_DAYS, `${STALE_DAYS} 天没用，标为可能过期`);
  if (archived) await appendAudit(tx, { action: "asset.auto_archived", objectType: "bot", objectId: "managed", outcome: "SUCCEEDED", details: { archived, stale } });
  return { archived, stale };
}

/**
 * Design 10.4: rules and collectors age by last_used_at (a rule judged an event, a collector collected).
 * 14 days unused: stale and one reminder; 30 days: archived (never deleted, never paused: asset_archive
 * restore:true brings it back) and one reminder. Used again after that: back to active by itself.
 * Retest P2-N5: only an ACTIVE config ages. A DRAFT awaiting review never judges or collects (its last_used_at
 * sits at creation), and a PAUSED/RETIRED one is held on purpose, so neither should be called "unused".
 */
async function ageConfigs(tx: StoreTransaction, now: Date) {
  const out = { archived: 0, stale: 0 };
  for (const [type, table, word] of [["rule", "rules", "规则"], ["collector", "collectors", "采集器"]] as const) {
    // An automatic mark is taken back once the asset is used again (a manual archive stays).
    await tx.query(`UPDATE monitor_asset_states s SET state='active',reason='又用上了，自动恢复',changed_at=clock_timestamp() FROM ${table} c
      WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND s.asset_type=$4 AND s.asset_id=c.id::text
        AND c.organization_id=s.organization_id AND c.project_id=s.project_id AND s.state IN ('stale','archived') AND s.reason LIKE '%天没用%'
        AND c.last_used_at>s.changed_at`, [...owner(tx), type]);
    for (const [state, days] of [["archived", ARCHIVE_DAYS], ["stale", STALE_DAYS]] as const) {
      const rows = (await tx.query<{ id: string; name: string }>(`INSERT INTO monitor_asset_states (organization_id,project_id,user_id,asset_type,asset_id,state,reason)
        SELECT $1,$2,$3,$4,c.id::text,$5,$6 FROM ${table} c
          LEFT JOIN monitor_asset_states s ON s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND s.asset_type=$4 AND s.asset_id=c.id::text
        WHERE c.organization_id=$1 AND c.project_id=$2 AND c.status='ACTIVE' AND c.last_used_at<$7::timestamptz-make_interval(days=>$8)
          AND (s.state IS NULL OR s.state='active' OR (s.state='stale' AND $5='archived' AND s.reason LIKE '%天没用%'))
        ON CONFLICT (organization_id,project_id,user_id,asset_type,asset_id) DO UPDATE SET state=EXCLUDED.state,reason=EXCLUDED.reason,changed_at=clock_timestamp()
        RETURNING asset_id AS id, (SELECT name FROM ${table} WHERE id::text=asset_id) AS name`,
        [...owner(tx), type, state, `${days} 天没用，${state === "archived" ? "自动归档（没有删除，可恢复）" : "标为可能过期"}`, now, days])).rows;
      for (const r of rows) await notice(tx, `asset-${state}:${type}:${r.id}:${now.toISOString().slice(0, 10)}`,
        `${word}「${r.name ?? r.id.slice(0, 8)}」${days} 天没用，${state === "archived" ? "已自动归档" : "可能过期"}`,
        state === "archived" ? `没有删除、也没有停：检索里不再默认出现。要留着就告诉 moni「恢复${word}${r.name ?? ""}」（asset_archive restore）。`
          : `再过 ${ARCHIVE_DAYS - STALE_DAYS} 天还没用就自动归档。还要用就不用管；不要了可以让 moni 停用它。`);
      out[state] += rows.length;
    }
  }
  return out;
}

/** One pass for every active member of a project. */
export async function toolSweep(database: MonitorDatabase, projectScope: StoreScope, { learning, now = new Date() }: { learning: boolean; now?: Date }) {
  const members = (await database.transaction(projectScope, tx => tx.query<{ userId: string }>(`SELECT user_id AS "userId" FROM project_memberships
    WHERE organization_id=$1 AND project_id=$2 AND status='ACTIVE' ORDER BY user_id`, [projectScope.organizationId, projectScope.projectId]))).rows;
  const out = { pauses: 0, approvals: 0, archived: 0, stale: 0, expired: 0, investigated: 0, fellBack: 0, purged: 0 };
  for (const { userId } of members) {
    // Independent transaction: maintenance must not delay expiry or roll back alert decisions.
    await database.transaction({ ...projectScope, userId }, tx => sweepLocalCases(tx, now))
      .catch(() => process.stderr.write("local comparison unavailable; retrying on next sweep\n"));
    await database.transaction({ ...projectScope, userId }, tx => sweepLocalDrafts(tx, new Date()))
      .catch(() => process.stderr.write("local draft unavailable; retrying on next sweep\n"));
    await database.transaction({ ...projectScope, userId }, tx => scheduledUpkeep(tx, now))
      .catch(() => process.stderr.write("memory upkeep unavailable; retrying on next sweep\n"));
    await database.transaction({ ...projectScope, userId }, async tx => {
      out.pauses += await endPauses(tx, now);
      // Memory line L1 (§5.2): what the owner had moni forget is deleted after 7 days.
      out.purged += await purgeForgotten(tx, now);
      // Also expire planner outputs in chats the member never reopens.
      await dropOldOutputs(tx);
      out.approvals += await expireApprovals(tx, now);
      out.expired += await expireTemporaryBots(tx, now, learning);
      const inv = await sweepInvestigations(tx, now);
      out.investigated += inv.decided;
      out.fellBack += inv.fellBack;
      for (const aged of [await ageBots(tx, now), await ageConfigs(tx, now)]) {
        out.archived += aged.archived;
        out.stale += aged.stale;
      }
    });
  }
  return out;
}
