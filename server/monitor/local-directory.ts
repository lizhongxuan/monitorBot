import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, parse } from "node:path";
import { homedir } from "node:os";
import type { LocalTableFile } from "./local-tables.ts";
import type { CollectionFile, CollectionZone } from "./local-collection.ts";

// The browser supplies a path only through the explicit owner approval, never through a model proposal.
// Pin both the canonical location and its identity. Reject links, multi-linked files and unstable reads.
export type ApprovedDirectory = { root: string; identity: string };
const invalid = (): never => {
  throw new Error("请指定独立的本机报价文件夹，核对目录、文件格式和读取权限。");
};
export async function identifyDirectory(path: string): Promise<ApprovedDirectory> {
  if (!isAbsolute(path) || path.includes("\0") || path.split("/").includes("..")) return invalid();
  const root = normalize(path).replace(/\/+$/, "");
  if (!root || root === parse(root).root || root === homedir()) return invalid();
  const actual = await realpath(root);
  if (actual === parse(actual).root || actual === homedir()) return invalid();
  // macOS exposes /tmp and /var through aliases. Once confirmed only use the resolved path.
  if ((await lstat(root)).isSymbolicLink()) return invalid();
  const d = await lstat(actual, { bigint: true });
  if (!d.isDirectory() || d.isSymbolicLink()) return invalid();
  return { root: actual, identity: d.dev + ":" + d.ino };
}

export async function readApprovedDirectory(grant: ApprovedDirectory): Promise<LocalTableFile[]> {
  const check = async () => {
    const current = await identifyDirectory(grant.root);
    if (current.root !== grant.root || current.identity !== grant.identity) return invalid();
    return lstat(grant.root, { bigint: true });
  };
  const before = await check();
  const entries = await readdir(grant.root, { withFileTypes: true });
  if (entries.length > 128) return invalid();
  const data = entries.filter((f) => /\.(csv|json)$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
  if (!data.length || data.length > 32) return invalid();
  const out: LocalTableFile[] = [];
  let left = 8 * 1024 * 1024;
  const seen = new Map<string, string>();
  for (const entry of data) {
    if (!entry.isFile() || entry.isSymbolicLink() || /[\x00-\x1f/\\]/.test(entry.name)) return invalid();
    await check();
    const name = entry.name,
      path = join(grant.root, name);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(left)) return invalid();
      const bytes = Buffer.alloc(Number(stat.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return invalid();
        offset += bytesRead;
      }
      seen.set(path, [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":"));
      left -= bytes.length;
      out.push({ name, bytes });
    } finally {
      await handle.close();
    }
  }
  for (const [path, key] of seen) {
    const st = await lstat(path, { bigint: true });
    if (key !== [st.dev, st.ino, st.size, st.ctimeNs].join(":")) return invalid();
  }
  if (before.ctimeNs !== (await check()).ctimeNs) return invalid();
  return out;
}

export interface CollectionReadFile extends CollectionFile {
  bytes: Buffer;
}

export interface ApprovedCollectionSnapshot {
  directory: ApprovedDirectory;
  coverageComplete: boolean;
  incompleteReason?: string;
  files: CollectionReadFile[];
  manifestPresent: boolean;
  unchanged: () => Promise<boolean>;
}

interface ManifestEntry {
  memberId?: string;
  version?: string;
  replaces?: string;
  submittedAt?: string;
  zone?: CollectionZone;
}

function parseManifest(bytes: Buffer): Map<string, ManifestEntry> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const map = new Map<string, ManifestEntry>();
  const add = (key: unknown, item: unknown) => {
    if (typeof key !== "string" || !key.trim() || !item || typeof item !== "object" || Array.isArray(item)) return false;
    const rec = item as Record<string, unknown>;
    const entry: ManifestEntry = {};
    if (typeof rec.memberId === "string" && rec.memberId.trim()) entry.memberId = rec.memberId.trim();
    if (typeof rec.version === "string" && rec.version.trim()) entry.version = rec.version.trim();
    if (typeof rec.replaces === "string" && rec.replaces.trim()) entry.replaces = rec.replaces.trim();
    if (typeof rec.submittedAt === "string" && rec.submittedAt.trim()) entry.submittedAt = rec.submittedAt.trim();
    if (rec.zone === "formal" || rec.zone === "draft") entry.zone = rec.zone;
    if (map.has(key.trim()) || ["memberId","version","replaces","zone","submittedAt"].some(k => k in rec && !(k in entry))) return false;
    if (entry.submittedAt && (!Number.isFinite(Date.parse(entry.submittedAt)) || !/(Z|[+-]\d\d:\d\d)$/.test(entry.submittedAt))) return false;
    map.set(key.trim(), entry);
    return true;
  };
  if (Array.isArray(obj.files)) {
    for (const item of obj.files) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const rec = item as Record<string, unknown>;
      const key = rec.path ?? rec.file ?? rec.name;
      if (!add(key, rec)) return null;
    }
    return map;
  }
  if (obj.files && typeof obj.files === "object" && !Array.isArray(obj.files)) {
    for (const [k, v] of Object.entries(obj.files as Record<string, unknown>)) {
      if (!add(k, v)) return null;
    }
    return map;
  }
  return null;
}

async function readRegularFileBounded(
  fullPath: string,
  maxBytes: number,
  seen: Map<string, string>,
): Promise<Buffer | null> {
  const handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(maxBytes)) return null;
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    seen.set(fullPath, [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":"));
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function readApprovedCollectionDirectory(
  dirRecord: ApprovedDirectory,
  opts?: { maxFiles?: number; maxTotalBytes?: number; now?: Date },
): Promise<ApprovedCollectionSnapshot> {
  const maxFiles = Math.min(opts?.maxFiles ?? 32, 32);
  const maxTotalBytes = Math.min(opts?.maxTotalBytes ?? 8 * 1024 * 1024, 8 * 1024 * 1024);
  const observedAt = (opts?.now ?? new Date()).toISOString();

  const checkRoot = async () => {
    const current = await identifyDirectory(dirRecord.root);
    if (current.root !== dirRecord.root || current.identity !== dirRecord.identity) return invalid();
    return lstat(dirRecord.root, { bigint: true });
  };

  // Root identity mismatch always throws so caller treats it as revoked/replaced.
  const beforeRoot = await checkRoot();

  const incomplete = (incompleteReason: string, manifestPresent = false): ApprovedCollectionSnapshot => ({
    directory: dirRecord,
    coverageComplete: false,
    incompleteReason,
    files: [],
    unchanged: async () => false,
    manifestPresent,
  });

  const seen = new Map<string, string>();
  const subdirStats = new Map<string, bigint>();
  let manifestPresent = false;
  let manifestMap = new Map<string, ManifestEntry>();

  const rootEntries = await readdir(dirRecord.root, { withFileTypes: true });
  if (rootEntries.length > 128) return incomplete("目录内文件数量超出限制，未查全。");

  // Reject any symlinks in root immediately.
  for (const entry of rootEntries) {
    if (entry.isSymbolicLink() || /[\x00-\x1f/\\]/.test(entry.name)) {
      return incomplete("目录内存在符号链接或异常文件名，未查全。");
    }
  }

  // Read optional manifest.json in root.
  const manifestEntry = rootEntries.find((e) => e.name === "manifest.json");
  if (manifestEntry) {
    manifestPresent = true;
    if (!manifestEntry.isFile()) return incomplete("manifest.json 不是常规文件，未查全。", true);
    try {
      const mBytes = await readRegularFileBounded(join(dirRecord.root, "manifest.json"), 256 * 1024, seen);
      if (!mBytes) return incomplete("无法完整读取 manifest.json，未查全。", true);
      const parsed = parseManifest(mBytes);
      if (!parsed) return incomplete("manifest.json 格式无效，未查全。", true);
      manifestMap = parsed;
    } catch {
      return incomplete("读取 manifest.json 失败，未查全。", true);
    }
  }

  type Discovered = { relPath: string; fullPath: string; name: string; defaultZone: CollectionZone };
  const discovered: Discovered[] = [];
  const dataPattern = /\.(csv|tsv|xlsx|json)$/i;

  for (const entry of rootEntries) {
    if (entry.name === "manifest.json") continue;
    if (entry.isFile() && dataPattern.test(entry.name)) {
      discovered.push({
        relPath: entry.name,
        fullPath: join(dirRecord.root, entry.name),
        name: entry.name,
        defaultZone: "formal",
      });
    } else if (entry.isDirectory() && (entry.name === "formal" || entry.name === "draft")) {
      const subPath = join(dirRecord.root, entry.name);
      const subStat = await lstat(subPath, { bigint: true });
      if (!subStat.isDirectory() || subStat.isSymbolicLink()) {
        return incomplete(`子目录 ${entry.name} 不是常规目录，未查全。`, manifestPresent);
      }
      subdirStats.set(subPath, subStat.ctimeNs);
      const subEntries = await readdir(subPath, { withFileTypes: true });
      if (subEntries.length > 128) {
        return incomplete(`子目录 ${entry.name} 内文件数量超出限制，未查全。`, manifestPresent);
      }
      for (const sub of subEntries) {
        if (sub.isSymbolicLink() || /[\x00-\x1f/\\]/.test(sub.name)) {
          return incomplete(`子目录 ${entry.name} 存在符号链接或异常文件名，未查全。`, manifestPresent);
        }
        if (sub.isFile() && dataPattern.test(sub.name)) {
          discovered.push({
            relPath: `${entry.name}/${sub.name}`,
            fullPath: join(subPath, sub.name),
            name: sub.name,
            defaultZone: entry.name,
          });
        }
      }
    }
  }

  discovered.sort((a, b) => a.relPath.localeCompare(b.relPath));
  if (discovered.length > maxFiles) {
    return incomplete(`文件数超过上限 ${maxFiles}，未查全。`, manifestPresent);
  }

  const files: CollectionReadFile[] = [];
  let bytesLeft = maxTotalBytes;

  for (const item of discovered) {
    await checkRoot();
    let bytes: Buffer | null;
    try {
      bytes = await readRegularFileBounded(item.fullPath, bytesLeft, seen);
    } catch {
      return incomplete(`无法读取文件 ${item.relPath}，未查全。`, manifestPresent);
    }
    if (!bytes) {
      return incomplete(`文件 ${item.relPath} 大小或链接状态异常，未查全。`, manifestPresent);
    }
    bytesLeft -= bytes.length;
    const meta = manifestMap.get(item.relPath) ?? manifestMap.get(item.name);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files.push({
      path: item.relPath,
      name: item.name,
      zone: item.defaultZone === "draft" ? "draft" : meta?.zone ?? item.defaultZone,
      ...(meta?.memberId ? { memberId: meta.memberId } : {}),
      ...(meta?.version ? { version: meta.version } : {}),
      ...(meta?.replaces ? { replaces: meta.replaces } : {}),
      ...(meta?.submittedAt ? { submittedAt: meta.submittedAt } : {}),
      sha256,
      observedAt,
      bytes,
    });
  }

  // Recheck metadata again after verification without rereading the owner's files.
  const unchanged = async () => {
    try {
      for (const [filePath, key] of seen) {
        const st = await lstat(filePath, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n || key !== [st.dev, st.ino, st.size, st.ctimeNs].join(":")) return false;
      }
      for (const [subPath, beforeCtime] of subdirStats) {
        const st = await lstat(subPath, { bigint: true });
        if (!st.isDirectory() || st.ctimeNs !== beforeCtime) return false;
      }
      return (await checkRoot()).ctimeNs === beforeRoot.ctimeNs;
    } catch { return false; }
  };
  if (!await unchanged()) return incomplete("读取期间文件或目录发生变化，未查全。",manifestPresent);

  return {
    directory: dirRecord,
    coverageComplete: true,
    unchanged,
    files,
    manifestPresent,
  };
}
