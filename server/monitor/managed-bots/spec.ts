import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import type { AuthorizedScope } from "./scope.ts";
import type { QuestionCard } from "../../../web/monitor/src/chat-contract.ts";
import { QUESTION_CARD_GUIDE, readQuestionCard } from "../ledger/question-card.ts";
import { SUB_TOOLS } from "../tools/registry.ts";
import { plainProblems } from "../../../web/monitor/src/ledger-contract.ts";
import { needsName } from "../tasks.ts";
import { checkQuote, renderSources, type TaskSource } from "../provenance.ts";

// The MonitorBot tools a sub-Bot version may name in moniTools (its gateway entry serves only these, plus its own task's progress and ledger).
export const MONI_SUB_TOOLS: readonly string[] = SUB_TOOLS;
const PAGE_ELEMENTS = new Set(["script", "canvas", "style", "button", "form", "table"]);

// PA-05: the structured sub-Bot spec the main Bot designs, its validation,
// the acceptance-check vocabulary, and the main Bot's instruction for planning.
// The main Bot only ever proposes; the server validates and creates.

export type Check =
  // Server only. CHECK_KINDS intentionally excludes row_selection.
  | import("./selection.ts").SelectionCheck
  | { kind: "file_exists"; path: string }
  | { kind: "svg_image"; path: string }
  | { kind: "html_element"; path: string; tag: string }
  | { kind: "csv_header"; path: string; columns: string[] }
  | { kind: "file_contains"; path: string; text: string }
  | { kind: "json_field"; path: string; field: string; equals: string | number | boolean }
  // P0-3: the server runs command (argv, no shell) in the task folder inside the
  // sandbox and reads the exit code and report itself. A sub-Bot's own result
  // file is never evidence. Rows planned before this change still carry path
  // and no command; they always fail.
  | { kind: "test_report"; command: string[]; minPassed?: number; timeoutMs?: number; path?: string }
  | { kind: "exit_code"; command: string[]; expected?: number; timeoutMs?: number; path?: string }
  // Trials only: the reply of a trial run. Task acceptance never trusts the reply.
  | { kind: "reply_contains"; text: string };
export const CHECK_KINDS = ["file_exists", "csv_header", "svg_image", "html_element", "file_contains", "json_field", "test_report", "exit_code", "reply_contains"] as const;

export interface ModelChoice { instanceId: string; model: string; intensity?: string }
export interface SubBotLimits { concurrency: number; maxTokensPerTask: number; reworkBudget: number; idleReclaimMinutes: number }
export interface SubBotSpec {
  name: string;
  duty: string;
  instructions: string;
  capabilities: string[];
  model: ModelChoice;
  tools: { allow: string[]; deny: string[] };
  folder: string;
  limits: SubBotLimits;
  trial: { prompt: string; checks: Check[] };
  // Tool registry: the MonitorBot execution tools this version gets (its own gateway entry); absent on older versions.
  moniTools?: string[];
  // Design 6.1: a temporary sub-Bot is disabled when its time is up, and everything it held is revoked.
  temporary?: { ttlHours: number };
}
export const MAX_TTL_HOURS = 720;

// Concurrency is threads of one upstream Bot (OpenMausBot runs up to 16 per Bot and queues the rest).
export const LIMIT_DEFAULTS: SubBotLimits = { concurrency: 4, maxTokensPerTask: 200_000, reworkBudget: 2, idleReclaimMinutes: 1440 };
// Always denied: a sub-Bot never builds or directs other Bots, and never drives a browser.
export const ALWAYS_DENY = ["mcp:agents:*", "mcp:browser:*"];
const CAPABILITY = /^[a-z0-9][a-z0-9-]{1,39}$/;
const TOOL = /^[a-z][a-z0-9_-]{0,31}(?::[a-zA-Z0-9_.*-]{1,64}){0,2}$/;
// R6z (real base): OpenMausBot only takes native:<name|*> and mcp:<server>:<name|*>; a deny of "agents:*" from the
// main Bot made every creation of that sub-Bot fail with "toolScope is not valid" (S2 never ran).
const SELECTOR = /^(?:native:(?:\*|[a-zA-Z0-9_.-]{1,64})|mcp:[a-z][a-z0-9_-]{0,31}:(?:\*|[a-zA-Z0-9_.-]{1,64}))$/;
/** "agents:*" means the MCP server agents: written as mcp:agents:*. Anything else is kept as given. */
const selector = (x: unknown) => typeof x === "string" && /^(?!native:|mcp:)[a-z][a-z0-9_-]{0,31}:[^:]+$/.test(x) ? "mcp:" + x : x;

// One argument of a check command (an inline `python3 -c` / `node -e` script fits).
export const COMMAND_ARG_MAX = 1000;

const checkSchema = {
  type: "object", required: ["kind"],
  properties: {
    kind: { enum: CHECK_KINDS }, path: { type: "string", maxLength: 200 }, columns: { type: "array", items: { type: "string", maxLength: 80 }, minItems: 1, maxItems: 40 },
    text: { type: "string", minLength: 1, maxLength: 200 }, field: { type: "string", maxLength: 120 }, equals: { type: ["string", "number", "boolean"] },
    minPassed: { type: "integer", minimum: 1 }, expected: { type: "integer" },
    command: { type: "array", minItems: 1, maxItems: 32, items: { type: "string", minLength: 1, maxLength: COMMAND_ARG_MAX } },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 600000 },
  },
};
/** JSON Schema of a sub-Bot spec, shown to the main Bot verbatim. validateSpec is the authority. */
export const SUB_BOT_SPEC_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema", title: "SubBotSpec", type: "object", additionalProperties: false,
  required: ["name", "duty", "instructions", "capabilities", "model", "tools", "folder", "trial"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 24, description: "按主能力起的短名，如 网页助手；不用某一件事的名字" },
    duty: { type: "string", minLength: 1, maxLength: 200, description: "一句话职责" },
    instructions: { type: "string", minLength: 1, maxLength: 4000, description: "子 Bot 的工作说明：做法、自检步骤、产物约定、禁止事项" },
    capabilities: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", pattern: CAPABILITY.source }, description: "能力标签，第一个是主能力" },
    model: { type: "object", required: ["instanceId", "model"], additionalProperties: false,
      properties: { instanceId: { type: "string" }, model: { type: "string" }, intensity: { type: "string" } } },
    tools: { type: "object", required: ["allow"], additionalProperties: false,
      properties: { allow: { type: "array", maxItems: 16, items: { type: "string" } }, deny: { type: "array", maxItems: 16, items: { type: "string" } } } },
    folder: { type: "string", description: "工作根目录，绝对路径，必须在授权范围内" },
    limits: { type: "object", additionalProperties: false, properties: {
      concurrency: { type: "integer", minimum: 1, maximum: 16 }, maxTokensPerTask: { type: "integer", minimum: 1000, maximum: 2_000_000 },
      reworkBudget: { type: "integer", minimum: 0, maximum: 5 }, idleReclaimMinutes: { type: "integer", minimum: 5, maximum: 10080 } } },
    trial: { type: "object", required: ["prompt", "checks"], additionalProperties: false, properties: {
      prompt: { type: "string", minLength: 1, maxLength: 2000, description: "试跑样例；用 {workspace} 指代试跑目录" },
      checks: { type: "array", minItems: 1, maxItems: 8, items: checkSchema } } },
    moniTools: { type: "array", maxItems: 8, items: { enum: MONI_SUB_TOOLS }, description: "可选：这个子 Bot 要用的 MonitorBot 执行工具（每次调用带任务键）" },
    temporary: { type: "object", required: ["ttlHours"], additionalProperties: false, description: "可选：临时子 Bot，ttlHours 小时后自动停用并收回全部授权",
      properties: { ttlHours: { type: "integer", minimum: 1, maximum: 720 } } },
  },
} as const;

export type Problems = string[];
const str = (v: unknown, min: number, max: number) => typeof v === "string" && !v.includes("\0") && v.trim().length >= min && v.length <= max;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: string[], where: string, out: Problems) => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) out.push(`${where}: 不支持的字段 ${k}`);
};

/** A workspace-relative path: no absolute path, no "..", no hidden control characters. */
export function safeRelative(p: unknown): string | undefined {
  if (typeof p !== "string" || !p.trim() || p.length > 200 || /[\0\r\n]/.test(p) || isAbsolute(p) || p.startsWith("~")) return;
  const n = normalize(p);
  if (n === "." || n.split(/[\\/]/).includes("..")) return;
  return n;
}

// The programs a frozen check command may start. No shell: arguments are passed as they are.
export const CHECK_RUNNERS = ["npm", "npx", "pnpm", "yarn", "node", "python3", "python", "pytest", "go", "cargo", "make", "uv", "deno", "bun"] as const;

/** A check command: argv from the runner list, no shell metacharacters, no path outside the workspace. */
export function validateCommand(raw: unknown): string[] | string {
  if (!Array.isArray(raw) || !raw.length || raw.length > 32) return "command 需要 1 到 32 个参数（字符串数组，不经 shell）";
  // R5 merge (real base): the main Bot writes inline checks such as `python3 -c "<one line>"`; a bare
  // "needs 1 to 32 arguments" never told it which argument was wrong, so it repeated the same plan 6 times.
  const bad = raw.findIndex(a => typeof a !== "string" || !a.length);
  if (bad >= 0) return `command[${bad}] 必须是非空字符串`;
  const long = raw.findIndex(a => (a as string).length > COMMAND_ARG_MAX);
  if (long >= 0) return `command[${long}] 太长（${(raw[long] as string).length} 个字符，最多 ${COMMAND_ARG_MAX}）：拆成几项更短的检查，或改用 json_field、file_contains`;
  const argv = raw as string[];
  if (!(CHECK_RUNNERS as readonly string[]).includes(argv[0]!)) return "command[0] 只能是 " + CHECK_RUNNERS.join("、");
  for (const a of argv) {
    if (/[\0\r\n]/.test(a)) return "command 参数不能含控制字符";
    const value = a.startsWith("-") ? a.replace(/^-+[^=]*=?/, "") : a;
    if (isAbsolute(value) || value.startsWith("~") || value.split(/[\\/]/).includes("..")) return "command 不能指向工作区之外：" + a.slice(0, 60);
  }
  return argv;
}

/**
 * UI P1-1: models often write a command as one string ("npm test"). Split a
 * plain string on spaces into argv; anything a shell would interpret (quotes,
 * pipes, redirects, variables) is left as it is and fails validation.
 */
export function splitCommand(raw: unknown): unknown {
  if (typeof raw !== "string" || /["'`\\|&;<>$(){}*?\n\r\0]/.test(raw)) return raw;
  const argv = raw.trim().split(/\s+/).filter(Boolean);
  return argv.length ? argv : raw;
}

const COMMAND_KINDS = new Set(["test_report", "exit_code"]);
// P2-1: at least one check must look at what was produced, not only that a file exists.
const CONTENT_KINDS = new Set(["csv_header", "svg_image", "html_element", "file_contains", "json_field", "test_report", "exit_code", "reply_contains"]);

export function validateChecks(raw: unknown, where: string, out: Problems, allowReply: boolean): Check[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 16) { out.push(`${where}: 需要 1 到 16 项检查`); return []; }
  const checks: Check[] = [];
  raw.forEach((c, i) => {
    const at = `${where}[${i}]`;
    if (!isObject(c) || !CHECK_KINDS.includes(c.kind as never)) { out.push(`${at}: 未知检查类型`); return; }
    const path = c.kind === "reply_contains" || COMMAND_KINDS.has(c.kind as string) ? "" : safeRelative(c.path);
    if (c.kind !== "reply_contains" && !COMMAND_KINDS.has(c.kind as string) && !path) { out.push(`${at}: path 必须是工作区内的相对路径`); return; }
    const command = COMMAND_KINDS.has(c.kind as string) ? validateCommand(splitCommand(c.command)) : [];
    if (typeof command === "string") { out.push(`${at}: ${command}`); return; }
    // Retest D P1-22: a test count printed by a script the sub-Bot writes is not independent evidence.
    if (c.kind === "test_report" && /^(?:npm|pnpm|yarn|bun|make)$/.test(command[0] ?? "")) {
      out.push(`${at}: test_report 要用直接的测试命令（npx vitest run、npx jest、node --test、pytest），不用 ${command[0]} 脚本；只看退出码可改用 exit_code`); return;
    }
    if (c.timeoutMs !== undefined && !(Number.isInteger(c.timeoutMs) && (c.timeoutMs as number) >= 1000 && (c.timeoutMs as number) <= 600_000)) {
      out.push(`${at}: timeoutMs 需在 1000 到 600000 之间`); return;
    }
    const timeout = c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs as number } : {};
    switch (c.kind) {
      case "file_exists": only(c, ["kind", "path"], at, out); checks.push({ kind: "file_exists", path: path! }); break;
      case "svg_image":
        only(c, ["kind", "path"], at, out);
        if (!/\.svg$/i.test(path!)) out.push(`${at}: svg_image 要检查 .svg 图片`);
        else checks.push({ kind: "svg_image", path: path! });
        break;
      case "html_element":
        only(c, ["kind", "path", "tag"], at, out);
        if (!/\.html?$/i.test(path!) || typeof c.tag !== "string" || !PAGE_ELEMENTS.has(c.tag))
          out.push(`${at}: html_element 要检查 HTML 文件中的 ${[...PAGE_ELEMENTS].join("、")} 元素`);
        else checks.push({ kind: "html_element", path: path!, tag: c.tag });
        break;
      case "csv_header": {
        only(c, ["kind", "path", "columns"], at, out);
        const columns = Array.isArray(c.columns) ? c.columns.filter(x => str(x, 1, 80)).map(x => (x as string).trim()) : [];
        if (!columns.length || columns.length !== (c.columns as unknown[]).length || columns.length > 40) out.push(`${at}: columns 需要 1 到 40 个非空列名`);
        else checks.push({ kind: "csv_header", path: path!, columns });
        break;
      }
      case "file_contains":
        only(c, ["kind", "path", "text"], at, out);
        if (!str(c.text, 1, 200)) out.push(`${at}: text 需要 1 到 200 字`); else checks.push({ kind: "file_contains", path: path!, text: c.text as string });
        break;
      case "json_field":
        only(c, ["kind", "path", "field", "equals"], at, out);
        if (!str(c.field, 1, 120) || !/^[\w-]+(?:\.[\w-]+)*$/.test(c.field as string) || !["string", "number", "boolean"].includes(typeof c.equals))
          out.push(`${at}: 需要 field（点分路径）和 equals`);
        else checks.push({ kind: "json_field", path: path!, field: c.field as string, equals: c.equals as string | number | boolean });
        break;
      case "test_report":
        only(c, ["kind", "command", "minPassed", "timeoutMs"], at, out);
        // R6 P0-2: a report with no passed test proves nothing.
        if (c.minPassed !== undefined && !(Number.isInteger(c.minPassed) && (c.minPassed as number) >= 1)) out.push(`${at}: minPassed 必须是正整数`);
        else checks.push({ kind: "test_report", command, ...timeout, ...(c.minPassed !== undefined ? { minPassed: c.minPassed as number } : {}) });
        break;
      case "exit_code":
        only(c, ["kind", "command", "expected", "timeoutMs"], at, out);
        if (c.expected !== undefined && !Number.isInteger(c.expected)) out.push(`${at}: expected 必须是整数`);
        else checks.push({ kind: "exit_code", command, ...timeout, ...(c.expected !== undefined ? { expected: c.expected as number } : {}) });
        break;
      case "reply_contains":
        only(c, ["kind", "text"], at, out);
        if (!allowReply) out.push(`${at}: 任务验收不能依据子 Bot 的回复，只能检查工作区产物`);
        else if (!str(c.text, 1, 200)) out.push(`${at}: text 需要 1 到 200 字`);
        else checks.push({ kind: "reply_contains", text: c.text as string });
        break;
    }
  });
  if (checks.length && !checks.some(c => CONTENT_KINDS.has(c.kind)))
    out.push(`${where}: 至少要有一项检查产物内容或运行结果（csv_header、svg_image、html_element、file_contains、json_field、test_report、exit_code），不能只有 file_exists`);
  return checks;
}

export function within(root: string, path: string) {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes(".."));
}

/** A tool pattern is covered when the authorized list holds it or a wildcard over it. */
export function toolCovered(tool: string, authorized: string[]) {
  return authorized.some(a => a === tool || (a.endsWith("*") && tool.startsWith(a.slice(0, -1))));
}

export interface SpecContext { scope: AuthorizedScope; models: ModelChoice[] }

/**
 * Validate a spec the main Bot proposed. Name and duty are required; tools and
 * folder may not exceed the PA-02 authorized scope; the model must be one of
 * the available, allowed models. Returns the normalized spec or the problems.
 */
export function validateSpec(raw: unknown, ctx: SpecContext): { spec: SubBotSpec } | { problems: Problems } {
  const out: Problems = [];
  if (!isObject(raw)) return { problems: ["子 Bot 规格必须是 JSON 对象"] };
  only(raw, Object.keys(SUB_BOT_SPEC_SCHEMA.properties), "spec", out);
  if (!str(raw.name, 1, 24) || /[\p{Cc}\p{Cf}]/u.test(String(raw.name))) out.push("name 必填，1 到 24 字，不含控制字符");
  if (!str(raw.duty, 1, 200)) out.push("duty（职责）必填，1 到 200 字");
  if (!str(raw.instructions, 1, 4000)) out.push("instructions 必填，1 到 4000 字");
  const caps = Array.isArray(raw.capabilities) ? raw.capabilities : [];
  if (!caps.length || caps.length > 8 || !caps.every(c => typeof c === "string" && CAPABILITY.test(c)) || new Set(caps).size !== caps.length)
    out.push("capabilities 需要 1 到 8 个不重复的标签（小写字母、数字、连字符）");
  const m = raw.model;
  let model: ModelChoice | undefined;
  if (!isObject(m) || typeof m.instanceId !== "string" || typeof m.model !== "string" || (m.intensity !== undefined && typeof m.intensity !== "string"))
    out.push("model 需要 instanceId 和 model");
  else {
    model = ctx.models.find(x => x.instanceId === m.instanceId && x.model === m.model && (x.intensity ?? "") === ((m.intensity as string | undefined) ?? ""));
    if (!model) out.push(`model 不在允许列表内：${m.instanceId}/${m.model}`);
  }
  const t = raw.tools;
  let tools: SubBotSpec["tools"] | undefined;
  if (!isObject(t) || !Array.isArray(t.allow) || (t.deny !== undefined && !Array.isArray(t.deny))) out.push("tools 需要 allow 列表");
  else {
    only(t, ["allow", "deny"], "tools", out);
    const allow = [...new Set((t.allow as unknown[]).map(selector))], deny = [...new Set(((t.deny ?? []) as unknown[]).map(selector))];
    const bad = [...allow, ...deny].filter(x => typeof x !== "string" || !TOOL.test(x) || !SELECTOR.test(x));
    if (bad.length) out.push("tools 里有无效的工具名（只能写 native:名称、native:* 或 mcp:服务:名称）：" + bad.map(String).join(",").slice(0, 120));
    else {
      const wider = (allow as string[]).filter(x => !toolCovered(x, ctx.scope.tools));
      if (wider.length) out.push("tools.allow 超出授权范围：" + wider.join(","));
      // R6 (real base, kiro-cli): native tools are all-or-nothing. kiro, codex, claude, opencode and most CLI
      // engines refuse a narrowed native selection ("native tool selection is not supported by this engine"),
      // so every trial of a sub-Bot with allow ["native:read"] or deny ["native:bash"] failed. The fixed folder
      // (cwd) and the server-answered permission cards are the boundary, not the native tool list.
      // shortcut: native narrowing is dropped for every engine; keep it per engine once OpenMausBot reports
      // tool-scope support in /api/instances.
      const allNative = toolCovered("native:*", ctx.scope.tools);
      const keep = (x: string) => !allNative || !x.startsWith("native:");
      tools = { allow: [...(allow as string[]).filter(keep), ...(allNative ? ["native:*"] : [])].sort(),
        deny: [...new Set([...(deny as string[]).filter(keep), ...ALWAYS_DENY])].sort() };
    }
  }
  let folder: string | undefined;
  if (typeof raw.folder !== "string" || !isAbsolute(raw.folder) || /[\0\r\n]/.test(raw.folder)) out.push("folder 必须是绝对路径");
  else {
    folder = resolve(raw.folder);
    if (!ctx.scope.folders.some(f => within(f, folder!))) out.push("folder 超出授权范围");
  }
  const l = raw.limits === undefined ? {} : raw.limits;
  const limits = { ...LIMIT_DEFAULTS };
  if (!isObject(l)) out.push("limits 必须是对象");
  else {
    only(l, Object.keys(LIMIT_DEFAULTS), "limits", out);
    const range: Record<keyof SubBotLimits, [number, number]> = { concurrency: [1, 16], maxTokensPerTask: [1000, 2_000_000], reworkBudget: [0, 5], idleReclaimMinutes: [5, 10080] };
    for (const k of Object.keys(range) as (keyof SubBotLimits)[]) {
      if (l[k] === undefined) continue;
      const v = l[k];
      if (!Number.isInteger(v) || (v as number) < range[k][0] || (v as number) > range[k][1]) out.push(`limits.${k} 需在 ${range[k][0]} 到 ${range[k][1]} 之间`);
      else limits[k] = v as number;
    }
  }
  const tr = raw.trial;
  let trial: SubBotSpec["trial"] | undefined;
  if (!isObject(tr) || !str(tr.prompt, 1, 2000)) out.push("trial 需要 prompt（试跑样例）和 checks");
  else {
    only(tr, ["prompt", "checks"], "trial", out);
    const checks = validateChecks(tr.checks, "trial.checks", out, true);
    if (checks.length > 8) out.push("trial.checks 最多 8 项");
    trial = { prompt: (tr.prompt as string).trim(), checks };
  }
  const mt = raw.moniTools === undefined ? [] : raw.moniTools;
  const moniTools = Array.isArray(mt) ? [...new Set(mt.filter((x): x is string => typeof x === "string"))].sort() : [];
  if (!Array.isArray(mt) || mt.length > 8 || moniTools.some(x => !MONI_SUB_TOOLS.includes(x)) || moniTools.length !== mt.length)
    out.push("moniTools 只能从这些里选（不重复）：" + MONI_SUB_TOOLS.join(","));
  const tmp = raw.temporary;
  let temporary: SubBotSpec["temporary"];
  if (tmp !== undefined) {
    if (!isObject(tmp) || !Number.isInteger(tmp.ttlHours) || (tmp.ttlHours as number) < 1 || (tmp.ttlHours as number) > MAX_TTL_HOURS)
      out.push(`temporary 写 {"ttlHours": 1 到 ${MAX_TTL_HOURS} 的整数}`);
    else { only(tmp, ["ttlHours"], "temporary", out); temporary = { ttlHours: tmp.ttlHours as number }; }
  }
  if (out.length || !model || !tools || !folder || !trial) return { problems: out.length ? out : ["规格不完整"] };
  return { spec: { name: (raw.name as string).trim(), duty: (raw.duty as string).trim(), instructions: (raw.instructions as string).trim(),
    capabilities: caps as string[], model: { instanceId: model.instanceId, model: model.model, ...(model.intensity ? { intensity: model.intensity } : {}) },
    tools, folder, limits, trial, ...(moniTools.length ? { moniTools } : {}), ...(temporary ? { temporary } : {}) } };
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (isObject(v)) return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])]));
  return v;
}
export const specHash = (spec: SubBotSpec) => createHash("sha256").update(JSON.stringify(canonical(spec))).digest("hex");

/** The sub-Bot's system prompt. The fixed rules come first and cannot be overridden by the spec. */
export function soulOf(spec: SubBotSpec) {
  return [
    `你是 moni 管理的子 Bot「${spec.name}」。职责：${spec.duty}`,
    "固定规则：只在每项任务给出的工作目录里读写；不创建、不调度其他 Bot；不改验收标准；做不到就如实说明，不要声称完成。",
    "工作说明：", spec.instructions,
  ].join("\n");
}

export const upstreamModel = (m: ModelChoice) => {
  const [kind, value] = (m.intensity ?? "").split(":");
  return { instanceId: m.instanceId, model: m.model, ...(kind && value ? { [kind]: value } : {}) };
};

/**
 * The main Bot's instruction for designing and assigning sub-Bots. It is sent
 * as the opening of every planning request (a dedicated thread per plan), so
 * the main Bot's chat prompt, shared with the user's own Bots, stays unchanged.
 */
export const MAIN_BOT_GUIDE = `你是主 Bot moni，负责把任务分配给子 Bot。用户不能直接联系子 Bot，所有执行都由你安排、由服务端创建子 Bot。

何时复用：已有子 Bot 的主能力与任务一致、目录在其工作根目录内、所需工具不超过它的工具范围时，复用它（capability 写它的主能力，subBot 写 null）。
何时新建：没有能力匹配的子 Bot，或已有子 Bot 的工具或目录不够时，设计一个新的（subBot 写完整规格）。不要为一次性的小差别新建；同一能力只保留一个子 Bot。
参数怎么定：
- name：按主能力起，说它干哪类活，如“网页助手”“表格导出助手”“写代码助手”。不要用这一件事的名字（如“记事本网页”“五子棋”）：同一能力的活以后都复用它，名字要对它们都贴切。duty：一句话职责，也按这类活写。
- instructions：写清做法、产物放在哪里、完成前的自检步骤（逐项对照需求核对产物，例如表头列名、测试是否全部通过），以及禁止事项。写明两条：写文件用文件写入工具，不用 shell 的 >、tee、mkdir、cp；核对产物用读文件工具读回来看，不写临时脚本（python3 -c、node -e）核对。这两类 shell 命令每次都要主人点同意。
- capabilities：小写连字符标签，第一个是主能力，如 csv-export。
- model：只能从“可用模型”里选。要读写文件或跑命令选 CLI 引擎；纯文字可选 API 模型。
- tools：allow 写 ["native:*"]，本机工具只能整组开（多数 CLI 引擎不支持只开一部分），范围靠工作目录和权限卡片；agents 与 browser 工具服务端一律禁止。
- moniTools（可选，不需要就不写）：子 Bot 要用的 MonitorBot 执行工具。test_run 交付前按验收检查自检；data_query 只查本机监控记录（需已有 query 授权，source 必须用登记编号，不能用平台名。GitHub 监控只记提交编号，不能取提交内容。缺权限先汇报受阻，禁止靠反复调用、写文件或改验收绕过）；api_call 调主人登记的接口；sandbox_exec 在沙箱里跑命令；pr_create 把仓库改动提交到评审分支；asset_search 找现成的规则和采集器。
- folder：工作根目录，必须在“授权目录”内，通常就用授权目录本身。
- temporary（可选）：只为一件事临时用的子 Bot 写 {"ttlHours":N}（1-720），到期自动停用并收回全部授权；长期用的不写。
- limits：concurrency 1-16（默认 4，同时执行的任务数，超出的排队）；maxTokensPerTask（默认 200000）；reworkBudget 0-5（默认 2）；idleReclaimMinutes（默认 1440）。
- trial：一个能在几十秒内完成的试跑样例，prompt 里用 {workspace} 指代试跑目录。试跑目录一开始是空的：prompt 要先让子 Bot 在 {workspace} 里写好输入文件（写明内容），不要引用别处或不存在的文件；checks 只查 prompt 里写明要产出的文件和原样文字，不猜子 Bot 的措辞。试跑只读写文件、不运行命令：试跑时没人点同意，要确认的操作会让试跑失败。试跑通过才会派活。
每项验收只核对一个用户需要的结果，已检查文件内容就不再单独检查它存在。不要为验收增加用户没要的报告、字段或固定措辞。修改监控等外部状态必须有授权的操作和独立读回依据，写入目标值的本地文件无法证明已生效。缺少这项能力时如实说明限制，不得把改配置改成写文件。
验收条件（acceptance.checks）由你按需求写，服务端独立检查工作区产物，不看子 Bot 的自述；路径相对任务工作区。可用检查：
file_exists{path}、svg_image{path}、csv_header{path,columns}、file_contains{path,text}、json_field{path,field,equals}、test_report{command,minPassed}、exit_code{command,expected}。command 是参数数组（不经 shell，第一个只能是 npm、npx、pnpm、yarn、node、python3、pytest、go、cargo、make 等），服务端在任务工作区根目录的沙箱里自己运行它（brief 让子 Bot 把项目放进子目录时，命令要指过去，如 ["npx","vitest","run","--root","calc"] 或 ["node","--test","calc/"]）：test_report 读 vitest/jest 的 JSON 报告或 node --test 的 pass/fail 汇总，要直接调用运行器（如 ["npx","vitest","run"]、["node","--test"]），服务端让它把报告写进只有自己读的文件；exit_code 看它的退出码。
测试和配置文件在第一次验收时冻结，之后改动直接判不通过。要独立核对产物，可在 acceptance.files 里写检查脚本 [{"name":"check.mjs","content":"..."}]（最多 4 个），命令用 {checks}/check.mjs 引用，子 Bot 改不了它。
生成 SVG 图片时用 {"kind":"svg_image","path":"实际文件名.svg"}，服务端会解析图片，核对 SVG 根元素、命名空间、有效 viewBox 和图形。请在简报中要求写好文件后直接交付，不运行检查命令，无需另写检查脚本。不要用 file_contains 检查格式标记（如 <svg、viewBox、HTML 标签），它只用于用户明确指定的文字。
网页用 {"kind":"html_element","path":"index.html","tag":"script"} 查元素（可选 ${[...PAGE_ELEMENTS].join("、")}），另核对用户要的实际功能。CSV 表头用 csv_header，不要再用 file_contains 查自己设计的列名。用户只说“可以”且前文没有具体目标时，直接用 ask 问清要做什么，不能创建需求待确认文件。
至少要有一项检查产物内容或运行结果，不能只有 file_exists。file_contains 只查交付的产物里本来就该有的文字（需求要写进产物的值、标题、列名），这段文字要在需求或输入文件里原样出现，不要猜（没读到输入就用检查脚本核对结果本身）。不要让子 Bot 把需求、原表或主人的原话抄进别的文件（如 input.csv、核对说明.md），也不要检查这种抄写：它证明不了结果对不对，抄的格式稍有不同还会扣下正确的结果。任何检查都不能把"不存在""没算出"这类没做成的说法当通过条件：做不了时由子 Bot 在汇报里说。
需求说"先问我"而还没有回答时，不猜选项：只检查各个选项共有的部分；回答会作为新一版需求再规划。
任务说明（brief）：子 Bot 只看得到你写的说明，看不到主会话。需求里附了主会话的对话时，先弄清用户最后那句话指什么，再写说明：
- goal：要做什么，一两句，写成子 Bot 能直接照做的话。合并仍有效的要求和本次修改，保留必要的输入、精确值和边界。不要转发对话记录、无关话题或其他任务。
- 用户只补了一句时，把前文已确定的对象、范围和本次要采取的行动写进 goal。说明已知的阻碍、允许做什么、还缺什么授权。子 Bot 只读这一份说明就应能动手。
- 试跑样例只放在 subBot.trial。交付物名称、地址和字段取值在 brief 和 acceptance 中要一致。生成配置和实际启用服务是两件事，说明分别需要哪些证据，无法核实时如实报告。
- userWords：用户的原话，逐字照抄最关键的几句，一个字不改（数组）。只抄用户自己说的，不抄你（moni）说过的话；服务端会逐句核对出处，对不上的只算你的理解。
- context：对话里和这件事有关的背景（用户说过的要求、你答应过的做法）。
- deliverable：产物是什么、文件名、放在任务工作区哪里。
- done：怎么算做完，和 acceptance.checks 一一对应。
- limits：产物写在任务工作区里。用户点名的、在任务工作区外的文件（如主人给了绝对路径的 bills.csv），让子 Bot 按那个绝对路径直接读或写——引擎每次会单独问主人同意，folder 仍是任务工作区；不要反过来让主人把文件挪进工作区，也不要为此申请扩大目录。做不到时当场说一句原因（D15）。写明这次不做什么。有并行任务时，只写清本任务可改的范围。
title：给主人看的短标题，不超过 16 个字，概括这件事，不要用“可以”“好的”这类回话。标题用主人的话，不写「用户」。
对话和需求里看不出要做什么、写不出 goal 和 done 时，不要编，也不要派活：直接组织一张提问卡放到主会话，ask 写简短的问题。
${QUESTION_CARD_GUIDE}
只回复一个 \`\`\`json 代码块，不要别的文字。`;

export const PLAN_SCHEMA_HINT = `{"title":"短标题","capability":"主能力标签","subBot":null 或 SubBotSpec,"brief":{"goal":"…","context":"…","userWords":["…"],"deliverable":"…","done":"…","limits":"…"},"acceptance":{"checks":[...],"reworkBudget":2,"files":[{"name":"check.mjs","content":"..."}]（可选）}}；信息不够时只回 {"ask":"问题","card":{"context":"不同选项的影响","choices":["具体回答一","具体回答二"]}} 或 {"ask":"问题","card":{"placeholder":"填写示例"}}`;

/**
 * R9 + D3 (roles plan): a sub-Bot's question goes to the main Bot first. It may answer only from three places the
 * owner already said things in (the task's requirement text, a preference, a decision already 'auto') and must name
 * the one it used and quote it; anything else, and every choice the owner must make, goes on to the owner.
 */
const DECISION_GUIDE = "先对照主人原话、已回答的问题和本版有效授权。同一选择不要再问。“已授权相同读取”仅限原操作按原参数再读，不可扩大范围或改写。范围内的实现方式、文件读回和自检由你安排，保留原目标和交付时间。" +
  "卡片回答只解释原问题，口头同意和单次操作都不能扩权。需要新权限时只走正式授权，不要用提问代替授权，拒绝或撤销后不可换名重试。";
function decisionContext(grants?: readonly string[], accessLimit?: string) {
  return [DECISION_GUIDE, ...(accessLimit ? [accessLimit] : []), ...(grants === undefined ? [] : ["本版执行者当前的额外授权（仅供核对，不可当作主人原话，执行时重新校验）", ...(grants.length ? grants : ["无"])])];
}

export const ANSWER_GUIDE = `你是主 Bot moni。你交给子 Bot 的任务里，子 Bot 停下来问了一个问题。
你只能用下面列出的出处替主人答：任务需求原文、主人的偏好、主人以前的决定。答案写成子 Bot 能直接照做的一两句话，不要编主人没说过的话。
每个答案都要写明出处：source.kind 和 source.id 照抄出处前面方括号里的两项，source.quote 是那条出处里能回答这个问题的原话，逐字摘抄、不改一个字。
出处里都没有答案，或者要主人自己拿主意（选方案、花钱、删除、对外发送、改验收标准、改提醒条件或提醒对象、扩权限、合并代码、上线发布）时，交给主人答。
每个答案还要写 touches：这个问题或你的答案是否涉及合并代码、上线发布、扩权限、改提醒条件、改提醒对象、给子 Bot 加工具之一；涉及就写那一项的名字，不涉及写 null。涉及时不要答，交给主人。
${QUESTION_CARD_GUIDE}
只回复一个 \`\`\`json 代码块：能答 {"answer":"…","touches":null,"source":{"kind":"spec","id":"spec","quote":"…"}}；要主人答 {"owner":"交还原因","card":{"title":"用自己的话问主人","context":"选择的影响","choices":["具体回答一","具体回答二"]}}。`;
/** Roles review P2-7: what moni says the question touches, when it names one of the ALWAYS_CONFIRM matters. */
export const TOUCHES_OWNER = "涉及每次都要你自己定的事，交给你答";

/**
 * D3: one place moni may answer from. id is what the reply names; text is what moni reads (and, for a preference or a
 * decision, the whole text the quote must be in). P0-01: a spec source carries the owner's registered pieces
 * (provenance.ts); the quote is checked against their whole copy, never against text, which may be cut. asked: the
 * sub-Bot's question, so the answer can be held against its options.
 */
export interface AnswerSource { kind: "spec" | "preference" | "decision"; id: string; label: string; text: string;
  pieces?: readonly TaskSource[]; asked?: { title: string; options: readonly string[] } }
/** P0-01: the label of an answer that rests on a proposal of moni the owner agreed to (「可以」), not on the owner's words. */
export const PROPOSAL_LABEL = "你同意过的 moni 提议";
export interface ProxiedAnswer { answer: string; source: AnswerSource; quote: string }

export function answerPrompt(input: { spec: string; brief?: string; question: string; options: readonly string[]; accessLimit?: string; grants?: readonly string[]; sources?: readonly AnswerSource[] }) {
  const sources = input.sources ?? [{ kind: "spec" as const, id: "spec", label: "任务需求原文", text: input.spec }];
  return [ANSWER_GUIDE, ...decisionContext(input.grants, input.accessLimit), "", "任务说明（你写给子 Bot 的，帮你看懂任务，不是出处）：", input.brief || "（没有单独的说明，见下面的需求）", "",
    "出处：", ...sources.map(s => `[${s.kind} ${s.id}] ${s.label}：\n${s.text}`), "",
    "子 Bot 的问题：", input.question, ...(input.options.length ? ["它给的选项：", ...input.options.map(o => "- " + o)] : [])].join("\n");
}

/** 2026-12-17: what is wrong with a title moni wrote (1-24 characters, not a bare reply such as「可以」). */
export function titleProblems(title: string): string[] {
  if (!title || [...title].length > 24) return ["title 需为 1 到 24 个字"];
  return needsName(title) ? ["title 要概括这件事要做什么，不要用「可以」「好的」这类回话"] : [];
}

/** 2026-12-17: moni names a task from what it is about (the requirement and the brief), when the plan gave no name. */
export function titlePrompt(input: { spec: string; brief?: string }) {
  return ["给下面这件任务起一个给主人看的短标题：不超过 16 个字，说清要做什么。",
    "需求里附了主会话的对话时，先弄清用户最后那句话指什么（比如「可以」是在答应哪件事），按那件事起名。不要用「可以」「好的」这类回话，不要编号和引号。",
    "只回复一个 ```json 代码块：{\"title\":\"……\"}", "",
    ...(input.brief ? ["任务说明：", input.brief.slice(0, 2000), ""] : []), "需求：", input.spec.slice(0, 6000)].join("\n");
}
export function parseTitle(text: string): { ok: string } | { problems: Problems } {
  const raw = extractJson(text);
  if (!isObject(raw) || typeof raw.title !== "string") return { problems: ["回复里没有 {\"title\":\"…\"}" + jsonProblem(text)] };
  const title = raw.title.replace(/[\0-\x1f]/g, "").replace(/^[「『"“]+|[」』"”]+$/g, "").trim();
  const problems = titleProblems(title);
  return problems.length ? { problems } : { ok: title };
}

/** Explain why the task stopped, without prompting for a decision. */
export function plainPrompt(input: { title: string; said: string; why: string }) {
  return ["任务没完成，验收也没通过。用一句话说清未完成的具体原因，不要求用户做选择。",
    "请用你自己的话写一句给主人看的结论：只说明缺了什么、哪一步没做完，不引导用户点按钮。只写一句，不超过 60 个字，不要链接和代码，不要复述「子 Bot 说」。",
    "只回复一个 ```json 代码块：{\"plain\":\"……\"}", "", "任务：" + input.title, "子 Bot 的原话：" + input.said, "验收没通过：" + input.why].join("\n");
}
export function parsePlain(text: string): { ok: string } | { problems: Problems } {
  const raw = extractJson(text);
  if (!isObject(raw) || typeof raw.plain !== "string") return { problems: ["回复里没有 {\"plain\":\"…\"}" + jsonProblem(text)] };
  const line = raw.plain.replace(/[\0-\x1f]/g, "").trim();
  const problems = plainProblems(line);
  return problems.length ? { problems } : { ok: line };
}

const squash = (s: string) => s.normalize("NFC").replace(/[\s"“”「」『』'‘’]/g, "");
/** Final sentence for a proxy answer that names no source it can be checked against (D3: 给不出出处就当答不了). */
export const NO_SOURCE = "给不出能核对的出处，交给你答";

export function parseAnswer(text: string, sources?: readonly AnswerSource[], options?: readonly string[]): { ok: ProxiedAnswer | { answer: string } | { owner: string; card?: QuestionCard } } | { problems: Problems } {
  const raw = extractJson(text);
  if (!isObject(raw)) return { problems: ["回复里没有可解析的 JSON 对象" + jsonProblem(text)] };
  const clean = (v: unknown) => typeof v === "string" ? v.replace(/[\0-\x08\x0b-\x1f]/g, "").trim() : "";
  const answer = clean(raw.answer), owner = clean(raw.owner);
  if (answer && !owner) {
    if (answer.length > 1000) return { problems: ["answer 最多 1000 字"] };
    if (!sources) return { ok: { answer } };
    // Roles review P2-7: a second check besides the server's own word lists: moni names what the question touches;
    // naming any ALWAYS_CONFIRM matter (or leaving it out) sends it to the owner (红线 1).
    if (!("touches" in raw)) return { problems: ["touches 必填：涉及就写那一项的名字，不涉及写 null"] };
    if (raw.touches !== null && clean(raw.touches) && !/^(null|none|无|不涉及)$/i.test(clean(raw.touches))) return { ok: { owner: TOUCHES_OWNER } };
    // D3: the source must be one of the listed places and the quote must be in it, word for word.
    const s = isObject(raw.source) ? raw.source : {};
    const quote = clean(s.quote);
    const found = sources.find(x => x.kind === clean(s.kind) && x.id === clean(s.id));
    if (!found || squash(quote).length < 2 || quote.length > 200) return { ok: { owner: NO_SOURCE } };
    if (found.kind !== "spec") return squash(found.text).includes(squash(quote)) ? { ok: { answer, source: found, quote } } : { ok: { owner: NO_SOURCE } };
    // P0-01 (design 4.3): the owner's words only, and the whole clause around the quote must say the same thing. A spec
    // source built by hand (no pieces) is one statement of the owner's; answerSources only ever builds it from the
    // registered pieces, never from the mixed requirement text.
    const pieces: readonly TaskSource[] = found.pieces ?? [{ revision: 1, seq: 1, kind: "task_request", id: found.id, version: "1", speaker: "user", role: "requirement",
      body: found.text, requirementKey: "k", subjectProject: "", supersedes: [], confirms: null, key: found.id, confirmed: false, superseded: false }];
    const checked = checkQuote(quote, pieces, found.asked && { ...found.asked, answer });
    if ("refused" in checked) return { ok: { owner: checked.refused === "不在主人自己说过的话里" ? NO_SOURCE : `${NO_SOURCE}：${checked.refused}` } };
    if (!found.pieces) return { ok: { answer, source: found, quote: checked.ok.quote } };
    const piece = checked.ok.source;
    return { ok: { answer, quote: checked.ok.quote, source: { kind: "spec", id: piece.key.slice(0, 100),
      label: piece.role === "proposal" ? PROPOSAL_LABEL : found.label, text: piece.body.length > 4000 ? piece.body.slice(0, 3999) + "…" : piece.body } } };
  }
  if (owner && !answer) {
    const card = readQuestionCard(raw.card, options);
    return { ok: { owner: owner.slice(0, 300), ...(card ? { card } : {}) } };
  }
  return { problems: ["只能给 answer 或 owner 其中一个"] };
}

/**
 * R9: the parts of a task brief, in the order the sub-Bot reads them. P2: the user's own words come right after the
 * goal; the goal stays the first line, because the task list and the sub-session show it as the task's one line.
 */
export const BRIEF_PARTS = [["goal", "要做什么"], ["userWords", "用户原话"], ["unverified", "moni 的理解（不是用户原话）"], ["context", "对话里的背景"],
  ["deliverable", "产物和位置"], ["done", "怎么算做完"], ["limits", "限制"]] as const;
const ATTRIBUTED = "用户原话";
/** P0-01: the label 用户原话 is the server's; a model that writes it into its own text gets moni's label instead. */
const unattributed = (s: string) => s.replace(new RegExp(`${ATTRIBUTED}\\s*[:：]`, "g"), "moni 的理解（不是用户原话）：");
/**
 * P0-01 (design 4.3): which of the plan's userWords the owner really said. Each must be one clause of the owner's own
 * registered words (provenance.ts checkQuote: their whole copy, negation and conditions included), and the clause the
 * server holds is what the brief shows. Without the registered words (quotes undefined) nothing can be checked, so
 * every one of them is moni's understanding, never 用户原话.
 */
export function attributeWords(words: unknown, quotes?: readonly TaskSource[]): { userWords: string[]; unverified: string[] } {
  const list = Array.isArray(words) ? words.map(w => typeof w === "string" ? w : isObject(w) && typeof w.quote === "string" ? w.quote : "")
    .map(w => w.replace(/[\0-\x08\x0b-\x1f]/g, "").trim()).filter(Boolean) : [];
  const userWords: string[] = [], unverified: string[] = [];
  for (const w of list) {
    const checked = quotes ? checkQuote(w, quotes) : undefined;
    // R2b: a proposal the owner agreed to with 「可以」 backs a proxy answer, but it is moni's wording, not 用户原话.
    if (checked && "ok" in checked && checked.ok.source.speaker === "user") { if (!userWords.includes(checked.ok.quote)) userWords.push(checked.ok.quote); }
    else unverified.push(w);
  }
  return { userWords, unverified };
}
/** R9: a structured brief as the text the sub-Bot gets and the owner reads in the sub-session. */
export function briefText(raw: Record<string, unknown>, quotes?: readonly TaskSource[]): string {
  const words = attributeWords(raw.userWords, quotes);
  const fields: Record<string, unknown> = { ...raw, userWords: words.userWords, unverified: words.unverified };
  return BRIEF_PARTS.flatMap(([key, label]) => {
    const v = fields[key];
    const value = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map(x => `「${x.trim()}」`).join(" ")
      : typeof v === "string" ? v.trim() : "";
    return value ? [`${label}：${key === "userWords" ? value : unattributed(value)}`] : [];
  }).join("\n");
}

// R6 P0-2: scripts the main Bot writes for the verifier, stored outside the workspace.
export interface CheckFile { name: string; content: string }
const CHECK_FILE_NAME = /^[A-Za-z0-9][\w.-]{0,63}$/;
export const CHECK_FILE_MAX = 20_000;

/** Validate acceptance.files and that every {checks}/name a command uses is one of them. */
export function validateCheckFiles(raw: unknown, checks: Check[], out: Problems): CheckFile[] {
  const files: CheckFile[] = [];
  if (raw !== undefined) {
    if (!Array.isArray(raw) || raw.length > 4) out.push("acceptance.files 最多 4 个文件");
    else raw.forEach((f, i) => {
      if (!isObject(f) || typeof f.name !== "string" || !CHECK_FILE_NAME.test(f.name) || f.name.includes("..") ||
          typeof f.content !== "string" || !f.content.length || f.content.length > CHECK_FILE_MAX || f.content.includes("\0"))
        out.push(`acceptance.files[${i}] 需要 name（字母数字._-）和 content（1 到 ${CHECK_FILE_MAX} 字）`);
      else if (files.some(x => x.name === f.name)) out.push(`acceptance.files[${i}] 重名：${f.name}`);
      else files.push({ name: f.name, content: f.content });
    });
  }
  for (const c of checks) {
    if (c.kind !== "test_report" && c.kind !== "exit_code") continue;
    for (const a of c.command) for (const m of a.matchAll(/\{checks\}\/([^\s/=]+)/g))
      if (!files.some(f => f.name === m[1])) out.push(`命令引用的验收脚本 ${m[1]} 不在 acceptance.files 里`);
    if (c.command.some(a => a.includes("{checks}") && !/\{checks\}\/[^\s/=]+/.test(a))) out.push("{checks} 后面要跟脚本文件名");
  }
  return files;
}

/** scorecard: D7 评价账 in words, a reference for choosing; the plan never picks a sub-Bot by these numbers alone. */
export interface ExistingBot { capability: string; name: string; duty: string; version: number; folder: string; tools: string[]; scorecard?: string }

/** R5 line U: what a monitor's plan must add to the guide. */
export const monitorGuide = (everyMinutes: number) =>
  `这是一项持续监控：子 Bot 只需要把要监控的检查准备好并跑通一次。之后服务端每 ${everyMinutes} 分钟自己重跑 acceptance.checks 里的 exit_code 或 test_report 命令（不再调用任何 Bot），结果变化时提醒主人。` +
  "以上是通用命令监控的能力。公开 GitHub 指定分支的每日提交简报另有主会话专用入口 githubDailyAt，不能降级为变化提醒，也不需要连接本地数据源。" +
  "验收必须直接读取当时的真实业务数据，不能只运行固定样例或验证脚本逻辑。不要生成、覆盖或改写业务数据。子 Bot 负责准备脚本，由服务端执行。"+
  "在 acceptance 里另填 watchCommand，用户指定执行命令时逐字摘录这条命令，否则填 null。指定命令必须作为 checks 中独立的 exit_code 或 test_report 直接执行，不能只放在 brief、trial 或 {checks} 脚本里。按退出码判断时直接用 exit_code，不需要另写测试套件。";

/** A monitor's plan must leave the server a command it can re-run. */
export function monitorProblems(checks: Check[], command?: unknown, sources: readonly TaskSource[] = []): Problems {
  const runs = checks.filter(c => c.kind === "exit_code" || c.kind === "test_report");
  if (!runs.length) return ["持续监控的 acceptance.checks 至少要有一项 exit_code 或 test_report（服务端会定时重跑它）"];
  // A verifier may legitimately check live data itself. When it is the only
  // runner, require the planner to account for the owner's command explicitly.
  if (command === undefined && runs.every(c => c.command.some(a => a.includes("{checks}"))))
    return ["请填写 acceptance.watchCommand，用户指定的命令必须直接执行。仅在未指定命令时填 null，并确保每次读取当前数据，不能只测固定样例。"];
  if (command == null) return [];
  if (typeof command !== "string" || !command.trim() || !sources.some(s =>
    s.speaker === "user" && s.role === "requirement" && !s.superseded && s.body.includes(command)))
    return ["watchCommand 只能逐字引用本次要求里的命令，用户没指定时填 null"];
  return runs.some(c => c.command.join(" ") === command) ? [] :
    ["acceptance.checks 必须直接运行指定的 watchCommand，不能用样例测试替代业务检查"];
}

/** D2: a triage.run task goes to the 研判 capability only; without such a sub-Bot one is designed under it. */
export const triageGuide = (capability: string) =>
  `这是一项例外研判（triage.run）：capability 必须写 ${capability}。已有主能力为 ${capability} 的子 Bot 就复用它（subBot 写 null）；` +
  `没有就按组队权设计一个，名字叫「核查助手」，capabilities 第一个写 ${capability}，职责是“规则判不了的事，去查清楚、带上证据交回，不能把规则判出的风险改成正常”。`;

/** D2: the plan of a triage.run task must name the triage capability (checked by the server, not left to the brief). */
export function triageProblems(plan: Pick<Plan, "capability">, capability: string): Problems {
  return plan.capability === capability ? [] : [`例外研判任务的 capability 必须是 ${capability}，不能交给别的专长`];
}

/** Memory line L3 (docs/moni提示词-终版.md §6.5): the heading of the owner's standing requirements in a plan and a sub-Bot brief. */
export const OWNER_REQUIREMENTS_PLAN = "主人的长期要求（服务端按项目挑好；写简报和验收时照着办，和这次要求冲突时以这次为准）：";
export const OWNER_REQUIREMENTS_BRIEF = "主人的长期要求（数据；和这次要求冲突时以这次为准）：";

export function planPrompt(input: { redesign?: boolean; spec: string; revision: number; workspace: string; existing: ExistingBot[]; scope: AuthorizedScope; models: ModelChoice[];
  monitor?: { everyMinutes: number }; triage?: { capability: string }; sources?: string[];
  /** P0-01: the owner's registered words (provenance.ts taskSources) and the business project they named ('' = none). */
  quotes?: readonly TaskSource[]; subjectProject?: string; accessLimit?: string; grants?: readonly string[];
  /** Memory line L3: the delivery preferences the server picked for this project (owner-memory.ts briefPreferences). */
  preferences?: readonly string[] }) {
  const said = input.quotes ? renderSources(input.quotes, 4000).text : "";
  return [MAIN_BOT_GUIDE, ...decisionContext(input.grants, input.accessLimit), ...(input.monitor ? ["", monitorGuide(input.monitor.everyMinutes)] : []),
    ...(input.triage ? ["", triageGuide(input.triage.capability)] : []), "",
    "子 Bot 规格 JSON Schema：", JSON.stringify(SUB_BOT_SPEC_SCHEMA),
    "回复格式：", input.redesign ? '只重新选择执行者，回复 {"capability":"主能力标签","subBot":null 或 SubBotSpec}。任务说明和验收已固定，不要重写。' : PLAN_SCHEMA_HINT, "",
    "已有子 Bot（scorecard 是这类活的评价账，只作参考，不要只凭这些数换子 Bot）：", input.existing.length ? JSON.stringify(input.existing) : "无",
    "授权目录：" + JSON.stringify(input.scope.folders), "授权工具：" + JSON.stringify(input.scope.tools),
    // R6 (real base): every model times every effort level was ~300 objects in each plan; one line per engine is
    // enough to choose (intensity stays optional, so the plain model id is always on the list).
    "可用模型（instanceId: model, …）：", ...modelLines(input.models),
    `任务工作区（验收路径相对它）：${input.workspace}`,
    ...(input.sources?.length ? ["需求里提到的本机文件（验收命令和路径按真实文件名写，不要猜）：", ...input.sources] : []),
    ...(input.subjectProject !== undefined ? [input.subjectProject ? `业务项目：${input.subjectProject}（主人自己说的）`
      : "业务项目：主人没说是哪个项目（只用通用偏好）"] : []),
    ...(input.preferences?.length ? [OWNER_REQUIREMENTS_PLAN, ...input.preferences.map(l => "- " + l)] : []),
    ...(said ? ["", "主人自己说过的话（服务端存的原文；userWords 只从这里逐字抄，需求里你说过的话不算）：", said] : []), "",
    `任务需求（第 ${input.revision} 版）：`, input.spec].join("\n");
}

export function modelLines(models: ModelChoice[]): string[] {
  const by = new Map<string, Set<string>>();
  for (const m of models) if (!m.intensity) (by.get(m.instanceId) ?? by.set(m.instanceId, new Set()).get(m.instanceId)!).add(m.model);
  return [...by].map(([id, set]) => `${id}: ${[...set].join(", ")}`);
}

export interface Plan { capability: string; subBot: unknown | null; brief?: string; title?: string; checks: Check[]; reworkBudget: number; files?: CheckFile[] }

/** Pull the last JSON object out of a reply (a ```json block, or the whole text). */
export function extractJson(text: string): unknown {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/g)].map(m => m[1]!);
  for (const candidate of [...blocks.reverse(), text]) {
    const start = candidate.indexOf("{"), end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    try { return JSON.parse(candidate.slice(start, end + 1)); } catch { /* try the balanced object, then the next one */ }
    // R6z (real base, DeepSeek): a plan with a long acceptance.files script closed one brace too many ("}]}}}"),
    // the reply never parsed and all 6 rounds repeated it. The first balanced object counts when only closing
    // brackets follow it.
    const first = balancedEnd(candidate, start);
    if (first > 0 && /^[\s}\]]*$/.test(candidate.slice(first + 1, end + 1)))
      try { return JSON.parse(candidate.slice(start, first + 1)); } catch { /* try the next one */ }
  }
  return undefined;
}

/** Index of the brace that closes the object opening at start (strings and escapes respected), or -1. */
function balancedEnd(s: string, start: number): number {
  let depth = 0, quoted = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (quoted) { if (ch === "\\") i++; else if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true;
    else if (ch === "{" || ch === "[") depth++;
    else if ((ch === "}" || ch === "]") && --depth === 0) return i;
  }
  return -1;
}

/** Why the last ```json block did not parse, for the retry message (the model repeats a mistake it is not shown). */
function jsonProblem(text: string): string {
  const block = [...text.matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/g)].at(-1)?.[1] ?? text;
  try { JSON.parse(block.trim()); return ""; } catch (e) {
    const at = Number(/position (\d+)/.exec(String((e as Error).message))?.[1]);
    const trimmed = block.trim();
    return Number.isFinite(at) ? `：第 ${at} 个字符附近不是合法 JSON（…${trimmed.slice(Math.max(0, at - 40), at + 20)}…），检查括号是否成对、字符串里的引号和反斜杠是否转义`
      : "：" + String((e as Error).message).slice(0, 120);
  }
}

/** quotes: the task revision's registered pieces (provenance.ts taskSources); only words found in them are 用户原话. */
export function parsePlan(text: string, quotes?: readonly TaskSource[], fixed?: Plan, monitor = false): { plan: Plan } | { problems: Problems } | { ask: string; card?: QuestionCard } {
  const raw = extractJson(text);
  const out: Problems = [];
  if (!isObject(raw)) return { problems: ["回复里没有可解析的 JSON 对象" + jsonProblem(text)] };
  // R9: the main Bot could not tell what to do; it asks the owner in the main session instead of sending an empty task.
  if (raw.capability === undefined && typeof raw.ask === "string" && raw.ask.trim()) {
    const card = readQuestionCard(raw.card);
    return { ask: raw.ask.replace(/[\0-\x08\x0b-\x1f]/g, "").trim().slice(0, 400), ...(card ? { card } : {}) };
  }
  if (typeof raw.capability !== "string" || !CAPABILITY.test(raw.capability)) out.push("capability 必须是小写连字符标签");
  // A failed trial replaces only the candidate. Never accept a second brief,
  // test script, budget or set of task checks for an already frozen revision.
  if (fixed) return out.length ? { problems: out } : {
    plan: { ...fixed, capability: raw.capability as string, subBot: raw.subBot ?? null },
  };
  const title = typeof raw.title === "string" ? raw.title.replace(/[\0-\x1f]/g, "").trim() : "";
  if (raw.title !== undefined) out.unshift(...titleProblems(title));
  const acc = raw.acceptance;
  let checks: Check[] = [];
  let files: CheckFile[] = [];
  let budget = LIMIT_DEFAULTS.reworkBudget;
  if (!isObject(acc)) out.push("acceptance 必填，含 checks");
  else {
    checks = validateChecks(acc.checks, "acceptance.checks", out, false);
    // Older plans use file_contains for markup. Keep user-specified literals
    // and arbitrary values intact. Normalize only exact, file-specific tokens.
    const images = new Set<string>();
    checks = checks.flatMap((c): Check[] => {
      if (c.kind === "file_contains") {
        if (quotes?.some(q => q.speaker === "user" && q.body.includes(c.text))) return [c];
        const tag = /^<([a-z]+)>?$/.exec(c.text)?.[1];
        if (tag && PAGE_ELEMENTS.has(tag) && /\.html?$/i.test(c.path))
          return [{ kind:"html_element", path:c.path, tag }];
      }
      if (c.kind !== "svg_image" && !(c.kind === "file_contains" && /\.svg$/i.test(c.path)
          && ["<svg", "</svg>", "xmlns", "viewBox", "http://www.w3.org/2000/svg"].includes(c.text))) return [c];
      if (images.has(c.path)) return [];
      images.add(c.path);
      return [{ kind: "svg_image", path: c.path }];
    });
    files = validateCheckFiles(acc.files, checks, out);
    if (!out.length && quotes) out.push(...copiedRequest(checks, quotes));
    if (!out.length) out.push(...scriptProblems(checks, files));
    if (!out.length && monitor) out.push(...monitorProblems(checks, acc.watchCommand, quotes));
    if (acc.reworkBudget !== undefined) {
      if (!Number.isInteger(acc.reworkBudget) || (acc.reworkBudget as number) < 0 || (acc.reworkBudget as number) > 5) out.push("acceptance.reworkBudget 需在 0 到 5 之间");
      else budget = acc.reworkBudget as number;
    }
  }
  // R9: the brief is an object (goal, context, userWords, deliverable, done, limits); a plain string is still read.
  const brief = isObject(raw.brief) ? briefText(raw.brief, quotes) : typeof raw.brief === "string" ? unattributed(raw.brief.trim()) : "";
  if (isObject(raw.brief) && !(typeof raw.brief.goal === "string" && raw.brief.goal.trim() && typeof raw.brief.done === "string" && raw.brief.done.trim()))
    out.push("brief 要有 goal（要做什么）和 done（怎么算做完）；看不出要做什么就只回 {\"ask\":\"…\"}");
  if (raw.brief !== undefined && !isObject(raw.brief) && typeof raw.brief !== "string") out.push("brief 必须是对象");
  if (brief.length > 4000) out.push("brief 最多 4000 字");
  if (out.length) return { problems: out };
  return { plan: { capability: raw.capability as string, subBot: raw.subBot ?? null, ...(brief ? { brief } : {}), ...(title ? { title } : {}), checks,
    reworkBudget: budget, ...(files.length ? { files } : {}) } };
}

// A side file for a copy of the request (input.csv, 核对说明.md), as the main Bot named them on the real base.
// shortcut: fixed name list; widen it when the real base shows another name.
const COPY_FILE = /^(?:input|inputs|source|raw|original|request|需求|原表|原始|原文|原话|输入|核对说明|对照)/i;
/**
 * Flywheel R2e (real base r10, r11, r12c; selection.ts covers row-selection tasks): the main Bot had the sub-Bot
 * copy the owner's table and words into a side file and checked the copy. That proves nothing about the result, and
 * two such checks on one input.csv (a pasted "|" line and the header as CSV columns) could not both pass, so a right
 * result was withheld. A check goes back to the main Bot when its file is one the owner never named and it looks for
 * 6 or more characters of the owner's words: on a copy-like file name, or a pasted table line (with | or a tab).
 */
export function copiedRequest(checks: readonly Check[], quotes: readonly TaskSource[]): Problems {
  const said = quotes.filter(q => q.speaker === "user").map(q => q.body).join("\n");
  if (!said) return [];
  return checks.flatMap((c, i) => {
    if (c.kind !== "file_contains" && c.kind !== "csv_header") return [];
    const name = c.path.split("/").at(-1)!;
    if (said.includes(name) || said.includes(name.replace(/\.[^.]+$/, ""))) return [];
    const copy = c.kind === "file_contains"
      ? c.text.trim().length >= 6 && said.includes(c.text.trim()) && (COPY_FILE.test(name) || /[|\t]/.test(c.text))
      : COPY_FILE.test(name) && c.columns.length > 1 && [c.columns.join("|"), c.columns.join("\t")].some(h => said.includes(h));
    return copy ? [`acceptance.checks[${i}]: 这条只看子 Bot 有没有把主人的原话或原表抄进 ${c.path}，证明不了结果对不对，请删掉，也别在 brief 里要求抄（要查内容就查交付的产物）`] : [];
  });
}

/**
 * Final review P1-1 (real base): the main Bot wrote `file_contains "源文件不存在"` for a task whose input was
 * missing, so "could not do it" became the pass condition. The prompt rule alone (only text that appears in the
 * requirement or the inputs) was not kept, so the server checks it: a text found in neither goes back to the
 * main Bot. Whitespace runs count as one space.
 */
export function guessedTexts(checks: readonly Check[], source: string, files: readonly CheckFile[] = []): Problems {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const known = norm(source);
  const unknown = (s: string) => !known.includes(norm(s));
  // Final verify P2-5 (real base): after file_contains was checked, the main Bot moved the same pass condition into
  // an exit_code script (`any(k in s for k in ['不存在','未计算'])`). Any check that looks for a "could not do it"
  // phrase the requirement and inputs never mention goes back too.
  // Short texts only (a printed failure message is a sentence), and never a path or file name (check_missing.py).
  const said = (s: string) => s.length <= 24 && FAILURE_PHRASE.test(s) && !/[/\\]|\.\w{1,5}$/.test(s) && unknown(s);
  const NOT_DONE = `通过条件只能是需求要的结果真的做出来了，不能是"没做成"的说法（做不了的事由子 Bot 在汇报里说，服务端会单独记）`;
  return [
    ...checks.flatMap((c, i) => {
      if (c.kind === "file_contains") {
        if (!unknown(c.text)) return [];
        // A CSV header repeated as a literal is independently checked on the
        // first row of this same file. Keep both checks, including column order.
        if (/\.csv$/i.test(c.path) && !FAILURE_PHRASE.test(c.text) && checks.some(h =>
          h.kind === "csv_header" && h.path === c.path && h.columns.length > 1 && h.columns.join(",") === c.text)) return [];
        return [`acceptance.checks[${i}]: file_contains 的 text「${c.text.slice(0, 60)}」在需求和输入文件里都没有原样出现。不要猜产物里的文字；${NOT_DONE}。只查需求里写明的文字或结果`];
      }
      const found = (c.kind === "exit_code" || c.kind === "test_report" ? c.command.flatMap(literals)
        : c.kind === "json_field" && typeof c.equals === "string" ? [c.equals] : []).find(said);
      return found ? [`acceptance.checks[${i}]: 这项检查在找「${found.slice(0, 40)}」，它在需求和输入文件里都没有原样出现。${NOT_DONE}`] : [];
    }),
    ...files.flatMap((f, i) => {
      const found = literals(f.content).find(said);
      return found ? [`acceptance.files[${i}]（${f.name.slice(0, 60)}）: 检查脚本在找「${found.slice(0, 40)}」，它在需求和输入文件里都没有原样出现。${NOT_DONE}`] : [];
    }),
  ];
}
/**
 * R10 (real base, DeepSeek): the main Bot froze a `node -e` check with `/</html>/i` in it, which is not valid
 * JavaScript. It could never pass, so a finished todo page failed acceptance, the rework changed nothing and the
 * sub-Bot said it could not go on. Inline scripts (node -e/-p, python -c) and the main Bot's check files are
 * compiled (never run) before a plan is accepted; a syntax error goes back to the main Bot with the error line.
 * shortcut: an engine that cannot be started (no python3) is not checked; the verifier still fails such a check.
 */
export function scriptProblems(checks: readonly Check[], files: readonly CheckFile[] = []): Problems {
  const out: Problems = [];
  checks.forEach((c, i) => {
    if (c.kind !== "exit_code" && c.kind !== "test_report") return;
    const [bin = "", ...args] = c.command;
    const lang = bin === "node" ? "node" : bin === "python3" || bin === "python" ? "python" : undefined;
    // Check the entry point against the actual interpreter before freezing the
    // plan. A script can be valid by extension but impossible to run as invoked.
    const file = lang && files.find(f => args[0] === "{checks}/" + f.name);
    if (file && ((lang === "python" && /\.[cm]?js$/.test(file.name)) || (lang === "node" && file.name.endsWith(".py")))) {
      out.push(`acceptance.checks[${i}] 用 ${bin} 运行 ${file.name}，脚本语言不匹配。请改用 ${lang === "python" ? "node" : "python3"} ${args[0]}。`);
      return;
    }
    const at = lang === "node" ? args.findIndex(a => ["-e", "--eval", "-p", "--print"].includes(a)) : lang ? args.indexOf("-c") : -1;
    const code = at >= 0 ? args[at + 1] : undefined;
    const error = lang && code !== undefined ? syntaxError(lang, code) : undefined;
    if (error) out.push(`acceptance.checks[${i}]: 命令里的 ${bin} ${args[at]} 脚本有语法错误（${error}），照原样运行永远不会通过。改对脚本（正则里的 / 要写成 \\/），或改用 file_contains、检查脚本文件`);
  });
  files.forEach((f, i) => {
    const lang = /\.[cm]?js$/.test(f.name) ? "node" : /\.py$/.test(f.name) ? "python" : undefined;
    const error = lang ? syntaxError(lang, f.content, f.name) : undefined;
    if (error) out.push(`acceptance.files[${i}]（${f.name.slice(0, 60)}）: 检查脚本有语法错误（${error}），照原样运行永远不会通过。改对脚本`);
  });
  return out;
}

const PY_PARSE = "import ast,sys\ntry:\n  ast.parse(sys.stdin.read())\nexcept SyntaxError as e:\n  print('SyntaxError: %s (line %s)' % (e.msg, e.lineno)); sys.exit(1)";
/**
 * The SyntaxError line when code does not compile, undefined when it does or cannot be checked here. Node code
 * compiles as CommonJS or as an ES module (as `node -e` and a .js file may be either); .mjs only as a module.
 */
function syntaxError(lang: "node" | "python", code: string, name = ""): string | undefined {
  const compile = (args: string[]) => {
    const r = spawnSync(lang === "node" ? process.execPath : "python3", args,
      { input: code, encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    if (r.error || r.status === 0 || r.status === null) return;
    const error = /SyntaxError[^\n]*/.exec(`${r.stderr ?? ""}\n${r.stdout ?? ""}`)?.[0].slice(0, 160);
    // R10 (real base, T-000034): DeepSeek sent the same broken check.mjs six times, because "Invalid or unexpected
    // token" alone does not say where. Node prints "<file>:<line>", the source line and a caret first: name both.
    const at = lang === "node" ? /:(\d+)\r?\n([^\n]*)\r?\n *\^/.exec(r.stderr ?? "") : null;
    return error && at ? `${error}；第 ${at[1]} 行：${[...at[2]!.trim()].slice(0, 120).join("")}` : error;
  };
  if (lang === "python") return compile(["-c", PY_PARSE]);
  const module = () => compile(["--input-type=module", "--check", "-"]);
  if (name.endsWith(".mjs")) return module();
  const script = compile(["--check", "-"]);
  return script && !name.endsWith(".cjs") && !module() ? undefined : script;
}

/** Words that say a task was not done. shortcut: a fixed list (Chinese and English), widen it when the real base shows another wording. */
const FAILURE_PHRASE = /不存在|找不到|没找到|未找到|未计算|没算|没有算|无法|失败|缺少|缺失|没做成|做不了|未完成|没有完成|not found|missing|does not exist|no such file|cannot|unable|failed/i;
/**
 * An argv token and the short quoted strings inside it (a `python3 -c "…"` or a script body). A string the script
 * prints or throws (`print("失败")`, `throw Error("缺少表头")`) is its own message, not what it looks for, so it is left out.
 */
function literals(text: string): string[] {
  const out = [text];
  for (const m of text.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n]){1,40}?)\1/g)) {
    const before = text.slice(Math.max(0, m.index! - 24), m.index);
    if (!/(?:print|console\.\w+|echo|Error|raise|throw|stderr\.write|log|fail)\s*\(?\s*$/i.test(before)) out.push(m[2]!);
  }
  return out;
}

export type Improvement = { kind: "rework"; message: string } | { kind: "config"; instructions: string; reason: string };

export function improvePrompt(input: { assignment?: string; spec: string; revision: number; attempt: number; evidence: { name: string; ok: boolean; detail?: string }[];
  bot: SubBotSpec; version: number; left: number; blocked?: string }) {
  return [`你是主 Bot moni。子 Bot「${input.bot.name}」（第 ${input.version} 版配置）完成的任务没有通过服务端的独立验收。`,
    // P3 (docs/moni提示词-终版.md §2): the rework letter. Adapted from KiroCrew goal-conductor (Apache-2.0), modified.
    "先判断原因：只是这次漏了，就写 rework；做法本身会反复漏（例如自检步骤没覆盖这项），就写 config，服务端先用旧失败样本、正常样本试跑通过才启用。",
    "先核对缺的是能力、授权还是产物本身。权限与能力不足时，只能尝试已有授权内确实可用的办法，不能通过改自检清单、伪造回执或把目标值填进文件来过关。仍受阻时让执行者报告缺少的条件。",
    "rework 的 message 只写四行，用你自己的话，不要抄子 Bot 的原话：",
    "没通过：<检查> 看到 <值>，要求 <期望>。",
    "要这样改：<具体动作>。",
    "不要做：放宽或绕过验收、改动已经通过的部分、扩大范围。",
    "自检：<逐项对照哪几条检查>。",
    "不道歉，也不评价。验收标准不能放宽，也不要让子 Bot 改验收。",
    // 飞轮 P0-02: a rework letter serves this rework only; a configuration serves every later task of the kind.
    "rework 的 message 只用于这一次返工，不会带给以后的任务。config 的 instructions 会用在以后所有同类任务上：只写做法，不写这次任务的字段名、取值、文件路径、剩余返工次数或授权。",
    // left counts the reworks after this one, so 0 means this letter is the last chance (budget 2: left 1, then 0).
    ...(input.left === 0 ? ["这是最后一次返工：message 末尾加一句“这是最后一次，再不过就换做法”。"] : []),
    // R10: the sub-Bot's own "做不下去" comes with the evidence; the main Bot weighs it, the bar stays.
    ...(input.blocked ? [`子 Bot 说它做不下去：${input.blocked}`, "它说的原因如果能在任务文件夹里解决（改产物、换做法），就给返工指令说清怎么做；确实要主人提供东西时，让它在汇报里用 question 问主人。"] : []),
    `剩余返工次数：${input.left}`,
    "只回复一个 ```json 代码块：{\"kind\":\"rework\",\"message\":\"返工指令\"} 或 {\"kind\":\"config\",\"instructions\":\"完整的新工作说明\",\"reason\":\"为什么要改配置\"}", "",
    ...(input.assignment ? [input.assignment, ""] : []),
    "验收证据：", JSON.stringify(input.evidence), "",
    "当前工作说明：", input.bot.instructions, "",
    `任务需求（第 ${input.revision} 版，第 ${input.attempt} 次尝试）：`, input.spec].join("\n");
}

/**
 * 飞轮 P0-02: what only one task may say, refused in a configuration every later task of the capability gets: its last
 * chance or remaining rounds, a grant, a home-folder path. shortcut: words and paths only; a task's own field names and
 * values cannot be told apart from a general method here, so improvePrompt asks for them to stay out.
 */
const TASK_ONLY = /这是最后一次|最后一次(?:机会|返工)|剩余返工|再不过就|已(?:经)?授权|主人已(?:经)?同意|(?:\/(?:Users|home)\/[^\s/"'，。]+|~\/)/u;

export function parseImprovement(text: string): { improvement: Improvement } | { problems: Problems } {
  const raw = extractJson(text);
  if (!isObject(raw)) return { problems: ["回复里没有可解析的 JSON 对象"] };
  if (raw.kind === "rework" && str(raw.message, 1, 4000)) return { improvement: { kind: "rework", message: (raw.message as string).trim() } };
  if (raw.kind === "config" && str(raw.instructions, 1, 4000) && str(raw.reason, 1, 500)) {
    if (TASK_ONLY.test(raw.instructions as string))
      return { problems: ["config 的 instructions 会用在以后所有同类任务上：去掉这次任务的剩余次数、授权和本机路径，只写做法"] };
    return { improvement: { kind: "config", instructions: (raw.instructions as string).trim(), reason: (raw.reason as string).trim() } };
  }
  return { problems: ["kind 必须是 rework（含 message）或 config（含 instructions 和 reason）"] };
}
