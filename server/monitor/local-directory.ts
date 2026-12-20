import { constants } from "node:fs";
import { open, lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, parse } from "node:path";
import { homedir } from "node:os";
import type { LocalTableFile } from "./local-tables.ts";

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
