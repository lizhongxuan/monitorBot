import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileDigest } from "./acceptance.ts";

// R3b P3-5: the chat compares a told file's sha256 on every read (chat.ts deliveryCheck); a digest needs no text.
describe("fileDigest", () => {
  const dirs: string[] = [];
  afterEach(async () => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

  it("hashes the bytes without decoding them as utf8, binary or text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flya-digest-"));
    dirs.push(dir);
    const binary = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3]);
    await writeFile(join(dir, "a.bin"), binary);
    await writeFile(join(dir, "b.txt"), "第一行\n");
    const decode = vi.spyOn(Buffer.prototype, "toString");
    expect(await fileDigest(dir, "a.bin")).toBe(createHash("sha256").update(binary).digest("hex"));
    expect(await fileDigest(dir, "b.txt")).toBe(createHash("sha256").update("第一行\n").digest("hex"));
    expect(decode.mock.calls.filter(([encoding]) => encoding === "utf8")).toEqual([]);
    expect(await fileDigest(dir, "missing.txt")).toBeUndefined();
    expect(await fileDigest(dir, "../a.bin")).toBeUndefined();
  });
});
