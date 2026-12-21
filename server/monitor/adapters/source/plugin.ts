// D9 (review P2-5): the http_poll way of reading a source plugin (plugin://<id>). It is built in code; a plugin only
// names it and fills in its endpoints, fields and key names, so adding a source needs no code change. Page only when the owner authorized a cursor parameter
// on the same endpoint (the manifest's first GET endpoint, its params, the owner's key as a bearer), then answered like the fixture
// adapter. Nothing is written to the source.
import { createHash } from "node:crypto";
import type { StoreTransaction } from "../../store/types.ts";
import type { SourceEventRecord } from "./contract.ts";
import { canonicalJson } from "./fixture.ts";
import { SOURCE_MAX_RECORDS, SourceAdapterError, normalizeSourceTime, type JsonRecord } from "./contract.ts";
import { LocalSnapshotAdapter } from "./local.ts";
import { readSource, type Manifest, type PluginFetch } from "../../plugins.ts";

export const PLUGIN_SCHEME = "plugin://";
export const isPluginSourceRef = (ref: unknown): boolean => typeof ref === "string" && /^plugin:\/\/[a-z][a-z0-9_-]{1,39}$/.test(ref);

export interface PluginSourceOptions {
  sourceId: string; sourceRef: string; scope: JsonRecord; freshnessSeconds: number | null;
  plugin: { manifest: Manifest; keys: Record<string, string>; fetch?: PluginFetch };
}

const at = (o: unknown, path: string | undefined): unknown =>
  !path ? undefined : path.split(".").reduce<unknown>((v, k) => v && typeof v === "object" && !Array.isArray(v) ? (v as JsonRecord)[k] : undefined, o);

/** One record of the plugin's list in the fixture record shape. */
export function pluginRecord(m: Manifest, r: JsonRecord): JsonRecord {
  const id = at(r, m.provides.idField);
  const ref = typeof id === "string" || typeof id === "number" ? String(id).slice(0, 500) : createHash("sha256").update(canonicalJson(r)).digest("hex").slice(0, 40);
  const when = at(r, m.provides.timeField);
  const happenedAt = typeof when === "string" ? normalizeSourceTime(when)?.toISOString() ?? null : null;
  return { sourceEventId: `${m.id}-${createHash("sha256").update(ref).digest("hex").slice(0, Math.min(40, 79 - m.id.length))}`, objectType: m.provides.objects![0]!, objectRef: ref,
    ...(happenedAt ? { happenedAt } : {}), payload: r };
}

// Reject only the bad record before jsonb would roll back a whole page.
// In Unicode mode the surrogate range matches unpaired code units only.
function storable(value: unknown, depth = 0): boolean {
  if (depth > 100) return false;
  if (typeof value === "string") return !/[\u0000\ud800-\udfff]/u.test(value);
  if (typeof value === "number") return Number.isFinite(value);
  if (!value || typeof value !== "object") return true;
  return Object.entries(value).every(([k, v]) => storable(k) && storable(v, depth + 1));
}

export class PluginHttpSourceAdapter extends LocalSnapshotAdapter {
  private readonly plugin: PluginSourceOptions["plugin"];
  constructor(options: PluginSourceOptions) {
    super({ sourceId: options.sourceId, sourceRef: options.sourceRef, scope: options.scope, freshnessSeconds: options.freshnessSeconds });
    this.plugin = options.plugin;
  }
  incomplete = "";
  sourcePages = 0;
  protected async load() {
    const read = await readSource(this.plugin.manifest, this.plugin.keys, this.plugin.fetch, SOURCE_MAX_RECORDS);
    if (!read.ok) {
      const denied = read.failure ? read.failure.kind==="access_denied" && !read.githubRestricted : /钥匙|401|403/.test(read.reason);
      throw new SourceAdapterError(denied ? "SOURCE_CREDENTIAL_INVALID" : "SOURCE_UNAVAILABLE", read.reason, read.failure);
    }
    this.sourcePages = read.pages ?? 1;
    const m = this.plugin.manifest;
    const records = read.sample.filter(r => {
      const id = at(r, m.provides.idField);
      if (m.adapter === "http_poll" && m.provides.mode !== "event" && m.provides.idField && Object.hasOwn(r, "transition")) return false;
      return Object.keys(r).length > 0 && storable(r) && (!m.provides.idField || (typeof id === "string" && !!id.trim() && id.length <= 500)
        || (typeof id === "number" && Number.isSafeInteger(id)));
    }).map(r => pluginRecord(m, r));
    this.incomplete = [read.incomplete, records.length < read.sample.length ? "记录为空、格式或编号无效，或使用了保留字段" : ""].filter(Boolean).join("，");
    return { records, observedAt: read.observedAt ?? new Date().toISOString(), freshnessSeconds: this.options.freshnessSeconds };
  }
}

// Version fields are monotone integer counters or zoned timestamps. Never order opaque strings lexically.
function version(payload: JsonRecord, path: string): bigint | null {
  const value = at(payload, path);
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value !== "string") return null;
  if (/^\d{1,30}$/.test(value)) return BigInt(value);
  const time = normalizeSourceTime(value);
  return time ? BigInt(time.getTime()) : null;
}

/** Called under the capability generation fence, in the insert + enqueue transaction.
 * Legacy polls supply the first baseline. Strip the server's prior transition to keep history linear. */
export async function nextSnapshot(tx: StoreTransaction, source: string, event: SourceEventRecord, versionField?: string, watchVersion?:string) {
  const last = (await tx.query<{ seq: string | null; payload: JsonRecord; reset:boolean }>(
    `SELECT snapshot_sequence AS seq,payload, ($6::uuid IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM collector_versions old JOIN collector_versions current
        ON current.organization_id=$1 AND current.project_id=$2 AND current.collector_id=old.collector_id AND current.id=$6
      WHERE old.id=source_events.collector_version_id AND old.organization_id=$1 AND old.project_id=$2
        AND NOT EXISTS (SELECT 1 FROM collector_versions v WHERE v.organization_id=$1 AND v.project_id=$2
          AND v.collector_id=old.collector_id AND v.version BETWEEN old.version AND current.version
          AND v.definition->>'capabilityId' IS DISTINCT FROM $3)
    )) AS reset FROM source_events
      WHERE organization_id=$1 AND project_id=$2 AND source_id=$3 AND object_ref=$4 AND collector_version_id IS NOT NULL
        AND (snapshot_sequence IS NOT NULL OR source_event_id=$5)
      ORDER BY snapshot_sequence DESC NULLS LAST LIMIT 1`,
    [tx.scope.organizationId, tx.scope.projectId, source, event.objectRef, event.sourceEventId,watchVersion ?? null])).rows[0];
  const current = { ...event.payload, objectType: event.objectType };
  // A return to an earlier branch keeps its monotone sequence but starts a
  // new comparison window. A cadence-only change keeps the previous commit.
  const previous = last?.reset ? {} : { ...last?.payload };
  delete previous.transition;
  if (versionField) {
    const v = version(current, versionField), old = version(previous, versionField);
    if (v === null || (old !== null && v < old)) return "invalid";
    if (old === v) return canonicalJson(current) === canonicalJson(previous) ? null : "invalid";
  } else if (last && !last.reset && canonicalJson(current) === canonicalJson(previous)) return null;
  const sequence = last ? Number(last.seq ?? 1) + 1 : 1;
  const key = JSON.stringify([event.objectRef, sequence]);
  return {
    snapshotSequence: sequence,
    sourceEventId: "snap-" + createHash("sha256").update(key).digest("hex"),
    payload: { ...current, transition: { hasPrevious: !!last && !last.reset, previous, sequence } },
  };
}
