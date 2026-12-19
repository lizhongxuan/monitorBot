import { randomUUID } from "node:crypto";
import { appendAudit } from "../store/repositories.ts";
import type { StoreTransaction } from "../store/types.ts";
import type { PreferenceBody, PreferencePatch, PreferenceView } from "../../../web/monitor/src/memory-contract.ts";

// PA-08: what the owner said once ("报表用 CSV") applies at once and stays,
// across restarts, until they change or delete it. One value per topic and
// project; saving the same topic again replaces the value (the one before
// is kept in previous_value for D5 撤回).

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };
function clean(raw: unknown, max: number, what: string, optional = false): string {
  if (optional && (raw === undefined || raw === "")) return "";
  const value = typeof raw === "string" ? raw.normalize("NFC").trim() : "";
  if ((!value && !optional) || value.length > max || /[\0]/.test(value) || (max <= 200 && /[\r\n]/.test(value))) fail(400, what + "无效。");
  return value;
}

interface Row { id: string; topic: string; value: string; subject_project: string; source: "settings" | "chat"; created_at: Date; updated_at: Date }
const view = (r: Row): PreferenceView => ({ id: r.id, topic: r.topic, value: r.value, project: r.subject_project, source: r.source,
  createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString() });

export async function listPreferences(tx: StoreTransaction): Promise<{ items: PreferenceView[] }> {
  // Memory line L1 (migration 101): a forgotten row stays 7 days to be put back, and nothing reads it.
  const rows = await tx.query<Row>(`SELECT * FROM monitor_preferences WHERE ${scoped} AND status='active' ORDER BY updated_at DESC,id DESC LIMIT 200`, owner(tx));
  return { items: rows.rows.map(view) };
}

/**
 * The preferences that apply to one business project, for the main Bot to read before answering: the project's own,
 * and the general ones on topics the project has none of (design 4.3: 项目偏好优先于通用偏好, so 「报表：CSV」 does
 * not sit next to 甲's 「报表：Excel」). project '' (none confirmed) gives the general ones only, never another project's.
 */
export async function preferencesFor(tx: StoreTransaction, project = ""): Promise<PreferenceView[]> {
  const rows = await tx.query<Row>(`SELECT * FROM monitor_preferences p WHERE ${scoped} AND p.status='active' AND subject_project IN ('',$4)
      AND NOT (p.subject_project='' AND $4<>'' AND EXISTS (SELECT 1 FROM monitor_preferences o WHERE o.organization_id=p.organization_id
        AND o.project_id=p.project_id AND o.user_id=p.user_id AND o.subject_project=$4 AND o.topic=p.topic AND o.status='active'))
    ORDER BY subject_project DESC,topic LIMIT 200`, [...owner(tx), project]);
  return rows.rows.map(view);
}

export async function savePreference(tx: StoreTransaction, body: PreferenceBody, source: "settings" | "chat" = "settings"):
  Promise<{ preference: PreferenceView; created: boolean }> {
  const topic = clean(body.topic, 100, "偏好名称");
  const value = clean(body.value, 500, "偏好内容");
  const project = clean(body.project, 200, "适用项目", true);
  const row = (await tx.query<Row & { inserted: boolean }>(
    `INSERT INTO monitor_preferences AS p (organization_id,project_id,user_id,id,subject_project,topic,value,source)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (organization_id,project_id,user_id,subject_project,topic) WHERE status='active'
     DO UPDATE SET value=EXCLUDED.value,source=EXCLUDED.source,updated_at=clock_timestamp(),
       previous_value=CASE WHEN p.value IS DISTINCT FROM EXCLUDED.value THEN p.value ELSE p.previous_value END
     RETURNING p.*,(xmax=0) AS inserted`, [...owner(tx), randomUUID(), project, topic, value, source])).rows[0]!;
  await appendAudit(tx, { action: row.inserted ? "memory.preference.created" : "memory.preference.updated", objectType: "preference",
    objectId: row.id, outcome: "SUCCEEDED", details: { topic, project } });
  return { preference: view(row), created: row.inserted };
}

export async function updatePreference(tx: StoreTransaction, id: string, patch: PreferencePatch): Promise<PreferenceView> {
  const current = (await tx.query<Row>(`SELECT * FROM monitor_preferences WHERE ${scoped} AND id=$4 AND status='active' FOR UPDATE`, [...owner(tx), id])).rows[0]
    ?? fail(404, "偏好不存在或已删除。");
  const topic = patch.topic === undefined ? current.topic : clean(patch.topic, 100, "偏好名称");
  const value = patch.value === undefined ? current.value : clean(patch.value, 500, "偏好内容");
  const project = patch.project === undefined ? current.subject_project : clean(patch.project, 200, "适用项目", true);
  const clash = (await tx.query(`SELECT 1 FROM monitor_preferences WHERE ${scoped} AND status='active' AND subject_project=$4 AND topic=$5 AND id<>$6`,
    [...owner(tx), project, topic, id])).rowCount;
  if (clash) fail(409, "同一项目下已有同名偏好。");
  // D5: keep the value before this change so "不对" can put it back.
  const row = (await tx.query<Row>(`UPDATE monitor_preferences SET topic=$5,value=$6,subject_project=$7,updated_at=clock_timestamp(),
      previous_value=CASE WHEN value IS DISTINCT FROM $6 THEN value ELSE previous_value END
    WHERE ${scoped} AND id=$4 RETURNING *`, [...owner(tx), id, topic, value, project])).rows[0]!;
  await appendAudit(tx, { action: "memory.preference.updated", objectType: "preference", objectId: id, outcome: "SUCCEEDED", details: { topic, project } });
  return view(row);
}

export async function deletePreference(tx: StoreTransaction, id: string): Promise<{ deleted: true }> {
  const row = (await tx.query<{ topic: string }>(`DELETE FROM monitor_preferences WHERE ${scoped} AND id=$4 RETURNING topic`, [...owner(tx), id])).rows[0]
    ?? fail(404, "偏好不存在或已删除。");
  await appendAudit(tx, { action: "memory.preference.deleted", objectType: "preference", objectId: id, outcome: "SUCCEEDED", details: { topic: row.topic } });
  return { deleted: true };
}
