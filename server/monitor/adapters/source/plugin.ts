// D9 (review P2-5): the http_poll way of reading a source plugin (plugin://<id>). It is built in code; a plugin only
// names it and fills in its endpoints, fields and key names, so adding a source needs no code change. One GET per
// poll (the manifest's first GET endpoint, its params, the owner's key as a bearer), then answered like the fixture
// adapter. Nothing is written to the source.
import { createHash } from "node:crypto";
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

export class PluginHttpSourceAdapter extends LocalSnapshotAdapter {
  private readonly plugin: PluginSourceOptions["plugin"];
  constructor(options: PluginSourceOptions) {
    super({ sourceId: options.sourceId, sourceRef: options.sourceRef, scope: options.scope, freshnessSeconds: options.freshnessSeconds });
    this.plugin = options.plugin;
  }
  incomplete = "";
  protected async load() {
    const read = await readSource(this.plugin.manifest, this.plugin.keys, this.plugin.fetch, SOURCE_MAX_RECORDS);
    if (!read.ok) throw new SourceAdapterError(/钥匙|401|403/.test(read.reason) ? "SOURCE_CREDENTIAL_INVALID" : "SOURCE_UNAVAILABLE", read.reason);
    const m = this.plugin.manifest;
    const records = read.sample.filter(r => {
      const id = at(r, m.provides.idField);
      return Object.keys(r).length > 0 && (!m.provides.idField || (typeof id === "string" && !!id.trim() && id.length <= 500)
        || (typeof id === "number" && Number.isSafeInteger(id)));
    }).map(r => pluginRecord(m, r));
    this.incomplete = [read.incomplete, records.length < read.sample.length ? "记录为空或缺少有效编号" : ""].filter(Boolean).join("，");
    return { records, observedAt: new Date().toISOString(), freshnessSeconds: this.options.freshnessSeconds };
  }
}
