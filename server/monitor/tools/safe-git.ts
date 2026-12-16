import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync,
  symlinkSync, writeFileSync } from "node:fs";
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

/** git on a work tree and git dir the server owns (reviewSnapshot), hooks off and no outside config. */
export const safeGit = (work: string, argv: string[], gitDir = join(work, ".git")) => spawnSync("git", [...PINNED, ...argv], { cwd: work, encoding: "utf8",
  timeout: 30_000, env: { ...ENV, GIT_DIR: gitDir, GIT_WORK_TREE: work } });

export class SnapshotRefused extends Error {}
// What of the sub-Bot's .git the review copy keeps: the history, never its config, hooks, index or logs.
const GIT_KEEP = /^(HEAD|packed-refs|refs(\/.*)?|objects(\/.*)?|info|info\/exclude)$/;
/**
 * Retest P0-A / P1-A / P1-B / P2-A: links inside .git (logs/HEAD -> ~/.zshrc, packed-refs -> a secret, objects -> elsewhere)
 * made the server's git write and read outside the folder, and a config written after the check still ran. The server
 * never runs git on the sub-Bot's .git: it copies the task folder into its own folder `dest` (work/ and git/), opening
 * every file without following links and refusing a link inside .git or any file with another hard link (the check is
 * the read itself), keeps only the history from .git, and writes git/config itself. Git then runs on that copy only.
 * shortcut: a directory swapped for a link between its lstat and readdir is caught by the realpath check after the
 * read, not before; the copy only reads, and what it read lands in the server's own folder.
 */
export function reviewSnapshot(ws: string, dest: string): { work: string; gitDir: string } {
  const realWs = realpathSync(ws);
  rmSync(dest, { recursive: true, force: true });
  const work = join(dest, "work"), gitDir = join(dest, "git");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  mkdirSync(gitDir, { mode: 0o700 });
  let files = 0, bytes = 0;
  const copy = (from: string, to: string, rel: string, inGit: boolean) => {
    const st = lstatSync(from);
    if (st.isSymbolicLink()) {
      if (inGit) throw new SnapshotRefused(`任务目录的 .git 里有链接（${rel}），服务端不提交。`);
      symlinkSync(readlinkSync(from), to); // kept as a link (git stores the target text), never followed
      return;
    }
    if (st.isDirectory()) {
      mkdirSync(to, { recursive: true, mode: 0o700 });
      const names = readdirSync(from);
      const real = realpathSync(from);
      if (real !== realWs && !real.startsWith(realWs + sep)) throw new SnapshotRefused(`任务目录里的 ${rel || "."} 指到了别处，服务端不提交。`);
      for (const name of names) {
        const childRel = rel ? rel + "/" + name : name;
        if (!rel && name === ".git") continue;
        if (inGit && !GIT_KEEP.test(childRel)) continue;
        copy(join(from, name), join(to, name), childRel, inGit);
      }
      return;
    }
    if (!st.isFile()) return; // fifos, sockets, devices are not content
    const fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const f = fstatSync(fd);
      if (!f.isFile()) throw new SnapshotRefused(`任务目录里的 ${rel} 不是普通文件，服务端不提交。`);
      if (f.nlink > 1) throw new SnapshotRefused(`任务目录里的 ${inGit ? ".git/" : ""}${rel} 有别的硬链接，服务端不提交。`);
      if (++files > MAX_FILES || (bytes += f.size) > MAX_BYTES) throw new SnapshotRefused("任务目录太大（超过 2 万个文件或 200 MB），服务端不提交。");
      writeFileSync(to, readFileSync(fd), { mode: f.mode & 0o111 ? 0o700 : 0o600 });
    } finally { closeSync(fd); }
  };
  const dot = join(realWs, ".git");
  // All of .git, also the parts not copied (logs, hooks, config): no link, no file with another hard link.
  const audit = (p: string, rel: string) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw new SnapshotRefused(`任务目录的 .git 里有链接（${rel}），服务端不提交。`);
    if (st.isDirectory()) { for (const n of readdirSync(p)) audit(join(p, n), rel + "/" + n); return; }
    if (st.nlink > 1) throw new SnapshotRefused(`任务目录的 ${rel} 有别的硬链接，服务端不提交。`);
  };
  audit(dot, ".git");
  copy(realWs, work, "", false);
  for (const name of readdirSync(dot)) if (GIT_KEEP.test(name)) copy(join(dot, name), join(gitDir, name), name, true);
  // The only config git reads: the server's, with the object format the history needs.
  const format = spawnSync("git", ["config", "--no-includes", "--file", join(dot, "config"), "--get", "extensions.objectformat"],
    { cwd: "/", encoding: "utf8", timeout: 10_000, env: { ...ENV, GIT_CEILING_DIRECTORIES: "/" } }).stdout?.trim();
  const sha256 = /^sha256$/i.test(format ?? "");
  writeFileSync(join(gitDir, "config"), `[core]\n\trepositoryformatversion = ${sha256 ? 1 : 0}\n\tbare = false\n` +
    (sha256 ? "[extensions]\n\tobjectformat = sha256\n" : ""), { mode: 0o400 });
  for (const d of ["refs/heads", "refs/tags", "objects"]) mkdirSync(join(gitDir, d), { recursive: true, mode: 0o700 });
  return { work, gitDir };
}

/** Files never committed for review (audit P2-9): secrets the sub-Bot may have written next to its work. */
export const SECRET_FILE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.npmrc|\.netrc)$/i;
// Retest A P2: glob,icase so `.ENV`, `a.PEM`, `ID_RSA` are excluded too, matching SECRET_FILE's /i (they were committed).
export const SECRET_PATHSPEC = [":(exclude,glob,icase)**/.env", ":(exclude,glob,icase)**/.env.*", ":(exclude,glob,icase)**/*.pem", ":(exclude,glob,icase)**/*.key",
  ":(exclude,glob,icase)**/*.p12", ":(exclude,glob,icase)**/*.pfx", ":(exclude,glob,icase)**/id_rsa*", ":(exclude,glob,icase)**/id_dsa*", ":(exclude,glob,icase)**/id_ecdsa*",
  ":(exclude,glob,icase)**/id_ed25519*", ":(exclude,glob,icase)**/.npmrc", ":(exclude,glob,icase)**/.netrc"];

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
      // Retest A P2: the link's target is part of the digest, so pointing it elsewhere after test_run is a change.
      if (e.isSymbolicLink()) { h.update("link\0" + (readlinkSync(p, "utf8") as string) + "\0"); continue; }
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
