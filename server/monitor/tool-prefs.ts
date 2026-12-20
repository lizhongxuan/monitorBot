// D10 工具开关 (roles plan, 定法 22, red lines 15, 16): the one switch, 不让 moni 用, per member. Off means off for moni
// and every sub-Bot it sends: moni_find no longer finds it and the gateway refuses it on the very next call (a task's
// frozen tool list is not changed; the switch is checked on every call). Turning a tool off narrows: anyone may do it,
// moni too on the owner's words. Turning it on widens: only the owner, on the page or on a chat approval card.
// moni's resident tools, moni_find / moni_call and the gates (cards, permission gateway, ledger, budget)
// have no switch, so the main Bot's tool list stays the same every turn.
import { readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { StoreTransaction } from "./store/types.ts";
import { appendAudit } from "./store/repositories.ts";
import { REGISTRY, type RegistryEntry } from "./tools/registry.ts";
import { recordChange, type ChangedBy } from "./settings.ts";

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };

/** Plain names for the page (design MINE_TOOLS); the registry's own description is the fallback. */
export const TOOL_LABELS: Readonly<Record<string, [string, string]>> = Object.freeze({
  api_call: ["调外部网站的接口", "查网页上的版本说明、调别的服务的公开接口"],
  test_run: ["跑测试", "在本机跑项目的测试"],
  pr_create: ["开合并请求", "把改好的代码提成合并请求。合并本身每次都要你点头，和这个开关无关"],
  sandbox_exec: ["在隔离目录里跑命令", "装依赖、跑脚本"],
  task_cards: ["查看待处理卡片", "按任务查看还没回答的问题和待审核的操作"],
  task_card_edit: ["整理任务卡片", "补充说明、选项和填写示例，保留原操作和决定权"],
  data_query: ["查数据", "查监控读到的数据和记录"],
  setting_change: ["说着改设置", "你说一句，改巡检间隔、上限这些"],
  user_profile_write: ["记下你的偏好", "你说「以后先说结论」这类话时记下来"],
  code_write: ["写代码和文件", "在任务文件夹里新建、修改文件（引擎自带的写文件）"],
});

/**
 * Tools that have a switch: callable tools that are not resident, not moni_find / moni_call and not a gate, plus the
 * engine-native code_write (refused on the engine's own write card, nativeRefusal).
 */
export function switchable(registry: readonly RegistryEntry[] = REGISTRY): RegistryEntry[] {
  return registry.filter(t => (t.kind === "tool" && !t.resident && t.group !== "meta" && t.group !== "gate" && t.roles.length > 0)
    || (t.kind === "native" && t.name === NATIVE_WRITE));
}
export const canSwitch = (tool: string, registry: readonly RegistryEntry[] = REGISTRY) => switchable(registry).some(t => t.name === tool);
/** The resident tools the page lists as 常用，不能关. */
export const residentNames = (registry: readonly RegistryEntry[] = REGISTRY) =>
  registry.filter(t => t.kind === "tool" && (t.resident || t.group === "meta")).map(t => t.name);

export interface ToolPref { tool: string; offAt: Date; offBy: "owner" | "moni"; words: string | null }

export async function offTools(tx: StoreTransaction): Promise<ToolPref[]> {
  return (await tx.query<ToolPref>(`SELECT tool, off_at AS "offAt", off_by AS "offBy", source_words AS words FROM monitor_tool_prefs WHERE ${scoped} ORDER BY tool`,
    [...owner(tx)])).rows;
}
export async function isOff(tx: StoreTransaction, tool: string): Promise<boolean> {
  return !!(await tx.query(`SELECT 1 FROM monitor_tool_prefs WHERE ${scoped} AND tool=$4`, [...owner(tx), tool])).rowCount;
}

const label = (tool: string) => TOOL_LABELS[tool]?.[0] ?? tool;

/** 关: a narrowing, at once. `by` moni = moni on the owner's words ("别让它用沙箱跑命令"). */
export async function turnOff(tx: StoreTransaction, tool: string, by: "owner" | "moni", words: string | null): Promise<{ what: string; changeId: string | null }> {
  if (!canSwitch(tool)) fail(400, residentNames().includes(tool) ? `「${label(tool)}」是常用的，不能关。` : "没有这个工具开关。");
  const r = await tx.query(`INSERT INTO monitor_tool_prefs (organization_id,project_id,user_id,tool,off_by,source_words) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT DO NOTHING`, [...owner(tx), tool, by, words?.trim() ? words.trim().slice(0, 300) : null]);
  const what = `「${label(tool)}」：不让 moni 用`;
  if (!r.rowCount) return { what, changeId: null };
  const changeId = await recordChange(tx, { objectType: "tool", objectKey: tool, what, before: { off: false }, after: { off: true }, by, words });
  await appendAudit(tx, { action: "tool.pref.off", objectType: "tool", objectId: tool, outcome: "SUCCEEDED", details: { by, changeId } });
  const { tellNotice } = await import("./notice-reminders.ts");
  await tellNotice(tx, { event: "TOOL_CHANGED", target: { type: "tool", id: tool, name: `关了「${label(tool)}」：moni 和它派的子 Bot 都用不了` }, version: changeId });
  return { what, changeId };
}

/**
 * 开: a widening, the owner's own click only (定法 22, red line 16). The caller (an owner-only route) is the check;
 * there is no tool for it, so neither moni nor a sub-Bot can reach it.
 */
export async function turnOn(tx: StoreTransaction, tool: string, by: ChangedBy = "owner"): Promise<{ what: string; changeId: string | null }> {
  const r = await tx.query(`DELETE FROM monitor_tool_prefs WHERE ${scoped} AND tool=$4`, [...owner(tx), tool]);
  const what = `「${label(tool)}」：重新让 moni 用`;
  if (!r.rowCount) return { what, changeId: null };
  // A later switch-off must never resurrect an earlier approval.
  await tx.query(`UPDATE monitor_setting_asks SET status='SUPERSEDED', stage='done', reason='已开启', resolved_at=clock_timestamp()
    WHERE ${scoped} AND status='OPEN' AND kind='tool.blocked' AND task_id IS NULL AND object_key=$4`, [...owner(tx), tool + ":main"]);
  const changeId = await recordChange(tx, { objectType: "tool", objectKey: tool, what, before: { off: true }, after: { off: false }, by, categories: ["access.widen"] });
  await appendAudit(tx, { action: "tool.pref.on", objectType: "tool", objectId: tool, outcome: "SUCCEEDED", details: { by, changeId } });
  const { tellNotice } = await import("./notice-reminders.ts");
  await tellNotice(tx, { event: "TOOL_CHANGED", target: { type: "tool", id: tool, name: `打开了「${label(tool)}」` }, version: changeId });
  return { what, changeId };
}

export const toolLabel = label;
const toolQuestion = (tool: string) => tool === "api_call" ? "允许调用外部网站的接口？" : `允许使用「${label(tool)}」？`;

// Only a complete, explicit request may open a card. No text, including a reply, grants access.
export function requestedTool(message: string): string | undefined {
  const words = message.replace(/[\s「」“”]/g, "").replace(/[。！!]+$/, "").replace(/^(?:请)?(?:帮我|给我)?/, "");
  const target = /^(?:打开|开启|启用|允许)(.+)$/.exec(words)?.[1] ?? /^(?:把|将)?(.+?)(?:打开|开启|启用)$/.exec(words)?.[1];
  if (!target) return;
  if (/^(?:调(?:用)?)?外部网站的?接口$/.test(target) && canSwitch("api_call")) return "api_call";
  return switchable().find(t => t.name === target || label(t.name) === target)?.name;
}

export async function requestToolAccess(tx: StoreTransaction, tool: string, turnId?: string): Promise<boolean> {
  if (!canSwitch(tool)) return false;
  // Serialize requests on the actual switch. Reuse a task's outstanding decision if one already exists.
  if (!(await tx.query(`SELECT 1 FROM monitor_tool_prefs WHERE ${scoped} AND tool=$4 FOR UPDATE`, [...owner(tx), tool])).rowCount) return false;
  const existing = (await tx.query<{ id: string }>(`SELECT id FROM monitor_setting_asks WHERE ${scoped}
    AND kind='tool.blocked' AND status='OPEN' AND payload->>'tool'=$4
    ORDER BY task_id IS NULL DESC, created_at LIMIT 1 FOR UPDATE`, [...owner(tx), tool])).rows[0];
  if (existing) {
    if (turnId) await tx.query(`UPDATE monitor_setting_asks SET payload=payload || jsonb_build_object('turnId',$5::text)
      WHERE ${scoped} AND id=$4`, [...owner(tx), existing.id, turnId]);
  } else {
    const { openAsk } = await import("./setting-asks.ts");
    await openAsk(tx, { kind: "tool.blocked", objectKey: tool + ":main", categories: ["access.widen"],
      title: toolQuestion(tool), payload: { tool, turnId } });
  }
  return true;
}

/**
 * 定法 22 (roles review P1-1, P2-4): a running task hit a tool the owner turned off. That step fails and the task stops
 * at "做不下去" (paused, so its sub-Bot run is stopped and nothing goes on without the owner), and it waits in 等你决定
 * on its own card (one per task and tool: two tasks on one tool are two things). Returns the ask id.
 */
export async function blockTask(tx: StoreTransaction, task: { id: string; receipt?: string | null }, tool: string): Promise<string> {
  const { openAsk } = await import("./setting-asks.ts");
  // A task adds a new consequence (resuming work). Retire any simpler request so a stale click cannot resume it.
  const prior = (await tx.query<{turnId: string | null}>(`UPDATE monitor_setting_asks
    SET status='SUPERSEDED', stage='done', reason='任务需要此权限', resolved_at=clock_timestamp()
    WHERE ${scoped} AND kind='tool.blocked' AND status='OPEN' AND object_key=$4 RETURNING payload->>'turnId' AS "turnId"`,
    [...owner(tx), tool + ":main"])).rows[0];
  const askId = await openAsk(tx, { kind: "tool.blocked", objectKey: `${tool}:${task.id}`, categories: ["access.widen"], taskId: task.id,
    title: toolQuestion(tool), payload: { task: task.receipt ?? null, tool, turnId: prior?.turnId ?? undefined } });
  const t = (await tx.query<{ revision: number; status: string }>(`SELECT revision, status FROM monitor_tasks WHERE ${scoped} AND id=$4`,
    [...owner(tx), task.id])).rows[0];
  if (t && ["QUEUED", "RUNNING", "NEEDS_CONFIRM", "CHECKING"].includes(t.status)) {
    const { commandTask } = await import("./tasks.ts");
    await tx.query("SAVEPOINT tool_blocked");
    try {
      await commandTask(tx, task.id, { requestId: `tool-blocked:${askId}:r${t.revision}`, kind: "pause", expectedRevision: t.revision });
      await tx.query("RELEASE SAVEPOINT tool_blocked");
    } catch (e) {
      // A state a pause cannot take (already stopping) leaves the task as it is; the card still waits.
      if ((e as { statusCode?: number }).statusCode !== 409) throw e;
      await tx.query("ROLLBACK TO SAVEPOINT tool_blocked");
    }
    await tx.query(`UPDATE monitor_tasks SET summary=$5 WHERE ${scoped} AND id=$4`, [...owner(tx), task.id,
      `「${label(tool)}」已关闭，任务暂停，等待授权。`]);
  }
  return askId;
}

/** Roles review P2-12: MonitorBot's own secret files (the browser session, the session secret) and its home folder. */
export function secretFileRefusal(card: { tool: string; input: string }, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = resolve(env.MONITOR_HOME?.trim() || join(homedir(), "Library", "Application Support", "MonitorBot"));
  const text = card.input.normalize("NFC");
  // The two files by name (wherever MONITOR_HOME points), and MONITOR_HOME's own top level (not task folders below it).
  const top = new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[\\\\/]+[^\\\\/\"'\\s]+[\"'\\s]|" + home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[\"'\\s]*$");
  if (/browser-session\.json|session-secret/.test(text) || top.test(text)) return SECRET_REFUSAL;
  // Rereview P2-N5, second check: the words of the card as the shell would read them (quotes joined, ~ and $HOME
  // expanded), each resolved through symlinks and globs; one that lands on MONITOR_HOME or its top level is refused.
  // shortcut: other variables and command substitution are not expanded; the sandbox's read rules are the last guard.
  const realHome = realish(home);
  const cwd = jsonStrings(card.input).cwd;
  for (const word of cardWords(card.input, env)) {
    const at = isAbsolute(word) ? word : cwd && isAbsolute(cwd) ? join(cwd, word) : undefined;
    if (at && landsInHome(at, realHome)) return SECRET_REFUSAL;
  }
}
const SECRET_REFUSAL = "这是 MonitorBot 自己的登录和密钥文件，谁都不能读写";

/** The path with every existing part's symlinks resolved (a missing tail is kept as written). */
function realish(path: string): string {
  const abs = resolve(path);
  try { return realpathSync.native(abs); } catch { /* resolve the parent */ }
  const parent = dirname(abs);
  return parent === abs ? abs : join(realish(parent), basename(abs));
}
const GLOB = /[*?[]/;
// shortcut: a glob matching more than this is refused unchecked; raise it if real cards hit it.
const GLOB_MAX = 5_000;
/** One path segment's glob as a regex (* ? and [...] as the shell reads them). */
const segmentRe = (s: string) => new RegExp("^" + s.split("").map(c => c === "*" ? ".*" : c === "?" ? "." : c === "[" || c === "]" ? c
  : c.replace(/[.+^${}()|\\]/g, "\\$&")).join("") + "$");
/** What a glob matches on disk now, segment by segment (following symlinked folders, as the shell does). */
function expandGlob(path: string): string[] | undefined {
  let found: string[] = [sep];
  for (const part of resolve(path).split(sep).filter(Boolean)) {
    const next: string[] = [];
    let re: RegExp | undefined;
    try { re = GLOB.test(part) ? segmentRe(part) : undefined; } catch { return undefined; }
    for (const at of found) {
      if (!re) { next.push(join(at, part)); continue; }
      let names: string[] = [];
      try { names = readdirSync(at); } catch { /* not a folder: no match there */ }
      for (const n of names) if (re.test(n) && (n[0] !== "." || part[0] === ".")) next.push(join(at, n));
    }
    if (next.length > GLOB_MAX) return undefined;
    found = next;
    if (!found.length) break;
  }
  return found;
}
/** MONITOR_HOME itself or one of its top-level entries, after symlinks and (for a glob) every match on disk. */
function landsInHome(path: string, realHome: string): boolean {
  const inTop = (p: string) => p === realHome || dirname(p) === realHome;
  const paths = GLOB.test(path) ? expandGlob(path) : [path];
  // A pattern that cannot be read, or matches too much to check, is refused rather than guessed.
  return !paths || paths.some(p => inTop(realish(p)));
}
function jsonStrings(input: string): Record<string, string> {
  try {
    const v = JSON.parse(input) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch { /* not JSON */ }
  return {};
}
/** Every string in the card, split into shell words: quotes joined (browser-sess""ion.json), escapes read, ~ and $HOME expanded. */
export function cardWords(input: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const values = Object.values(jsonStrings(input));
  const out: string[] = [];
  for (const text of values.length ? values : [input]) {
    out.push(text.trim());
    let word = "", quote = "", has = false;
    const end = () => { if (has) out.push(word); word = ""; has = false; };
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (quote) { if (c === quote) quote = ""; else if (c === "\\" && quote === "\"" && i + 1 < text.length) word += text[++i]; else word += c; continue; }
      if (c === "'" || c === "\"") { quote = c; has = true; continue; }
      if (c === "\\" && i + 1 < text.length) { word += text[++i]; has = true; continue; }
      if (/[\s;&|()<>`=]/.test(c)) { end(); continue; }
      word += c; has = true;
    }
    end();
  }
  const home = env.HOME || homedir();
  return [...new Set(out.filter(Boolean).map(w => w.replace(/^~(?=\/|$)/, home).replace(/\$\{HOME\}|\$HOME\b/g, home)))];
}

/** D10: the engine-native tool the switch reaches (registry no. 24): its file writes, answered on the executor's card. */
export const NATIVE_WRITE = "code_write";

/**
 * D10 定法 22 for an engine-native tool: code_write runs inside the engine, so the gateway never sees it; what the
 * server does see is the engine's permission card for each write. When the owner turned code_write off, that card is
 * refused (moni's own and every sub-Bot's alike), and a task that hit it gets the one card 打开它 / 换个做法.
 * Returns the reason, or undefined when the card is not a write or the tool is on.
 */
export async function nativeRefusal(tx: StoreTransaction, card: { tool: string; input: string }, task?: { id: string; receipt?: string | null }): Promise<string | undefined> {
  // Roles review P2-12: only the owner can open a tool or start a plugin, and the browser session that proves it is
  // kept in MONITOR_HOME. No engine card that names those files (read, write or a command) can be approved, by anyone.
  const secret = secretFileRefusal(card);
  if (secret) {
    await appendAudit(tx, { action: "native.secret.refused", objectType: "tool", objectId: card.tool.slice(0, 80) || "native", outcome: "DENIED",
      details: task ? { taskId: task.id } : {} });
    return secret;
  }
  const { cardContentDigest, operationKey, permissionAction, queryRefusal } = await import("./authorization.ts");
  // A concrete refusal has priority over a broader grant. Bind it to the
  // current revision, not the transient request id assigned on each retry.
  if (task) {
    const refused = await tx.query(`SELECT 1 FROM monitor_confirmations c JOIN monitor_tasks t
      ON t.organization_id=c.organization_id AND t.project_id=c.project_id AND t.user_id=c.user_id
        AND t.id=c.task_id AND t.revision=c.task_revision
      WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.task_id=$4 AND c.action='tool.permission'
        AND (c.content_digest=$5 OR c.decision->>'operationKey'=$6)
        AND (c.state='DENIED' OR (c.state='CONSUMED' AND c.decision->>'behavior'='deny') OR EXISTS (
          SELECT 1 FROM monitor_grants g WHERE g.organization_id=c.organization_id AND g.project_id=c.project_id
            AND g.user_id=c.user_id AND g.task_id=c.task_id AND g.source_confirmation_id=c.id
            AND g.revoked_at IS NOT NULL AND g.scope ? 'readKey'
            AND g.executor IS NOT DISTINCT FROM monitor_task_executor(t.managed_bot_id,t.managed_version,t.bot_id)))
      LIMIT 1`, [...owner(tx), task.id, cardContentDigest(card), operationKey(card)]);
    if (refused.rowCount) return "这项操作已被你拒绝或撤销，本版任务不再重复申请。";
  }
  if (task && (card.tool === "data_query" || card.tool === "remote/data_query")) {
    let source: unknown;
    try { source = JSON.parse(card.input)?.source; } catch { /* cannot prove a restricted source */ }
    const refusal = await queryRefusal(tx, task.id, source);
    if (refusal) {
      const current = (await tx.query<{ revision: number; attempt: number }>(
        `SELECT revision,attempt FROM monitor_tasks WHERE ${scoped} AND id=$4`, [...owner(tx), task.id])).rows[0];
      if (current) await appendAudit(tx, { action: "task.query.denied", objectType: "task", objectId: task.id,
        outcome: "DENIED", details: { revision: current.revision, attempt: current.attempt } });
      return refusal;
    }
  }
  const action = permissionAction(card.tool, card.input);
  // Review #2/E (real base D16): a path the owner already denied on this task is refused without asking again, even
  // if the sub-Bot switches from Read File to cat / head / another read tool over the same file. Other paths still card.
  if (task && action.paths?.length) {
    const denied = (await tx.query<{ p: string }>(`SELECT jsonb_array_elements_text(coalesce(native_run->'deniedPaths','[]'::jsonb)) AS p
      FROM monitor_tasks WHERE ${scoped} AND id=$4`, [...owner(tx), task.id])).rows.map(r => r.p);
    if (denied.length && action.paths.some(p => denied.includes(p.path))) {
      await appendAudit(tx, { action: "native.path.denied", objectType: "task", objectId: task.id, outcome: "DENIED",
        details: { engineTool: card.tool.slice(0, 80) } });
      return "这个文件你刚才拒绝过了，我没再弹卡。要我用它就去同意那张卡，或者换个做法。";
    }
  }
  if (action.kind !== "file.write" || !await isOff(tx, NATIVE_WRITE)) return;
  if (task) await blockTask(tx, task, NATIVE_WRITE);
  else await requestToolAccess(tx, NATIVE_WRITE);
  await appendAudit(tx, { action: "tool.pref.refused", objectType: "tool", objectId: NATIVE_WRITE, outcome: "DENIED",
    details: { engineTool: card.tool.slice(0, 80), ...(task ? { taskId: task.id } : {}) } });
  return `这个工具你关了（${label(NATIVE_WRITE)}）`;
}
