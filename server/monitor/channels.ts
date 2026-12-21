// D9 通知渠道 (roles plan, red lines 4, 13, 14; 定法 18). A channel plugin (飞书 first) gets a copy of what the
// server's own notice path tells the owner: alerts, 等你决定 cards and one-line notices (D1 告知). 不报 never goes out.
// Only this module writes the outbox and only the server sends it; there is no tool, route or token through which a
// sub-Bot reaches it. In quiet hours a one-line notice is recorded as SKIPPED_QUIET and never sent later (no
// catch-up: that would be a morning digest); alerts and cards are sent at once.
import { reminderInChatSql } from "./incident.ts";
import { createHash, randomUUID } from "node:crypto";
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import { appendAudit } from "./store/repositories.ts";
import { readCredentials, type ChannelAuth } from "./plugins.ts";
import { memberScopes } from "./member-scope.ts";
import { inQuietHours, settingValue } from "./settings.ts";
import { isBlockedByConstraint } from "./owner-constraints.ts";
import { describeAction } from "../../web/monitor/src/action-text.ts";

// alert and decision (等你决定的卡) go out in quiet hours too; notice (一行告知) and result (任务结果, D1 告知档) do not (定法 18).
export type ChannelTier = "alert" | "decision" | "notice" | "result" | "test";
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
/** Roles review P2-1: the channel every told thing notifies on commit (074_roles_gaps.sql); the worker listens on it. */
export const CHANNEL_WAKE = "monitor_channel_wake";

/** Queue one told thing for every active channel of the member. Returns how many rows were written. */
export async function queueChannelSend(tx: StoreTransaction, input: { ref: string; tier: ChannelTier; title: string; body?: string; quiet?: boolean;
  /** Only channels that were on when the thing was told get it (a channel added or started later gets no catch-up). */
  toldAt?: Date | string }): Promise<number> {
  const nonAlert = input.tier === "notice" || input.tier === "result";
  const blocked = nonAlert
    ? (await isBlockedByConstraint(tx, tx.scope, { kind: "no_remind", subject: input.ref, topic: input.title, consumeException: false })).blocked
    : false;
  const skipped = nonAlert && input.quiet;
  const outcome = blocked ? "SKIPPED_STALE" : skipped ? "SKIPPED_QUIET" : "PENDING";
  const detail = blocked
    ? "主人已要求不再提醒，未发送"
    : skipped
      ? "安静时段里的一行告知不发到渠道，事后也不补发"
      : null;
  const r = await tx.query(`INSERT INTO monitor_channel_sends
      (organization_id,project_id,user_id,id,plugin_id,ref,tier,title,body,outcome,detail,activated_at,target_hash)
    SELECT $1,$2,$3,gen_random_uuid(),id,$4,$5,$6,$7,$8,$9,active_since,manifest_hash
    FROM monitor_plugins WHERE ${scoped} AND kind='channel' AND status='ACTIVE'
      AND ($10::timestamptz IS NULL OR active_since <= $10)
    ON CONFLICT (organization_id,project_id,user_id,plugin_id,ref) DO NOTHING`,
    [...owner(tx), input.ref.slice(0, 200), input.tier, input.title.slice(0, 300) || "MonitorBot 提醒", (input.body ?? "").slice(0, 2000),
      outcome, detail, input.toldAt ?? null]);
  return r.rowCount ?? 0;
}

// Roles review P0-2: what reaches a channel. Every place that tells the owner something writes one of these rows;
// the relay copies each new one to the member's channels once (the outbox's unique plugin + ref), with its tier:
// - monitor_reminders: ALERT is an alert; a 细查 the owner must look at (TRIAGE_UNKNOWN / TRIAGE_LIMIT) is a card;
//   RESULT / RECOVERY / STALE are results; any other NOTICE is a one-line notice (its own quiet mark is kept);
// - 等你决定的卡: a task's confirmation, moni's own ask, a missing data source, a monitor draft to review.
// A thing told before the channel was on (active_since) is not sent: no catch-up.
interface Told { ref: string; tier: ChannelTier; title: string; body: string; at: Date; exact_time: string; quiet: boolean | null }

// Rereview P2-N1: what a confirmation card is about, in the server-side request's own words (critical cards).
const REQUEST_LINE: Record<string, string> = { "scope.expand": "扩大权限", "alert.criteria.change": "改告警标准", "alert.recipient.change": "改告警接收人",
  "code.merge": "合并代码", "production.release": "生产发布", "bot.tools.widen": "给子 Bot 加工具" };

/** Rereview P2-N1: the card's one plain line, as the page shows it (TaskConfirmCard), never the internal code. */
export function confirmLine(c: Record<string, unknown>): string {
  const obj = (v: unknown) => v && typeof v === "object" ? v as Record<string, unknown> : undefined;
  const str = (v: unknown) => typeof v === "string" ? v : "";
  const request = obj(c.request), pending = obj(c.pending), explain = obj(c.explain);
  let line: string;
  if (request) {
    const what = str(explain?.what);
    const target = str(request.target);
    line = what || [REQUEST_LINE[str(c.code)] ?? "一步要你同意的操作", target].filter(Boolean).join("：");
  } else if (pending?.kind === "question") {
    line = [str(pending.title), str(pending.detail).split("\n")[0]].filter(Boolean).join("\n");
  } else if (pending?.kind === "permission") {
    const a = describeAction(str(pending.tool), str(pending.input), "子 Bot");
    line = a.target ? `${a.headline}：${a.target}` : a.headline;
  } else line = "有一步要你决定";
  return line + "\n打开 MonitorBot 在任务卡上决定。";
}

// Reuse the live decision predicates at dispatch, including expiry, answer and current draft version.
const toldRows = (window: string) => `
    SELECT 'reminder:' || r.id AS ref, CASE WHEN r.kind='ALERT' THEN 'alert' WHEN r.notice_event IN ('TRIAGE_UNKNOWN','TRIAGE_LIMIT') THEN 'decision'
        WHEN r.kind='NOTICE' THEN 'notice' ELSE 'result' END AS tier, r.title, r.body, r.created_at AS at, CASE WHEN r.kind='NOTICE' THEN r.quiet END AS quiet
      FROM monitor_reminders r WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3 AND r.created_at >= ${window} AND ${reminderInChatSql}
        AND (r.kind='ALERT' OR (r.notice_event IN ('TRIAGE_UNKNOWN','TRIAGE_LIMIT') AND r.read_at IS NULL)
          OR (coalesce(r.notice_event,'') NOT IN ('TRIAGE_UNKNOWN','TRIAGE_LIMIT') AND r.created_at >= now()-interval '1 day'))

    UNION ALL
    SELECT 'confirm:' || c.id, 'decision', left('等你决定：' || coalesce(t.title, '一个任务'), 300),
        jsonb_build_object('code', c.action, 'request', c.request, 'pending', t.native_run->'pending', 'explain', t.native_run->'approval')::text,
        c.created_at, NULL
      FROM monitor_confirmations c LEFT JOIN monitor_tasks t ON t.organization_id=c.organization_id AND t.project_id=c.project_id
        AND t.user_id=c.user_id AND t.id=c.task_id
      WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.state='PENDING' AND c.expires_at > clock_timestamp()
        AND c.created_at >= ${window}
    UNION ALL
    SELECT 'ask:' || a.id, 'decision', left('等你决定：' || a.title, 300), '', a.created_at, NULL
      FROM monitor_setting_asks a WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.status='OPEN'
        AND a.created_at >= ${window}
    UNION ALL
    SELECT 'gap:' || g.id, 'decision', left('等你决定：' || g.title, 300), left(g.reason, 2000), g.created_at, NULL
      FROM gaps g WHERE g.organization_id=$1 AND g.project_id=$2 AND g.status='OPEN' AND g.created_at >= ${window}
    UNION ALL
    SELECT 'draft:rule:' || v.id, 'decision', left('等你决定：监控草稿等你审 · ' || r.name, 300), '', v.created_at, NULL
      FROM rules r JOIN rule_versions v ON v.organization_id=r.organization_id AND v.project_id=r.project_id AND v.rule_id=r.id AND v.version=r.current_version
      WHERE r.organization_id=$1 AND r.project_id=$2 AND r.status<>'RETIRED' AND v.review_status='PENDING' AND v.created_at >= ${window}

    UNION ALL
    SELECT 'draft:collector:' || v.id, 'decision', left('等你决定：采集草稿等你审 · ' || k.name, 300), '', v.created_at, NULL
      FROM collectors k JOIN collector_versions v ON v.organization_id=k.organization_id AND v.project_id=k.project_id AND v.collector_id=k.id
        AND v.version=k.current_version
      WHERE k.organization_id=$1 AND k.project_id=$2 AND k.status<>'RETIRED' AND v.review_status='PENDING' AND v.created_at >= ${window}

`;

/** Find missing pairs before LIMIT. Keep PostgreSQL timestamp precision across the queue boundary. */
export async function relayToChannels(tx: StoreTransaction): Promise<number> {
  const active = `SELECT id,active_since FROM monitor_plugins WHERE ${scoped} AND kind='channel' AND status='ACTIVE'`;
  const told = (await tx.query<Told>(`WITH channels AS (${active})
    SELECT t.*, t.at::text AS exact_time FROM (${toldRows("(SELECT min(active_since) FROM channels)")}) t
    WHERE EXISTS (SELECT 1 FROM channels p WHERE p.active_since<=t.at AND NOT EXISTS (
      SELECT 1 FROM monitor_channel_sends s WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3
        AND s.plugin_id=p.id AND s.ref=t.ref))
    ORDER BY at LIMIT 200`, [...owner(tx)])).rows;
  if (!told.length) return 0;
  const hours = await settingValue(tx, "notice.quiet_hours");
  let n = 0;
  for (const t of told) {
    // 定法 18: quiet is judged at the moment it was told (a NOTICE keeps the mark it was shown with).
    const quiet = t.quiet ?? inQuietHours(hours, new Date(t.at));
    const body = t.ref.startsWith("confirm:") ? confirmLine(parse(t.body)) : t.body;
    n += await queueChannelSend(tx, { ref: t.ref, tier: t.tier, title: t.title || "MonitorBot 提醒", body: t.tier === "alert" ? "原告警时间 " + new Date(t.at).toISOString() + "\n" + body : body, quiet, toldAt: t.exact_time });
  }
  return n;
}

/** Roles review P0-2 / P2-1: one pass for a project: every member's relay, then their sends. Called on every wake and sweep. */
export async function channelPass(database: MonitorDatabase, projectScope: StoreScope, secret: string, send?: ChannelFetch, now?: number): Promise<number> {
  let sent = 0;
  for (const scope of await memberScopes(database, projectScope)) {
    await database.transaction(scope, relayToChannels);
    sent += await flushChannelSends(database, scope, secret, send, now);
  }
  return sent;
}

/** Rereview P2-N3: one relay at a time. A wake while one runs only marks "run again once more", so a patrol that writes
 * a batch of reminders starts one pass after the running one, not one pass (and connections) per notify. */
export function coalesced(run: () => Promise<unknown>): () => void {
  let running = false, again = false;
  const go = (): void => {
    if (running) { again = true; return; }
    running = true;
    void run().catch(() => undefined).finally(() => { running = false; if (again) { again = false; go(); } });
  };
  return go;
}

interface WakeClient { on(event: "notification", fn: (n: { channel: string }) => void): unknown; on(event: "error", fn: (e: Error) => void): unknown;
  query(sql: string): Promise<unknown>; release(err?: Error | boolean): void }
/**
 * Rereview P2-N3: LISTEN on CHANNEL_WAKE that survives a Postgres restart. An `error` on the connection no longer kills
 * the worker (an unhandled `error` event did): the broken connection is dropped and the worker listens again after
 * `retryMs`, waking once on reconnect for what was told meanwhile. The 60 s sweep stays the backstop.
 */
export function listenChannelWake(pool: { connect(): Promise<WakeClient> }, wake: () => void,
  opts: { retryMs?: number; log?: (line: string) => void; later?: (fn: () => void, ms: number) => unknown } = {}): { stop(): void } {
  const retryMs = opts.retryMs ?? 5_000, later = opts.later ?? ((fn, ms) => setTimeout(fn, ms).unref());
  let client: WakeClient | undefined, stopped = false;
  const say = (what: string, e: unknown) => opts.log?.(`channel listen ${what}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  const connect = async (first: boolean): Promise<void> => {
    if (stopped) return;
    let mine: WakeClient;
    try { mine = await pool.connect(); } catch (e) { say("failed", e); later(() => void connect(false), retryMs); return; }
    let dead = false;
    // An error event and the failed LISTEN may both come: the connection is dropped, and listened again, once.
    const drop = (e: Error) => {
      if (dead) return;
      dead = true;
      if (client === mine) client = undefined;
      mine.release(e);
      if (!stopped) later(() => void connect(false), retryMs);
    };
    mine.on("error", (e: Error) => { say("lost", e); drop(e); });
    mine.on("notification", (n) => { if (n.channel === CHANNEL_WAKE) wake(); });
    try { await mine.query(`LISTEN ${CHANNEL_WAKE}`); } catch (e) { say("failed", e); drop(e as Error); return; }
    if (dead) return;
    if (stopped) { dead = true; mine.release(); return; }
    client = mine;
    if (!first) wake();
  };
  void connect(true);
  return { stop: () => { stopped = true; client?.release(); client = undefined; } };
}

export type ChannelFetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal?: AbortSignal; redirect?: "error" }) => Promise<{ status: number; text(): Promise<string> }>;
// Each request has a deadline well inside the dispatch lease.
const SEND_TIMEOUT_MS = 10_000;

type ChannelManifest = { endpoints?: { method: string; url?: string; params?: Record<string, string | number> }[]; needs?: string[]; auth?: ChannelAuth };

// Feishu's tenant_access_token lives 2 hours; it is taken again 5 minutes before that, or when Feishu calls it invalid.
const TOKEN_EARLY_MS = 5 * 60_000;
const FEISHU_TOKEN_INVALID = new Set([99991661, 99991663, 99991664, 99991665]);
const tokens = new Map<string, { token: string; until: number }>();
/** Tests only: forget the tokens taken so far. */
export function forgetChannelTokens(): void { tokens.clear(); }

const parse = (s: string): Record<string, unknown> => { try { const v = JSON.parse(s); return v && typeof v === "object" ? v as Record<string, unknown> : {}; } catch { return {}; } };

/** Feishu: exchange the app id and secret for a tenant_access_token (cached per plugin, app and secret). */
async function feishuToken(auth: Extract<ChannelAuth, { type: "feishu_tenant_token" }>, pluginId: string, keys: Record<string, string>, send: ChannelFetch, now: number):
  Promise<{ token: string; cacheKey: string } | { error: string; retry?: boolean }> {
  const appId = keys[auth.appId], appSecret = keys[auth.appSecret];
  if (!appId || !appSecret) return { error: `还没填钥匙：${[auth.appId, auth.appSecret].filter(k => !keys[k]).join("、")}` };
  const cacheKey = createHash("sha256").update(JSON.stringify([pluginId, auth.url, appId, appSecret])).digest("hex");
  const hit = tokens.get(cacheKey);
  if (hit && hit.until > now) return { token: hit.token, cacheKey };
  let res: { status: number; text(): Promise<string> };
  try {
    res = await send(auth.url, { method: "POST", redirect: "error", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
  } catch { return { error: "连不上飞书换取令牌", retry: true }; }
  // Only the token request was sent. No message could have been accepted yet.
  if (res.status === 408 || res.status === 429 || res.status >= 500)
    return { error: `飞书换取令牌暂时失败（${res.status}）`, retry: true };
  const body = parse(await res.text().catch(() => ""));
  if (res.status < 200 || res.status >= 300 || body.code !== 0 || typeof body.tenant_access_token !== "string" || !body.tenant_access_token)
    return { error: `飞书换取 tenant_access_token 失败：${res.status}${typeof body.code === "number" ? ` code ${body.code}` : ""}` };
  const expire = typeof body.expire === "number" && body.expire > 0 ? body.expire : 7200;
  tokens.set(cacheKey, { token: body.tenant_access_token, until: now + Math.max(0, expire * 1000 - TOKEN_EARLY_MS) });
  return { token: body.tenant_access_token, cacheKey };
}

/** One message out of a channel: its bearer (the first key, or Feishu's tenant token) and Feishu's own reply code. */
async function sendOne(m: ChannelManifest, pluginId: string, keys: Record<string, string>, text: string, send: ChannelFetch, now: number, id: string, valid: () => Promise<boolean>): Promise<Receipt> {
  const ep = m.endpoints?.find(e => e.method === "POST");
  if (!ep?.url) return { ok: false, detail: "这个渠道没有发送接口" };
  const url = new URL(ep.url);
  const params = { ...(ep.params ?? {}) };
  const receiveId = params.receive_id;
  delete params.receive_id;
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const feishu = m.auth?.type === "feishu_tenant_token" ? m.auth : undefined;
  // Feishu's im/v1/messages takes content as a JSON string and the receiver in the body; a webhook-style channel takes the object.
  const payload = feishu ? { uuid: id, ...(receiveId !== undefined ? { receive_id: String(receiveId) } : {}), msg_type: "text", content: JSON.stringify({ text }) }
    : { msg_type: "text", content: { text } };
  for (let round = 0; round < 2; round++) {
    let bearer = keys[(m.needs ?? [])[0] ?? ""] ?? "", cacheKey = "";
    if (feishu) {
      const t = await feishuToken(feishu, pluginId, keys, send, now);
      if ("error" in t) return { ok: false, detail: t.error, retry: !!t.retry };
      bearer = t.token; cacheKey = t.cacheKey;
    }
    // Obtaining a tenant token can take seconds. Check the exact lease and card again afterwards.
    if (!await valid()) return { ok: false, stale: true, detail: "渠道或决定已变更，未发送" };
    let res: { status: number; text(): Promise<string> };
    try {
      res = await send(url.href, { method: "POST", redirect: "error", headers: { "content-type": "application/json; charset=utf-8", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    } catch { return { ok: false, uncertain: true, detail: "发送中断，渠道是否受理待核对" }; }
    if (res.status === 429) return { ok: false, retry: true, detail: "渠道限流，未受理" };
    if (res.status >= 500 || res.status === 408) return { ok: false, uncertain: true, detail: "渠道回执不明 " + res.status };
    if (!feishu) return res.status >= 200 && res.status < 300 ? { ok: true, detail: "" } : { ok: false, detail: `渠道返回 ${res.status}` };
    // Feishu answers 200 with code != 0 on errors; an invalid or expired token is taken again once.
    const body = parse(await res.text().catch(() => ""));
    if (res.status >= 200 && res.status < 300 && body.code === 0) return { ok: true, detail: "" };
    if (typeof body.code !== "number" && res.status < 300) return { ok: false, uncertain: true, detail: "飞书回执不完整" };
    if (round === 0 && typeof body.code === "number" && FEISHU_TOKEN_INVALID.has(body.code)) { tokens.delete(cacheKey); continue; }
    return { ok: false, detail: `飞书返回 ${res.status}${typeof body.code === "number" ? ` code ${body.code}` : ""}` };
  }
  return { ok: false, detail: "飞书令牌两次都无效" };
}

interface Receipt { ok: boolean; detail: string; retry?: boolean; uncertain?: boolean; stale?: boolean }
interface Dispatch {
  id: string; plugin_id: string; title: string; body: string; manifest: ChannelManifest; tier: ChannelTier;
  ref: string; attempts: number; bound: boolean; unresolved: boolean; in_window: boolean;
}

// No network calls while holding row locks. A dead sender may already have delivered the message.
async function claimSend(tx: StoreTransaction, secret: string) {
  const p = (await tx.query<Dispatch>(`SELECT s.*,p.manifest,
    (p.kind='channel' AND p.status='ACTIVE' AND s.activated_at=p.active_since AND s.target_hash=p.manifest_hash) AS bound,
    (s.outcome='SENDING' OR s.uncertain) AS unresolved,
    (s.first_attempt_at>now()-interval '4 minutes') AS in_window
    FROM monitor_channel_sends s LEFT JOIN monitor_plugins p ON p.organization_id=s.organization_id AND p.project_id=s.project_id
      AND p.user_id=s.user_id AND p.id=s.plugin_id
    WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND s.outcome IN ('PENDING','SENDING') AND s.next_attempt_at<=now()
    ORDER BY s.next_attempt_at,s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`, [...owner(tx)])).rows[0];
  if (!p) return;
  const urgent = p.tier === "alert" || p.tier === "decision";
  // Only the Feishu IM endpoint has a dedupe contract. Keep a safety margin before key expiry.
  const endpoint = p.manifest?.endpoints?.find(e => e.method === "POST")?.url;
  const url = endpoint && URL.parse(endpoint);
  const keyed = p.manifest?.auth?.type === "feishu_tenant_token" && !!url
    && (url.origin === "https://open.feishu.cn" || url.origin === "https://open.larksuite.com")
    && url.pathname === "/open-apis/im/v1/messages";
  if (!p.bound || (p.unresolved && !(keyed && urgent && p.in_window && p.attempts < 4))) {
    await tx.query(`UPDATE monitor_channel_sends SET outcome=$5,detail=$6,claim_id=NULL WHERE ${scoped} AND id=$4`,
      [...owner(tx), p.id, p.unresolved ? "UNKNOWN" : "SKIPPED_STALE", p.unresolved ? "回执不明，请核对渠道记录" : "渠道已更改、归属不明或决定已失效，未发送"]);
    return null;
  }
  if ((p.tier === "notice" || p.tier === "result") && (await isBlockedByConstraint(tx, tx.scope, { kind: "no_remind", subject: p.ref, topic: p.title })).blocked) {
    await tx.query(`UPDATE monitor_channel_sends SET outcome='SKIPPED_STALE',detail='主人已要求不再提醒，未发送',claim_id=NULL WHERE ${scoped} AND id=$4`,
      [...owner(tx), p.id]);
    return null;
  }
  const claim = randomUUID();
  const keys = await readCredentials(tx, secret, p.plugin_id).catch(() => null);
  await tx.query(`UPDATE monitor_channel_sends SET outcome='SENDING',claim_id=$5,attempts=attempts+1,
    first_attempt_at=coalesce(first_attempt_at,now()),last_attempt_at=now(),next_attempt_at=now()+interval '1 minute'
    WHERE ${scoped} AND id=$4`, [...owner(tx), p.id, claim]);
  return { p, claim, keys, urgent, keyed };
}

export async function flushChannelSends(database: MonitorDatabase, scope: StoreScope, secret: string, send: ChannelFetch = fetch as unknown as ChannelFetch,
  now = Date.now(), limit = 20): Promise<number> {
  let sent = 0;
  for (let i = 0; i < limit; i++) {
    const job = await database.transaction(scope, tx => claimSend(tx, secret));
    if (job === undefined) break;
    if (!job) continue;
    const { p, claim, keys, urgent, keyed } = job;
    const valid = () => database.transaction(scope, async tx => {
      const current = await tx.query(`SELECT 1 FROM monitor_channel_sends s JOIN monitor_plugins c
          ON c.organization_id=s.organization_id AND c.project_id=s.project_id AND c.user_id=s.user_id AND c.id=s.plugin_id
        WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND s.id=$4 AND s.claim_id=$5 AND s.outcome='SENDING'
          AND c.status='ACTIVE' AND c.active_since=s.activated_at AND c.manifest_hash=s.target_hash AND s.next_attempt_at>now()`,
        [...owner(tx), p.id, claim]);
      if (!current.rowCount) return false;
      if (!urgent && (await isBlockedByConstraint(tx,scope,{kind:"no_remind",subject:p.ref,topic:p.title})).blocked) return false;
      return p.tier !== "decision" || !!(await tx.query(`SELECT 1 FROM (${toldRows("'-infinity'::timestamptz")}) t
        WHERE t.ref=$4 AND tier='decision'`, [...owner(tx), p.ref])).rowCount;
    });
    const r: Receipt = keys ? await sendOne(p.manifest, p.plugin_id, keys, p.body ? p.title + "\n" + p.body : p.title, send, now, p.id, valid)
      : { ok: false, detail: "无法读取渠道凭据" };
    const unknown = p.unresolved || r.uncertain;
    const retry = !r.stale && urgent && p.attempts < 3 && (unknown ? keyed : r.retry);
    const outcome = r.ok ? "SENT" : retry ? "PENDING" : unknown ? "UNKNOWN" : r.stale ? "SKIPPED_STALE" : "FAILED";
    await database.transaction(scope, async tx => {
      const updated = await tx.query(`UPDATE monitor_channel_sends SET outcome=$6,detail=$7,claim_id=NULL,uncertain=$9,
        sent_at=CASE WHEN $6='SENT' THEN clock_timestamp() END,next_attempt_at=now()+$8*interval '1 second'
        WHERE ${scoped} AND id=$4 AND claim_id=$5 AND outcome='SENDING'`,
        [...owner(tx), p.id, claim, outcome, r.ok ? null : ((unknown ? "待核对 · " : "") + r.detail).slice(0, 300), 5 * 3 ** p.attempts, !r.ok && !!unknown]);
      if (!updated.rowCount) return;
      if (r.ok) sent++;
      else await appendAudit(tx, { action: "channel.send.failed", objectType: "plugin", objectId: p.plugin_id,
        outcome: "FAILED", details: { sendId: p.id, outcome, attempt: p.attempts + 1, detail: r.detail } });
    });
  }
  return sent;
}

export type ChannelReceiptLookupResult =
  | { status: "delivered"; providerRef?: string; detail?: string }
  | { status: "not_delivered"; detail?: string }
  | { status: "unknown"; detail?: string };

export type ChannelReceiptLookupFn = (sendId: string, providerRef: string | null) => Promise<ChannelReceiptLookupResult | null>;

/**
 * Inspect an UNKNOWN channel send receipt (X2): queries lookupFn outside any DB lock,
 * updates receipt_checked_at, CAS-transitions outcome to SENT if confirmed delivered,
 * and leaves UNKNOWN if lookup is unavailable or inconclusive. NEVER auto-resends or switches channels.
 */
export async function inspectChannelSendReceipt(
  db: MonitorDatabase,
  scope: StoreScope,
  sendId: string,
  lookupFn: ChannelReceiptLookupFn,
): Promise<{ inspected: boolean; outcome: string; checkedAt?: string }> {
  const row = await db.transaction(scope, async tx => (await tx.query<{
    id: string; plugin_id: string; outcome: string; provider_ref: string | null; detail: string | null;
  }>(`SELECT id, plugin_id, outcome, provider_ref, detail FROM monitor_channel_sends WHERE ${scoped} AND id=$4`,
    [...owner(tx), sendId])).rows[0]);

  if (!row) return { inspected: false, outcome: "NOT_FOUND" };
  if (row.outcome !== "UNKNOWN") return { inspected: false, outcome: row.outcome };

  let lookup: ChannelReceiptLookupResult | null;
  try {
    lookup = await lookupFn(row.id, row.provider_ref);
  } catch {
    lookup = { status: "unknown" };
  }

  return db.transaction(scope, async tx => {
    if (lookup?.status === "delivered" && (!row.provider_ref || !lookup.providerRef || row.provider_ref===lookup.providerRef)) {
      const confirmed = (await tx.query<{ outcome: string; receipt_checked_at: Date }>(
        `UPDATE monitor_channel_sends
            SET outcome='SENT', sent_at=coalesce(sent_at, clock_timestamp()), receipt_checked_at=clock_timestamp(),
                uncertain=false, provider_ref=coalesce($5, provider_ref), detail=$6
          WHERE ${scoped} AND id=$4 AND outcome='UNKNOWN' AND provider_ref IS NOT DISTINCT FROM $7
          RETURNING outcome, receipt_checked_at`,
        [...owner(tx), row.id, lookup.providerRef?.slice(0, 240) ?? null, lookup.detail?.slice(0, 300) ?? null,row.provider_ref],
      )).rows[0];
      if (confirmed) {
        await appendAudit(tx, {
          action: "channel.send.receipt_confirmed",
          objectType: "plugin",
          objectId: row.plugin_id,
          outcome: "SUCCEEDED",
          details: { sendId: row.id, providerRef: lookup.providerRef ?? row.provider_ref },
        });
        return { inspected: true, outcome: confirmed.outcome, checkedAt: confirmed.receipt_checked_at.toISOString() };
      }
      const latest = (await tx.query<{ outcome: string }>(`SELECT outcome FROM monitor_channel_sends WHERE ${scoped} AND id=$4`, [...owner(tx), row.id])).rows[0];
      return { inspected: false, outcome: latest?.outcome ?? "NOT_FOUND" };
    }

    const checked = (await tx.query<{ outcome: string; receipt_checked_at: Date }>(
      `UPDATE monitor_channel_sends
          SET receipt_checked_at=clock_timestamp(),
              detail=coalesce($5, detail)
        WHERE ${scoped} AND id=$4 AND outcome='UNKNOWN'
        RETURNING outcome, receipt_checked_at`,
      [...owner(tx), row.id, lookup?.detail?.slice(0, 300) ?? null],
    )).rows[0];

    if (checked) {
      await appendAudit(tx, {
        action: "channel.send.receipt_checked",
        objectType: "plugin",
        objectId: row.plugin_id,
        outcome: "SUCCEEDED",
        details: { sendId: row.id, lookupStatus: lookup?.status ?? "unavailable" },
      });
      return { inspected: true, outcome: checked.outcome, checkedAt: checked.receipt_checked_at.toISOString() };
    }
    const latest = (await tx.query<{ outcome: string }>(`SELECT outcome FROM monitor_channel_sends WHERE ${scoped} AND id=$4`, [...owner(tx), row.id])).rows[0];
    return { inspected: false, outcome: latest?.outcome ?? "NOT_FOUND" };
  });
}
