// PA-09: what one registered source can do, and how MonitorBot may use it.
// Every decision here is a fixed rule over stored facts; no model is involved.
import { isLocalSourceRef } from "./adapters/source/local.ts";

export type PushSupport = "RELIABLE" | "BEST_EFFORT" | "NONE";

export interface SourceProfile {
  /** RELIABLE: the source retries until acknowledged. BEST_EFFORT: it may drop events. */
  push: PushSupport;
  /** The source can be read from a saved cursor (incremental query). */
  incrementalQuery: boolean;
  /** How far back the source can still be read; null means unknown. */
  historyRetentionSeconds: number | null;
  /** Source-side request limit; null means unknown. */
  rateLimitPerHour: number | null;
  /** Whose identity reads the source, e.g. "本人账号" or "只读服务账号". */
  identityScope: string;
}

export type DeliveryMode = "SUBSCRIBE" | "POLL" | "UNAVAILABLE";

export interface SourceDelivery {
  mode: DeliveryMode;
  /** User-visible label. An unusable source always reads "未启用". */
  label: string;
  reason: string;
  declared: boolean;
  /** Missed pushes or offline time can be read again from the source. */
  backfill: boolean;
}

export const UNAVAILABLE_LABEL = "未启用";
const PUSH_VALUES: readonly PushSupport[] = ["RELIABLE", "BEST_EFFORT", "NONE"];
const PROFILE_KEYS = ["push", "incrementalQuery", "historyRetentionSeconds", "rateLimitPerHour", "identityScope"];

function positiveIntOrNull(value: unknown, max: number): number | null | undefined {
  if (value === null || value === undefined) return null;
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= max ? value as number : undefined;
}

export function parseSourceProfile(value: unknown): { ok: true; profile: SourceProfile } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "来源能力必须是对象。" };
  const input = value as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !PROFILE_KEYS.includes(key));
  if (unknown.length) return { ok: false, error: `来源能力含未知字段：${unknown.join("、")}。` };
  if (!PUSH_VALUES.includes(input.push as PushSupport)) return { ok: false, error: "push 只能是 RELIABLE、BEST_EFFORT 或 NONE。" };
  if (typeof input.incrementalQuery !== "boolean") return { ok: false, error: "incrementalQuery 必须是布尔值。" };
  const historyRetentionSeconds = positiveIntOrNull(input.historyRetentionSeconds, 10 * 365 * 86_400);
  if (historyRetentionSeconds === undefined) return { ok: false, error: "historyRetentionSeconds 必须是正整数或 null。" };
  const rateLimitPerHour = positiveIntOrNull(input.rateLimitPerHour, 1_000_000);
  if (rateLimitPerHour === undefined) return { ok: false, error: "rateLimitPerHour 必须是正整数或 null。" };
  const identityScope = typeof input.identityScope === "string" ? input.identityScope.trim() : "";
  if (!identityScope || identityScope.length > 200) return { ok: false, error: "请写明读取来源所用的身份范围（200 字以内）。" };
  return {
    ok: true,
    profile: { push: input.push as PushSupport, incrementalQuery: input.incrementalQuery, historyRetentionSeconds, rateLimitPerHour, identityScope },
  };
}

/** Stored profile, or null when it is missing or no longer valid. */
export function storedSourceProfile(value: unknown): SourceProfile | null {
  if (value === null || value === undefined) return null;
  const parsed = parseSourceProfile(value);
  return parsed.ok ? parsed.profile : null;
}

/** A source MonitorBot can read on its own: local synthetic sources, and (R8) a local JSON-lines file or git repository. */
export function hasReadAdapter(sourceRef: unknown): sourceRef is string {
  // D9: a source plugin (plugin://<id>) is read by the built-in http_poll adapter.
  return typeof sourceRef === "string" && (sourceRef.startsWith("fixture://") || isLocalSourceRef(sourceRef) || /^plugin:\/\/[a-z][a-z0-9_-]{1,39}$/.test(sourceRef));
}

export function sourceDelivery(capability: {
  status?: unknown;
  sourceType?: unknown;
  sourceRef?: unknown;
  sourceProfile?: unknown;
}): SourceDelivery {
  const declaredProfile = storedSourceProfile(capability.sourceProfile);
  const declared = declaredProfile !== null;
  const off = (reason: string): SourceDelivery => ({ mode: "UNAVAILABLE", label: UNAVAILABLE_LABEL, reason, declared, backfill: false });
  // The catalog API shows ACTIVE as AVAILABLE; both mean enabled.
  if (capability.status !== "ACTIVE" && capability.status !== "AVAILABLE") return off("来源已停用或不可用。");
  if (capability.sourceType !== "DATA_SOURCE" && capability.sourceType !== "API") return off("这项能力不是数据来源。");
  const reader = hasReadAdapter(capability.sourceRef);
  if (!declaredProfile) {
    // shortcut: undeclared sources keep the pre-PA-09 behaviour (pushes are still
    // accepted); upgrade when every registered source carries a profile.
    return reader
      ? { mode: "POLL", label: "只可查询", reason: "未声明来源能力，按已有读取适配器增量轮询；不能证明推送可靠或历史可补。", declared, backfill: false }
      : off("未声明来源能力，也没有读取适配器。");
  }
  const profile = declaredProfile;
  const queryable = profile.incrementalQuery && reader;
  const backfill = queryable && profile.historyRetentionSeconds !== null;
  if (profile.push === "RELIABLE") {
    return {
      mode: "SUBSCRIBE", label: "可靠推送", declared, backfill,
      reason: backfill ? "来源可靠推送，断线后可按游标补查。" : "来源可靠推送；断线期间无法回查，会显示缺失区间。",
    };
  }
  if (queryable) {
    return {
      mode: "POLL", label: "只可查询", declared, backfill,
      reason: profile.push === "BEST_EFFORT" ? "推送不保证送达，改为按游标增量轮询。" : "来源不推送，按游标增量轮询。",
    };
  }
  if (profile.incrementalQuery && !reader) return off("来源支持查询，但本机还没有它的读取适配器。");
  if (profile.push === "BEST_EFFORT") {
    return { mode: "SUBSCRIBE", label: "推送（不保证送达）", declared, backfill: false, reason: "只能接收推送，丢失的异常无法补查，会显示缺失区间。" };
  }
  return off("来源既不推送也不能查询。");
}

/** Push is refused only when the profile says the source never pushes. */
export function acceptsPush(capability: { sourceProfile?: unknown }): boolean {
  const profile = storedSourceProfile(capability.sourceProfile);
  return profile === null || profile.push !== "NONE";
}

/** Poll is refused when a declared profile says the source cannot be queried. */
export function acceptsPoll(capability: { sourceProfile?: unknown }): boolean {
  const profile = storedSourceProfile(capability.sourceProfile);
  return profile === null || profile.incrementalQuery;
}
