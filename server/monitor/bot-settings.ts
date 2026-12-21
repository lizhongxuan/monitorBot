import { createHash, randomUUID } from "node:crypto";
import type { BotConfig, BotEdit, BotOptions, UpkeepRun } from "../../web/monitor/src/bot-config-contract.ts";
import { botDocuments } from "../../web/monitor/src/bot-identity.ts";
import type { StoreTransaction } from "./store/types.ts";

const scope = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const conflict = (message: string): never => {
  throw Object.assign(new Error(message), { statusCode: 409 });
};
const defaults: BotOptions = { revision: 0, upkeep: true, frequency: "night", idleDays: 5, voice: "", identity: "" };
const columns = 'revision,upkeep,frequency,idle_days AS "idleDays",voice,identity_doc AS identity';
type StoredOptions = Omit<BotOptions, "identity"> & {identity: string | null};
const receipt = `request_id AS id,finished_at AS at,action='manual' AS manual,checked,missing,
  jsonb_array_length(changes)::int AS changed,failed,reverted,skipped`;

export async function readBotOptions(tx: StoreTransaction) {
  const row = (await tx.query<StoredOptions>(`SELECT ${columns} FROM monitor_bot_settings WHERE ${scope}`, owner(tx))).rows[0];
  return row ? botDocuments(row) : defaults;
}

// Identity can only be changed in the owner's dedicated editor.
export type BotPatch = Partial<Omit<BotOptions, "revision" | "identity">>;
export function validBotPatch(value: unknown): value is BotPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.every(([k, v]) => {
      switch (k) {
        case "upkeep":
          return typeof v === "boolean";
        case "frequency":
          return v === "week" || v === "night";
        case "idleDays":
          return [0, 3, 5, 7, 14].includes(v as number);
        case "voice":
          return typeof v === "string" && v.length <= 300 && !v.includes("\0") && v.trim() === v;
        default:
          return false;
      }
    })
  );
}

// Reversing a chat edit changes only the fields it touched. A later edit wins.
export function matchesBotPatch(o: BotOptions, patch: unknown) {
  return validBotPatch(patch) && Object.entries(patch).every(([k, v]) => o[k as keyof BotOptions] === v);
}
export async function restoreBotPatch(tx: StoreTransaction, expected: unknown, patch: unknown) {
  const current = await lockBotOptions(tx);
  if (
    !validBotPatch(patch) ||
    !validBotPatch(expected) ||
    Object.keys(patch).sort().join() !== Object.keys(expected).sort().join() ||
    !matchesBotPatch(current, expected)
  )
    return conflict("设置后来又改过，已保留最新值。");
  await editBotConfig(tx, { action: "save", revision: current.revision, requestId: randomUUID(), patch });
}

export async function readBotConfig(tx: StoreTransaction, personal: boolean): Promise<BotConfig> {
  const keys = owner(tx);
  const options = await readBotOptions(tx);
  const query = `SELECT ${receipt} FROM monitor_bot_settings_log WHERE ${scope} AND action IN ('manual','scheduled')`;
  const runs = (await tx.query<UpkeepRun>(query + " ORDER BY finished_at DESC LIMIT 10", keys)).rows;
  const lastSuccess =
    runs.find((r) => !r.failed) ??
    (runs.length === 10
      ? (await tx.query<UpkeepRun>(query + " AND NOT failed ORDER BY finished_at DESC LIMIT 1", keys)).rows[0]
      : null) ??
    null;
  return { options, personal, runs, lastSuccess };
}

// Use calendar arithmetic on the host (including DST). Only the latest elapsed slot is eligible.
export function upkeepSlot(now: Date, frequency: BotOptions["frequency"]): Date {
  const at = new Date(now);
  at.setHours(3, 0, 0, 0);
  if (at > now) at.setDate(at.getDate() - 1);
  if (frequency === "week") at.setDate(at.getDate() - ((at.getDay() + 6) % 7));
  return at;
}

// Count unique source references once. Each preference keeps its own versioned marker, never a copy of the message.
async function reconcile(tx: StoreTransaction, id: string) {
  return (
    await tx.query<{ checked: number; missing: number; changes: { id: string; previous: boolean }[] }>(
      `
    WITH items AS MATERIALIZED (
      SELECT id,chat_id,turn_id,missing_source FROM monitor_preferences WHERE ${scope} AND status='active' ORDER BY id FOR UPDATE
    ), refs AS MATERIALIZED (
      SELECT r.*,NOT EXISTS (SELECT 1 FROM monitor_chat_turns t WHERE ${scope}
        AND t.chat_id=r.chat_id AND t.id=r.turn_id AND t.forgotten_at IS NULL) AS missing
      FROM (SELECT DISTINCT chat_id,turn_id FROM items WHERE chat_id IS NOT NULL OR turn_id IS NOT NULL) r
    ), checked AS MATERIALIZED (
      SELECT i.id,i.missing_source AS previous,coalesce(r.missing,false) AS missing FROM items i
      LEFT JOIN refs r ON r.chat_id IS NOT DISTINCT FROM i.chat_id AND r.turn_id IS NOT DISTINCT FROM i.turn_id
    ), changed AS (
      UPDATE monitor_preferences p SET missing_source=c.missing,source_run=$4 FROM checked c
        WHERE p.id=c.id AND p.organization_id=$1 AND p.project_id=$2 AND p.user_id=$3 AND c.previous<>c.missing
        RETURNING p.id,c.previous
    )
    SELECT count(*)::int AS checked,count(*) FILTER (WHERE missing)::int AS missing,
      coalesce((SELECT jsonb_agg(changed) FROM changed),'[]') AS changes FROM checked`,
      [...owner(tx), id],
    )
  ).rows[0]!;
}

type Locked = BotOptions & { since_at: Date | null };
export async function lockBotOptions(tx: StoreTransaction) {
  await tx.query(
    `INSERT INTO monitor_bot_settings (organization_id,project_id,user_id) VALUES ($1,$2,$3)
    ON CONFLICT DO NOTHING`,
    owner(tx),
  );
  return botDocuments((
    await tx.query<StoredOptions & {since_at: Date | null}>(`SELECT ${columns},since_at FROM monitor_bot_settings WHERE ${scope} FOR UPDATE`, owner(tx))
  ).rows[0]!);
}

async function maintain(tx: StoreTransaction, now: Date, id: string, digest: string, config: Locked, manual: boolean) {
  const keys = owner(tx),
    slot = upkeepSlot(now, config.frequency);
  if (!manual && (!config.upkeep || (config.since_at && config.since_at > slot))) return;
  const last = (
    await tx.query<{ finished_at: Date; slot_at: Date; failed: boolean }>(
      `SELECT finished_at,slot_at,failed FROM monitor_bot_settings_log
    WHERE ${scope} AND action IN ('manual','scheduled') ORDER BY finished_at DESC LIMIT 1`,
      keys,
    )
  ).rows[0];
  if (!manual && last && last.slot_at >= slot) return;
  const joined = last && !last.failed && last.slot_at >= slot && last.finished_at.getTime() >= now.getTime() - 2000;
  let result,
    failed = false;
  if (!joined) {
    await tx.query("SAVEPOINT bot_maintenance");
    try {
      result = await reconcile(tx, id);
    } catch {
      await tx.query("ROLLBACK TO SAVEPOINT bot_maintenance");
      failed = true;
    }
    await tx.query("RELEASE SAVEPOINT bot_maintenance");
  }
  await tx.query(
    `INSERT INTO monitor_bot_settings_log
    (organization_id,project_id,user_id,request_id,digest,action,slot_at,checked,missing,changes,failed)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      ...keys,
      id,
      digest,
      joined ? "joined" : manual ? "manual" : "scheduled",
      slot,
      result?.checked ?? 0,
      result?.missing ?? 0,
      JSON.stringify(result?.changes ?? []),
      failed,
    ],
  );
}

export async function scheduledUpkeep(tx: StoreTransaction, now: Date) {
  // The sweep runs every few seconds. Only contend for the owner's write lock when a slot is due.
  const row = (
    await tx.query<{ upkeep: boolean; frequency: BotOptions["frequency"]; since_at: Date | null; slot: Date | null }>(
      `
    SELECT upkeep,frequency,since_at,(SELECT slot_at FROM monitor_bot_settings_log WHERE ${scope}
      AND action IN ('manual','scheduled') ORDER BY finished_at DESC LIMIT 1) AS slot
    FROM monitor_bot_settings WHERE ${scope}`,
      owner(tx),
    )
  ).rows[0];
  if (row) {
    const due = upkeepSlot(now, row.frequency);
    if (!row.upkeep || (row.since_at && row.since_at > due) || (row.slot && row.slot >= due)) return;
  }
  const current = await lockBotOptions(tx);
  await maintain(tx, now, randomUUID(), "scheduled", current, false);
}

export async function editBotConfig(tx: StoreTransaction, edit: BotEdit, now = new Date()) {
  const keys = owner(tx),
    current = await lockBotOptions(tx);
  const digest = createHash("sha256").update(JSON.stringify(edit)).digest("hex");
  const previous = (
    await tx.query<{ digest: string }>(`SELECT digest FROM monitor_bot_settings_log WHERE ${scope} AND request_id=$4`, [
      ...keys,
      edit.requestId,
    ])
  ).rows[0];
  if (previous) {
    if (previous.digest !== digest) conflict("本次请求内容已改变，请刷新后重试。");
    return;
  }
  if (edit.action === "manual") return maintain(tx, now, edit.requestId, digest, current, true);
  if (edit.action === "save") {
    if (current.revision !== edit.revision) conflict("配置已在别处更新，已保留你的输入。请核对最新设置后再保存。");
    const next = { ...current, ...edit.patch };
    await tx.query(
      `UPDATE monitor_bot_settings SET revision=revision+1,upkeep=$4,frequency=$5,idle_days=$6,voice=$7,identity_doc=$9,
      since_at=CASE WHEN upkeep<>$4 OR frequency<>$5 THEN $8 ELSE since_at END WHERE ${scope}`,
      [...keys, next.upkeep, next.frequency, next.idleDays, next.voice.trim(), now, next.identity.trim()],
    );
  } else {
    const undo = await tx.query(
      `WITH target AS (
        SELECT changes FROM monitor_bot_settings_log WHERE ${scope} AND request_id=$4 AND NOT failed
          AND action IN ('manual','scheduled') AND reverted IS NULL AND jsonb_array_length(changes)>0
      ), restored AS (
        UPDATE monitor_preferences p SET missing_source=x.previous,source_run=NULL
          FROM target, jsonb_to_recordset(target.changes) AS x(id uuid,previous boolean)
          WHERE p.organization_id=$1 AND p.project_id=$2 AND p.user_id=$3 AND p.status='active' AND p.id=x.id AND p.source_run=$4
          RETURNING p.id
      ) UPDATE monitor_bot_settings_log SET reverted=(SELECT count(*) FROM restored),
        skipped=jsonb_array_length(changes)-(SELECT count(*) FROM restored)
        WHERE ${scope} AND request_id=$4 AND EXISTS(SELECT FROM target)`,
      [...keys, edit.runId],
    );
    if (!undo.rowCount) conflict("这次整理没有可撤回的更改，请核对最新记录。");
  }
  await tx.query(
    `INSERT INTO monitor_bot_settings_log (organization_id,project_id,user_id,request_id,digest,action)
    VALUES ($1,$2,$3,$4,$5,$6)`,
    [...keys, edit.requestId, digest, edit.action],
  );
}
