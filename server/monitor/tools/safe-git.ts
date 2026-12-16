import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";

// Audit P0-1: pr_create runs git on the task folder, a folder the sub-Bot writes, and it runs outside the
// sandbox. Git runs programs named by the repository itself (hooks, core.fsmonitor, filter drivers, gpg,
// aliases, includes), so nothing in that folder is trusted: hooks are switched off, the system and global
// config are not read, the repository's own config may only hold a short list of plain keys (anything else is
// refused before git runs), and .git must be a plain folder of this task (not a link or a file pointing away).

const SAFE_KEYS = /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|extensions\.objectformat|user\.(name|email)|init\.defaultbranch|remote\.[^\s]+\.(url|fetch)|branch\.[^\s]+\.(remote|merge))$/i;
const ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "moni", GIT_AUTHOR_EMAIL: "moni@localhost", GIT_COMMITTER_NAME: "moni", GIT_COMMITTER_EMAIL: "moni@localhost",
};
/** Overrides on every call: they win over anything the repository says. */
const PINNED = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false",
  "-c", "core.untrackedCache=false", "-c", "protocol.allow=never"];

/** Why this folder's git may not be run by the server; undefined when it may. */
export function gitRefusal(ws: string): string | undefined {
  const dot = join(ws, ".git");
  let st;
  try { st = lstatSync(dot); } catch { return "任务目录不是 git 仓库（要先在任务目录里 git init 或 clone）。"; }
  if (!st.isDirectory()) return "任务目录的 .git 不是普通目录（链接或指向别处），服务端不在这里运行 git。";
  for (const f of ["commondir", "config.worktree"]) if (existsSync(join(dot, f))) return `任务目录的 .git 里有 ${f}，服务端不在这里运行 git。`;
  const config = join(dot, "config");
  try { if (lstatSync(config).isSymbolicLink()) return "任务目录的 .git/config 是链接，服务端不在这里运行 git。"; } catch { /* no config: git uses defaults */ }
  // Read the keys with git itself (no includes, outside any repository), so the list is exactly what git would read.
  const r = spawnSync("git", ["config", "--no-includes", "--file", config, "--name-only", "--list"], { cwd: "/", encoding: "utf8", timeout: 10_000,
    env: { ...ENV, GIT_CEILING_DIRECTORIES: "/" } });
  if (existsSync(config) && r.status !== 0) return "任务目录的 .git/config 读不了，服务端不在这里运行 git。";
  const bad = [...new Set((r.stdout ?? "").split("\n").map(s => s.trim()).filter(Boolean).filter(k => !SAFE_KEYS.test(k)))];
  if (bad.length) return `任务目录的 git 配置里有服务端不运行的项：${bad.slice(0, 5).join("、")}。删掉这些配置后再开 PR。`;
  return undefined;
}

/** git in the task folder with hooks off and no outside config; call only after gitRefusal said nothing. */
export const safeGit = (ws: string, argv: string[]) => spawnSync("git", [...PINNED, ...argv], { cwd: ws, encoding: "utf8", timeout: 30_000,
  env: { ...ENV, GIT_DIR: join(ws, ".git"), GIT_WORK_TREE: ws } });

/** Files never committed for review (audit P2-9): secrets the sub-Bot may have written next to its work. */
export const SECRET_FILE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.npmrc|\.netrc)$/i;
export const SECRET_PATHSPEC = [":(exclude,glob)**/.env", ":(exclude,glob)**/.env.*", ":(exclude,glob)**/*.pem", ":(exclude,glob)**/*.key",
  ":(exclude,glob)**/*.p12", ":(exclude,glob)**/*.pfx", ":(exclude,glob)**/id_rsa*", ":(exclude,glob)**/id_dsa*", ":(exclude,glob)**/id_ecdsa*",
  ":(exclude,glob)**/id_ed25519*", ":(exclude,glob)**/.npmrc", ":(exclude,glob)**/.netrc"];

const MAX_FILES = 20_000;
const MAX_BYTES = 200 * 1024 * 1024;
/**
 * The task folder's content (every file outside .git, path and bytes), so pr_create can tell that nothing
 * changed since the test_run that passed (audit P2-9). Null when the folder is too big to fingerprint.
 * shortcut: a full read of the folder each time; fine for task folders, upgrade to git's index if they grow.
 */
export function folderDigest(ws: string): { digest: string; files: string[] } | null {
  const h = createHash("sha256");
  const files: string[] = [];
  let bytes = 0;
  const walk = (dir: string): boolean => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const p = join(dir, e.name);
      const rel = relative(ws, p).split(sep).join("/");
      if (rel === ".git") continue;
      if (e.isDirectory()) { if (!walk(p)) return false; continue; }
      if (files.length >= MAX_FILES) return false;
      files.push(rel);
      h.update(rel + "\0");
      if (e.isSymbolicLink()) { h.update("link\0"); continue; }
      if (!e.isFile()) continue;
      const data = readFileSync(p);
      bytes += data.length;
      if (bytes > MAX_BYTES) return false;
      h.update(createHash("sha256").update(data).digest("hex") + "\n");
    }
    return true;
  };
  try { return walk(ws) ? { digest: h.digest("hex"), files } : null; } catch { return null; }
}
