// R7 (user run: "审核卡片的内容让人很迷糊"): a permission card says in plain words who wants to do
// what, to which file or scope, and what allowing it does. The raw tool arguments stay folded.
// Pure: the cards (ChatActionCard, TaskConfirmCard) render what this returns.

import { toolLabel } from "./tool-labels.ts";

export interface ActionText {
  /** "moni 想新建或改写一个文件" */
  headline: string;
  /** The file, folder, command, page or search the action is about, or "" when the arguments name none. */
  target: string;
  /** Extra plain facts, e.g. "文件所在文件夹：…", "写入约 6 KB 内容". */
  facts: string[];
  /** What happens on 允许 and on 拒绝. */
  after: string;
  checkScript?: string;
}

const PREVIEW_CUT = "\n[… preview shortened]";
const RAW_MAX = 2000;

function args(input: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(input) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  } catch {
    // A long write is cut by the executor: its path comes first and is whole.
    const m = /^\{\s*"(?:path|file_path)"\s*:\s*("(?:[^"\\\n]|\\.)*")/.exec(input);
    if (!m) return;
    try { return { path: JSON.parse(m[1]!) as string, cut: true }; } catch { return; }
  }
}
const str = (v: unknown) => typeof v === "string" ? v : "";
const fileName = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;
const folderOf = (p: string) => { const i = p.replace(/[\\/]+$/, "").search(/[\\/][^\\/]*$/); return i > 0 ? p.slice(0, i) : ""; };
const size = (n: number) => n >= 1024 ? `约 ${Math.round(n / 1024)} KB` : `${n} 个字符`;
const name = (tool: string) => tool.toLowerCase().replace(/^remote\//, "").trim().replace(/[\s-]+/g, "_");
const WRITE = /^(?:write(?:_file)?|fs_write|create_file|edit(?:_file)?|multiedit|str_replace)$/;
const READ = /^(?:read(?:_file)?|fs_read|view|glob|grep|list|ls|list_directory|file_search|grep_search)$/;
const SHELL = /^(?:bash|shell|execute_bash|run_command|terminal)$/;

// Receipts can contain an invocation in place of an id, sometimes already truncated.
// Never use unrecognized tool metadata as the visible label in a narrow list.
export function reviewToolLabel(tool: string) {
  const id = name(tool);
  if (SHELL.test(id) || /^(?:\/(?:usr\/)?bin\/)?(?:ba|da|z)?sh(?:\s|$)/i.test(tool)) return "运行本机命令";
  if (READ.test(id)) return "读取本机文件";
  if (WRITE.test(id)) return "写入本机文件";
  if (id === "save_file") return "保存文件";
  return toolLabel(tool) ?? "使用工具";
}

/** The plain-words reading of one permission card. who: the Bot that asks. */
export function describeAction(tool: string, input: string, who: string): ActionText {
  const t = name(tool);
  const a = args(input) ?? {};
  const deny = "拒绝：不做这一步，它会换个做法，或告诉你做不了。";
  if (tool === "Fetch URL") {
    let host = str(a.url), publicWeb = false;
    try {
      const u = new URL(host);
      host = u.hostname;
      // Retest I P2: only an http(s) address outside this computer and the local network is a public page.
      publicWeb = /^https?:$/.test(u.protocol) && !/^(localhost|.*\.local|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?|\[?f[cd])/i.test(host);
    } catch { /* keep the text */ }
    return { headline: publicWeb ? `${who} 想打开一个公开网页` : `${who} 想打开一个本机或内网的地址`, target: host,
      facts: [...(str(a.url) ? ["网址：" + str(a.url)] : []), ...(str(a.searchPhrase) ? [`只找和「${str(a.searchPhrase)}」有关的内容`] : [])],
      after: "允许：只读这个网页的内容来回答你。" + deny };
  }
  if (t === "web_search") return { headline: `${who} 想上网搜索`, target: str(a.query) ? `「${str(a.query)}」` : "", facts: [],
    after: "允许：只搜索这一次。" + deny };
  // kiro's "Review changes": keep what this request's writes changed, or roll them back.
  if (t === "write_file" && Array.isArray(a.paths)) {
    const paths = a.paths.filter((p): p is string => typeof p === "string");
    return { headline: `${who} 写好了文件，问你要不要保留`, target: paths.map(fileName).join("、"),
      facts: paths.length ? ["位置：" + [...new Set(paths.map(folderOf))].join("、")] : [],
      after: "允许：保留这些改动。拒绝：撤回这些改动，文件回到改之前的样子。" };
  }
  if (WRITE.test(t)) {
    const path = str(a.path) || str(a.file_path);
    const body = str(a.text) || str(a.content) || str(a.file_text) || str(a.new_str) || str(a.new_string);
    const facts = [...(path && folderOf(path) ? ["所在文件夹：" + folderOf(path)] : []),
      ...(a.cut ? ["内容较长，下面只能看到开头"] : body ? ["写入" + size(body.length) + " 内容"] : [])];
    return { headline: `${who} 想新建或改写一个文件`, target: path ? fileName(path) : "", facts,
      after: "允许：只写这一个文件这一次。" + deny };
  }
  if (READ.test(t)) {
    const path = str(a.path) || str(a.file_path) || str(a.dir) || str(a.directory);
    return { headline: `${who} 想读取电脑上的文件`, target: path, facts: [], after: "允许：只读不改。" + deny };
  }
  if (SHELL.test(t) || (tool && tool === a.command)) {
    const command = str(a.command) || (input.startsWith("{") ? "" : input);
    const where = str(a.cwd) || str(a.workdir) || str(a.working_directory);
    // Describe only this complete invocation. An arbitrary suffix, substitution,
    // redirection or another command must remain visible for the owner to judge.
    const check = /^(?:sandbox-exec -f [\p{L}\d./_-]+\.sb )?node (?:[\p{L}\d./_-]+\/)?(check\.[cm]?js)(?: 2>&1; echo "EXIT:\$\?")?$/u.exec(command);
    if (check) return {
      headline: "允许在这台电脑上运行检查脚本吗？", target: check[1]!, checkScript: check[1]!,
      facts: where ? ["运行位置：" + where] : [],
      after: "拒绝后可能无法完成检查。",
    };
    // Retest I P1-17: a long command was cut at 200 characters with no mark, so what it does at the end was never
    // seen. It shows its start and its end, and says how much is left out.
    const first = command.split("\n")[0]!;
    const shown = first.length <= 200 ? first : first.slice(0, 140) + " … " + first.slice(-56);
    return { headline: `${who} 想在电脑上运行一条命令`, target: shown,
      facts: [...(first.length > 200 ? [`命令很长（${first.length} 字），中间省略了 ${first.length - 196} 字，完整内容见原始参数`] : []),
        ...(command.includes("\n") ? ["命令有多行，完整内容见原始参数"] : []), ...(where ? ["在这个文件夹里运行：" + where] : [])],
      after: "允许：只运行这一次。" + deny };
  }
  const label = toolLabel(tool);
  if (label) {
    const target = t === "data_query"
      ? [str(a.objectRef) || str(a.source), Number.isInteger(a.limit) ? `最多 ${a.limit} 条` : ""].filter(Boolean).join(" · ")
      : str(a.repo) || str(a.objectRef) || str(a.path);
    return { headline: `${who} 想${label}`, target, facts: [],
      after: t === "data_query" ? "本次只读已授权的监控记录。" : "" };
  }
  return { headline: `${who} 想使用工具「${tool}」`, target: "", facts: [], after: "" };
}

/** The raw arguments for the folded view: long text is cut so the card never spreads a whole file. */
export function rawArgs(input: string): string {
  const shown = input.endsWith(PREVIEW_CUT) ? input.slice(0, -PREVIEW_CUT.length) : input;
  if (shown.length <= RAW_MAX && shown.length === input.length) return shown;
  if (shown.length <= RAW_MAX) return shown + "\n…（执行端只给了开头，后面的内容看不到）";
  // Retest I P1-17: the end of long arguments (where a command's last part sits) stays visible too.
  const tail = Math.floor(RAW_MAX / 4);
  return shown.slice(0, RAW_MAX - tail) + `\n…（中间省略 ${shown.length - RAW_MAX} 字）…\n` + shown.slice(-tail);
}
