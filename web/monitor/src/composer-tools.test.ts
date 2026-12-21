import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatApi } from "./api";
import { canAddTable, prepareAttachments } from "./composer-tools";
import { clearOutgoing, readOutbox, saveOutgoing } from "./draft-storage";

const sheet = (name: string, content = "客户编号\n007") => new File([content], name, { type: "text/csv" });
const first = { name: "甲.csv", mime: "text/csv", data: "MDA3" };
const read = vi.fn();

describe("主会话本机附件", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "FileReader",
      class {
        onload!: () => void;
        onerror!: () => void;
        result = "";
        async readAsDataURL(file: File) {
          read(file.name);
          if (file.name === "读失败.tsv") return this.onerror();
          this.result = "data:" + file.type + ";base64," + Buffer.from(await file.arrayBuffer()).toString("base64");
          this.onload();
        }
      },
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    read.mockClear();
  });

  it("同一请求按选择顺序发送原件字节；单份图片仍可预览", async () => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
    vi.stubGlobal("fetch", send);
    const sources = [sheet("乙.TSV"), sheet("丙.json", '["007"]'), sheet("丁.xlsx")];
    const files = await prepareAttachments(sources, [first], true);
    expect(files.map((f) => f.name)).toEqual(["甲.csv", "乙.TSV", "丙.json", "丁.xlsx"]);
    expect(files.map((f) => atob(f.data).length)).toEqual([3, ...sources.map((f) => f.size)]);
    const image = new File(["png"], "截图.png", { type: "image/png" });
    const single = await prepareAttachments([image], [], false);
    expect(single[0]).toEqual({ name: "截图.png", mime: "image/png", data: "cG5n" });
    expect(canAddTable(single)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    const body = {
      chatId: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
      message: "合成一份",
      attachments: files,
    };
    await chatApi.send(body);
    expect(send).toHaveBeenCalledOnce();
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe("/api/monitor/chats/messages");
    expect(init).toMatchObject({ mode: "same-origin", redirect: "error" });
    expect(JSON.parse(String(init.body))).toEqual(body);
  });

  it("整组先检查数量、格式、空文件和总大小；失败不读文件", async () => {
    const pair = [sheet("一.csv"), sheet("二.csv")];
    await expect(prepareAttachments(pair, [], false)).rejects.toThrow(/一个/);
    await expect(prepareAttachments([...pair, sheet("说明.pdf")], [], true)).rejects.toThrow(/CSV/);
    await expect(prepareAttachments([sheet("空.csv", "")], [first], true)).rejects.toThrow(/非空/);
    await expect(prepareAttachments(Array(32).fill(pair[0]), [first], true)).rejects.toThrow(/32/);
    await expect(
      prepareAttachments([new File([new Uint8Array(8 * 1024 * 1024 - 2)], "大.csv")], [first], true),
    ).rejects.toThrow(/8 MB/);
    expect(canAddTable([{ ...first, savedId: "saved" }])).toBe(false);
    expect(canAddTable([{ ...first, versionId: "v-file" }])).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("一份读取失败不部分加入，已有附件保留，允许重选", async () => {
    const current = [first];
    await expect(prepareAttachments([sheet("二.csv"), sheet("读失败.tsv")], current, true)).rejects.toThrow(/读取失败/);
    expect(current).toEqual([first]);
    expect(
      await prepareAttachments(
        Array.from({ length: 31 }, (_, i) => sheet(i + ".csv")),
        current,
        true,
      ),
    ).toHaveLength(32);
  });

  it("多附件只在当前成员的内存发件箱可重试，连发和乱序回执都不把文件内容写进草稿存储", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    const key = "scope:composer:main";
    const tables = {
      requestId: crypto.randomUUID(),
      message: "处理两份文件",
      attachments: [first, { ...first, name: "乙.csv" }],
    };
    const next = { requestId: crypto.randomUUID(), message: "按更新时间" };
    saveOutgoing(key, tables);
    expect([...store.values()]).toEqual([]);
    saveOutgoing(key, next);
    expect(readOutbox(key)).toEqual([tables, next]);
    expect(readOutbox("other")).toEqual([]);
    expect(JSON.parse(store.get(key + ":outgoing")!)).toEqual([next]);
    clearOutgoing(key, next.requestId);
    expect([...store.values()]).toEqual([]);
    expect(readOutbox(key)).toEqual([tables]);
    clearOutgoing(key, tables.requestId);
    expect(readOutbox(key)).toEqual([]);
  });
});
