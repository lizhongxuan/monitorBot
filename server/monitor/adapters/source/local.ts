// Real local sources (R8): a JSON-lines file and a git repository on this computer.
//
// Both are read-only and stay inside the fixed workspace folder (PA-02: the member's
// default scope). A source outside it is refused when it is registered and again on
// every read, after symlinks are resolved. Reads are bounded (size, lines, time) and
// one poll reads one snapshot, so pages of the same poll never shift under appends.
import { execFile } from "node:child_process";
import { open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";

import {
  SourceAdapterError,
  type JsonRecord,
  type SourceAdapter,
  type SourceObjectReadInput,
  type SourceObjectReadResult,
  type SourcePage,
  type SourcePageInput,
  type SourceVerification,
  type SourceVerificationInput,
} from "./contract.ts";
import { FixtureSourceAdapter } from "./fixture.ts";

export const LOCAL_FILE_SCHEME = "local-file://";
export const LOCAL_GIT_SCHEME = "local-git://";
/** Newest lines/commits read per poll; older ones were already stored (dedupe by source event id). */
export const LOCAL_MAX_RECORDS = 1_000;
const LOCAL_FILE_MAX_BYTES = 4 * 1024 * 1024;
const GIT_TIMEOUT_MS = 5_000;
const run = promisify(execFile);

export function isLocalSourceRef(sourceRef: unknown): boolean {
  return typeof sourceRef === "string" && (sourceRef.startsWith(LOCAL_FILE_SCHEME) || sourceRef.startsWith(LOCAL_GIT_SCHEME));
}

/** Same rule as config.ts and sandbox.ts: MONITOR_WORKSPACE_ROOT, else ~/MonitorBot/workspace. */
export function localSourceRoot(env: NodeJS.ProcessEnv = process.env): string {
  return (env.MONITOR_WORKSPACE_ROOT?.trim() || join(homedir(), "MonitorBot", "workspace")).normalize("NFC");
}

/** The absolute path a local source ref names, or an error a person can read. */
export function localSourcePath(sourceRef: string): { ok: true; path: string } | { ok: false; error: string } {
  const scheme = sourceRef.startsWith(LOCAL_FILE_SCHEME) ? LOCAL_FILE_SCHEME : LOCAL_GIT_SCHEME;
  let path: string;
  try { path = decodeURIComponent(sourceRef.slice(scheme.length)); } catch { return { ok: false, error: "来源路径编码无效。" }; }
  if (!isAbsolute(path) || /[\u0000-\u001f\u007f]/.test(path) || path.split(/[\\/]/).includes("..")) {
    return { ok: false, error: "来源必须是本机绝对路径，不能含 .. 或控制字符。" };
  }
  return { ok: true, path: path.normalize("NFC") };
}

/** Registration-time check: the path is inside the workspace folder (before symlinks; reads check again after). */
export function localSourceRefError(sourceRef: string, root = localSourceRoot()): string | null {
  const parsed = localSourcePath(sourceRef);
  if (!parsed.ok) return parsed.error;
  return inside(parsed.path, root) ? null : `本机来源只能在固定文件夹 ${root} 里面；要读别处，先把它放进这个文件夹。`;
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

async function resolvedInside(path: string, root: string): Promise<string> {
  let real: string, realRoot: string;
  try { realRoot = await realpath(root); } catch { throw new SourceAdapterError("SOURCE_UNAVAILABLE", "固定文件夹不存在。"); }
  try { real = await realpath(path); } catch { throw new SourceAdapterError("SOURCE_UNAVAILABLE", `本机来源 ${basename(path)} 不存在或读不到。`); }
  if (!inside(real, realRoot)) throw new SourceAdapterError("SOURCE_SCOPE_MISMATCH", "本机来源经过链接后指向固定文件夹外面，拒绝读取。");
  return real;
}

interface LocalOptions {
  sourceId: string;
  sourceRef: string;
  scope: JsonRecord;
  freshnessSeconds: number | null;
  root?: string;
  now?: () => Date;
}

/** Shared shape: load one snapshot per adapter (one adapter per poll), then answer like the fixture adapter. */
export abstract class LocalSnapshotAdapter implements SourceAdapter {
  protected readonly options: LocalOptions;
  private snapshot: Promise<FixtureSourceAdapter | SourceAdapterError> | null = null;

  constructor(options: LocalOptions) {
    this.options = options;
  }

  protected abstract load(): Promise<{ records: unknown[]; observedAt: string; freshnessSeconds: number | null }>;

  private current(): Promise<FixtureSourceAdapter | SourceAdapterError> {
    // Retest G2 P2: a record the fixture adapter refuses (a line that is JSON but not an object, a too-long id) threw
    // out of verify/readObject; it is the same "record invalid" error as any other bad record.
    this.snapshot ??= this.load().then(
      (loaded) => new FixtureSourceAdapter({ sourceId: this.options.sourceId, scope: this.options.scope, ...loaded }),
    ).catch((error: unknown) => error instanceof SourceAdapterError ? error
      : error instanceof Error && !(error as { code?: string }).code ? new SourceAdapterError("SOURCE_RECORD_INVALID", "本机来源里有读不懂的记录。")
        : new SourceAdapterError("SOURCE_UNAVAILABLE", "本机来源读取失败。"));
    return this.snapshot;
  }

  async verify(input: SourceVerificationInput): Promise<SourceVerification> {
    const current = await this.current();
    if (current instanceof SourceAdapterError) {
      return {
        status: current.code === "SOURCE_SCOPE_MISMATCH" ? "SCOPE_MISMATCH" : current.code === "SOURCE_RECORD_INVALID" ? "UNKNOWN" : "UNAVAILABLE",
        sourceId: this.options.sourceId, authorizedScope: this.options.scope, observedAt: null,
        freshnessSeconds: this.options.freshnessSeconds, reason: current.message,
        ...(current.failure ? {failure:current.failure} : {}),
      };
    }
    // The snapshot is taken after the poll started (and a producer may write meanwhile): that is not "in the future".
    const observed = current.observedAt ? Date.parse(current.observedAt) : NaN;
    const now = input.now && observed > input.now.getTime() ? new Date(observed) : input.now;
    const verification = await current.verify({ ...input, ...(now ? { now } : {}) });
    if (verification.status === "STALE" && verification.observedAt) {
      const quiet = Math.round(((now ?? new Date()).getTime() - Date.parse(verification.observedAt)) / 1000);
      return { ...verification, reason: `本机来源 ${basename(this.options.sourceRef)} 已 ${quiet} 秒没有更新，超过 ${verification.freshnessSeconds} 秒。` };
    }
    return verification;
  }

  async readPage(input: SourcePageInput): Promise<SourcePage> {
    const current = await this.current();
    if (current instanceof SourceAdapterError) throw current;
    const verification = await this.verify(input);
    if (verification.status !== "READY") {
      throw new SourceAdapterError(verification.status === "STALE" ? "SOURCE_STALE" : "SOURCE_NOT_READY", verification.reason ?? "本机来源不可用。");
    }
    const observed = current.observedAt ? Date.parse(current.observedAt) : NaN;
    return current.readPage({ ...input, ...(input.now && observed > input.now.getTime() ? { now: new Date(observed) } : {}) });
  }

  async readObject(input: SourceObjectReadInput): Promise<SourceObjectReadResult> {
    const current = await this.current();
    if (current instanceof SourceAdapterError) {
      const verification = await this.verify(input);
      return { ...verification, status: "UNKNOWN", verificationStatus: verification.status, fields: {}, missingFields: [] };
    }
    return current.readObject(input);
  }
}

/**
 * local-file:///abs/events.jsonl — one JSON object per line, the same record shape as
 * fixture sample events (sourceEventId, objectType, objectRef, happenedAt, payload or flat fields).
 * The file's modification time is when the source was last observed, so a producer that
 * stops writing makes the source STALE once freshnessSeconds passes.
 */
export class LocalFileSourceAdapter extends LocalSnapshotAdapter {
  protected async load() {
    const parsed = localSourcePath(this.options.sourceRef);
    if (!parsed.ok) throw new SourceAdapterError("SOURCE_CONFIGURATION_INVALID", parsed.error);
    const path = await resolvedInside(parsed.path, this.options.root ?? localSourceRoot());
    const info = await stat(path);
    if (!info.isFile()) throw new SourceAdapterError("SOURCE_UNAVAILABLE", "本机来源不是普通文件。");
    // shortcut: only the newest 4 MB is read; older lines were stored by earlier polls. Rotate the file when it grows past that.
    const start = Math.max(0, info.size - LOCAL_FILE_MAX_BYTES);
    const handle = await open(path, "r");
    let text: string;
    try {
      const buffer = Buffer.alloc(info.size - start);
      await handle.read(buffer, 0, buffer.length, start);
      text = buffer.toString("utf8");
    } finally {
      await handle.close();
    }
    const lines = text.split("\n");
    if (start > 0) lines.shift(); // the first line of a tail window may be cut
    lines.pop(); // the text after the last newline is still being written (or empty)
    const records: unknown[] = [];
    lines.forEach((line, index) => {
      if (!line.trim()) return;
      try { records.push(JSON.parse(line)); } catch {
        throw new SourceAdapterError("SOURCE_RECORD_INVALID", `本机来源第 ${index + 1} 行不是 JSON，整份按未知处理。`);
      }
    });
    return { records: records.slice(-LOCAL_MAX_RECORDS), observedAt: info.mtime.toISOString(), freshnessSeconds: this.options.freshnessSeconds };
  }
}

/**
 * local-git:///abs/repo — the newest commits of the checked-out branch. One commit is one
 * event: id = commit hash, happenedAt = committer time (with zone). Read live, so the source
 * is observed now; a quiet repository is normal, not stale.
 */
export const LOCAL_GIT_PINNED = ["-c", "log.showSignature=false", "-c", "gpg.program=false", "-c", "gpg.ssh.program=false",
  "-c", "gpg.x509.program=false", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "log.mailmap=false",
  // Retest P2-N16: a repo config of i18n.logOutputEncoding=UTF-16 made git log unparseable; pin UTF-8 (command line wins).
  "-c", "i18n.logOutputEncoding=utf-8"];
export class LocalGitSourceAdapter extends LocalSnapshotAdapter {
  protected async load() {
    const parsed = localSourcePath(this.options.sourceRef);
    if (!parsed.ok) throw new SourceAdapterError("SOURCE_CONFIGURATION_INVALID", parsed.error);
    const repo = await resolvedInside(parsed.path, this.options.root ?? localSourceRoot());
    let stdout: string;
    try {
      // Retest P0-C: the repository may be one a sub-Bot can write; its own config must not name a program git runs
      // here (log.showSignature + gpg.program ran a script in the worker). Command-line -c wins over the repo config.
      ({ stdout } = await run("git", ["-C", repo, ...LOCAL_GIT_PINNED, "log", "--no-show-signature", `-n${LOCAL_MAX_RECORDS}`, "--no-color",
        "--format=%H%x1f%cI%x1f%aI%x1f%an%x1f%P%x1f%s%x1e"], {
        timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? homedir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0" },
      }));
    } catch {
      throw new SourceAdapterError("SOURCE_UNAVAILABLE", `本机仓库 ${basename(repo)} 读不出提交记录。`);
    }
    const records = stdout.split("\x1e").map((row) => row.replace(/^\n/, "")).filter(Boolean).map((row) => {
      const [commit, committedAt, authoredAt, author, parents, subject] = row.split("\x1f");
      return {
        sourceEventId: commit!.slice(0, 40), objectType: null, objectRef: basename(repo), happenedAt: committedAt,
        payload: { commit, author, subject: (subject ?? "").slice(0, 500), authoredAt, parents: (parents ?? "").split(" ").filter(Boolean).length },
      };
    }).reverse(); // oldest first, like an event log
    const now = (this.options.now ?? (() => new Date()))();
    return { records, observedAt: now.toISOString(), freshnessSeconds: this.options.freshnessSeconds ?? 60 };
  }
}
