import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileDigest, keepAccepted, readKept } from "./acceptance.ts";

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

  it("publishes all files together and refuses conflicting retries of the same attempt",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"moni-attempt-"));
    dirs.push(dir);
    const kept=join(dir,"accepted");
    const judged=(path:string,content:string)=>({name:path,ok:true,path,sha256:createHash("sha256").update(content).digest("hex")});
    const original=[judged("a.txt","A"),judged("b.txt","B")];
    await writeFile(join(dir,"a.txt"),"A");
    expect(await keepAccepted(dir,original,kept)).toEqual(["b.txt"]);
    expect(await readKept(kept,"a.txt")).toBeUndefined();
    await writeFile(join(dir,"b.txt"),"B");
    expect(await Promise.all([keepAccepted(dir,original,kept),keepAccepted(dir,original,kept)])).toEqual([[],[]]);
    expect(await keepAccepted(dir,[original[0]!],kept)).toEqual(["b.txt"]);
    await writeFile(join(dir,"b.txt"),"new");
    expect(await keepAccepted(dir,[original[0]!,judged("b.txt","new")],kept)).toEqual(["b.txt"]);
    expect(await readKept(kept,"b.txt")).toEqual(Buffer.from("B"));
  });
});
