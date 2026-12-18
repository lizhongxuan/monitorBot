import { describe, expect, it } from "vitest";
import { fileView } from "./quoted-file.ts";
import { readChoice } from "./turn-decision.ts";

const csv = {name:"表.CSV",bytes:Buffer.from('\uFEFFid,"区,域",note\r\n1,上海,"第一行\n第二行"\r\n2,杭州,"A""B"\r\n')};
describe("local file quotes", () => {
  it("counts logical CSV rows, reads actual columns and selects a range excluding the header", () => {
    const counts = fileView(csv, {action:"file",view:"count"});
    expect(counts.answer).toContain("2 行数据、3 列");
    expect(counts.filePreview).toBeUndefined();
    expect(fileView(csv,{action:"file",view:"columns"}).filePreview).toBe('id,"区,域",note');
    expect(fileView(csv,{action:"file",view:"preview",start:2,limit:1}).filePreview).toBe('id,"区,域",note\n2,杭州,"A""B"');
    expect(fileView(csv,{action:"file",view:"preview",start:3}).answer).toContain("没有第 3 行");
  });
  it("bounds the local text, redacts credentials and clearly reports unreadable content", () => {
    const read = (raw: string) => fileView({name:"note.txt",bytes:Buffer.from(raw)}, {action:"file",view:"preview"});
    const result = read("token=private\n"+"字".repeat(5000));
    expect(result.answer).toContain("截断");
    expect(result.filePreview).not.toContain("private");
    expect(result.filePreview!.length).toBeLessThanOrEqual(4096);
    expect(read("\0binary").filePreview).toBeUndefined();
    expect(read("").answer).toContain("空");
    expect(read("一句\n二句\n三句").answer).toContain("3 行");
    expect(fileView({name:csv.name,bytes:Buffer.from('id,value\n1,"bad')},{action:"file",view:"preview"}).filePreview).toBeUndefined();
  });
  it("only accepts a read selection, never a path, target ID or command from the model", () => {
    const request={action:"file",view:"preview",start:2,limit:1};
    expect(readChoice(JSON.stringify(request))).toEqual(request);
    const chosen={...request,source:2};
    expect(readChoice(JSON.stringify(chosen))).toEqual(chosen);
    for (const extra of [{source:"2"},{source:0},{source:1.2},{start:-1},{limit:1.5},{view:"write"},{path:"other.csv"},{deliveryId:"some-id"},{command:"run"}])
      expect(readChoice(JSON.stringify({...request,...extra}))).toBeUndefined();
  });
});
