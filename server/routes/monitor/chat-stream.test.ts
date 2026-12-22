import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatStreams } from "./chat-stream.ts";

const origin = "http://127.0.0.1:28799";
const user = {kind:"message", threadId:"thread", message:{role:"user", id:"receipt", sendId:"send"}};
const delta = (id: string, delta: string, overrides = {}) => ({
  kind:"runtime", event:{type:"content.delta", threadId:"thread", turnId:"provider", eventId:id,
    itemId:"item", streamKind:"assistant_text", delta, ...overrides},
});
const streams = new ChatStreams();
async function start(thread="thread") {
  let enqueue!: (chunk: Uint8Array) => void;
  const body = new ReadableStream<Uint8Array>({start(controller) { enqueue = x => controller.enqueue(x); }});
  vi.spyOn(globalThis,"fetch").mockResolvedValue(new Response(body,{headers:{"content-type":"text/event-stream"}}));
  await streams.start(origin, thread, "bot", "send");
  return (...frames: object[]) => {
    const buf = Buffer.from(frames.map(f => "id: 1\r\ndata: " + JSON.stringify(f) + "\r\n\r\n").join(""));
    // Split both CRLFs and Chinese characters across network reads.
    for(let i=0;i<buf.length;i+=7) enqueue(buf.subarray(i,i+7));
  };
}
afterEach(() => {streams.close();vi.restoreAllMocks();});
describe("active reply feed", () => {
  it("flushes the final text and wakes only the subscriber with the matching user receipt",async()=>{
    const emit=await start();
    const client=streams.subscribe("send","thread","receipt")!;
    let body="";
    client.on("data", chunk=>body+=chunk.toString());
    const patch={kind:"message.patch",threadId:"thread",
      message:{role:"bot",requestMessageId:"receipt",turnTerminal:true,text:"private"}};
    emit(user,delta("1","甲"),{...patch,threadId:"elsewhere"},
      {...patch,message:{...patch.message,requestMessageId:"other"}},delta("2","乙"),patch,patch);
    await vi.waitFor(()=>expect(client.writableEnded).toBe(true));
    expect(body).toContain('data: "甲乙"');
    expect(body.split("event: settled")).toHaveLength(2);
    expect(body).not.toContain("private");
  });

  it("accepts an early subscription, filters the executor feed, and resumes from one safe snapshot", async () => {
    const emit = await start();
    expect(streams.subscribe("send","other","receipt")).toBeUndefined();
    const client=streams.subscribe("send","thread","receipt")!;
    let body="";
    client.on("data", chunk => body+=chunk.toString());
    emit(delta("0","before"), user, delta("1","你好"), delta("1","duplicate"),
      delta("2","private",{streamKind:"reasoning"}),delta("3","other",{threadId:"another"}),
      delta("4","wrong turn",{turnId:"another"}),delta("5","wrong bot",{botId:"another"}),
      delta("6","世界"));
    await vi.waitFor(()=>expect(body).toContain('data: "你好世界"'));
    expect(body).not.toMatch(/before|private|duplicate|other|wrong/);
    emit(delta("7","。token=private"),delta("8","-value<｜DSML｜internal"));
    await vi.waitFor(()=>expect(body).toContain("token=***"));
    expect(body).not.toMatch(/private|value|internal/);
    expect(streams.subscribe("send","thread","wrong")).toBeUndefined();
    const next=streams.subscribe("send","thread","receipt")!;
    expect(next.read().toString()).toBe('data: "你好世界。token=***"\n\n');
    emit({...user,message:{...user.message,sendId:"another"}},delta("9","next user"));
    await vi.waitFor(()=>expect(client.writableEnded).toBe(true));
    expect(streams.subscribe("send","thread","receipt")).toBeUndefined();
    expect(body).not.toContain("next user");
  });

  it("keeps each public text item before and after tools, including on reconnect",async()=>{
    const emit=await start();
    const client=streams.subscribe("send","thread","receipt")!;
    let body="";
    client.on("data", chunk=>body+=chunk.toString());
    emit(user,delta("1","我先找一下这个文件。<think>hidden"),
      delta("2","private",{itemId:"tool",streamKind:"tool_input"}));
    await vi.waitFor(()=>expect(body).toContain('data: "我先找一下这个文件。"'));
    emit(delta("3","找到了",{itemId:"after"}),delta("4","。",{itemId:"after"}));
    const expected='data: "我先找一下这个文件。\\n\\n找到了。"\n\n';
    await vi.waitFor(()=>expect(body).toContain(expected));
    expect(body).not.toMatch(/private|hidden/);
    expect(streams.subscribe("send","thread","receipt")!.read().toString()).toBe(expected);
  });

  it("streams a source link across chunks without adding labels",async()=>{
    const emit=await start();
    const client=streams.subscribe("send","thread","receipt")!;
    let body="";
    client.on("data", chunk=>body+=chunk.toString());
    emit(user,delta("1","[来源](https://example.org/"));
    await vi.waitFor(()=>expect(body).toContain('https://example.org/"'));
    emit(delta("2","article)"));
    await vi.waitFor(()=>expect(body).toContain('[来源](https://example.org/article)"'));
    expect(body).not.toContain("本轮未核验");
  });

  it("fails closed on a mismatched receipt even if the browser subscribed first",async()=>{
    const emit=await start();
    const client=streams.subscribe("send","thread","wrong")!;
    emit(user,delta("1","wrong receipt"));
    await vi.waitFor(()=>expect(client.writableEnded).toBe(true));
    expect(client.read().toString()).toBe(": ready\n\n");
  });

  it("binds a worker subscription before its user event, never broadcasting unrelated turns",async()=>{
    const emit=await start("");
    const client=streams.subscribe("send","thread","receipt")!;
    let body="";
    client.on("data", chunk=>body+=chunk.toString());
    emit({...user,threadId:"other"},delta("1","unconfirmed"),user,delta("2","confirmed"),
      delta("3","other",{threadId:"other"}));
    await vi.waitFor(()=>expect(body).toContain('data: "confirmed"'));
    expect(body).not.toMatch(/unconfirmed|other/);
    expect(streams.subscribe("send","other","receipt")).toBeUndefined();
  });

  it.each(["message","message.patch"])("wakes once on a matching %s without exposing a plan", async kind => {
    let enqueue!: (s: Uint8Array) => void;
    const body = new ReadableStream<Uint8Array>({ start(c) { enqueue = x => c.enqueue(x); } });
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, {
      headers: { "content-type": "text/event-stream" }
    }));
    const wake = vi.fn();
    streams.watchTerminal(origin, "send", "thread", "receipt", wake);
    streams.watchTerminal(origin, "send", "thread", "receipt", wake);
    expect(request).toHaveBeenCalledTimes(1);
    expect(streams.subscribe("send", "thread", "receipt")).toBeUndefined();
    const terminal = {kind,threadId:"thread",message:{role:"bot", requestMessageId:"receipt",turnTerminal:true}};
    const emit = (frame: object) => enqueue(Buffer.from("data: "+JSON.stringify(frame)+"\n\n"));
    emit(delta("1","private plan"));
    emit({...terminal, threadId:"other"});
    emit({...terminal, message:{...terminal.message, requestMessageId:"other"}});
    emit({...terminal, message:{...terminal.message, turnTerminal:false}});
    await new Promise(resolve=>setImmediate(resolve));
    expect(wake).not.toHaveBeenCalled();
    expect(streams.awaitingTerminal("send")).toBe(true);
    emit(terminal);
    emit(terminal);
    await vi.waitFor(()=>expect(wake).toHaveBeenCalledExactlyOnceWith());
    expect(streams.awaitingTerminal("send")).toBe(false);
    expect(request.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    await body.cancel().catch(()=>{});
  });

  it("reconciles missed events and resumes normal checks on disconnect",async()=>{
    let close!:()=>void;
    const body=new ReadableStream<Uint8Array>({start(c){close=()=>c.close();}});
    vi.spyOn(globalThis,"fetch").mockResolvedValue(new Response(body,{headers:{"content-type":"text/event-stream"}}));
    const now=vi.spyOn(Date,"now").mockReturnValue(1000);
    const wake=vi.fn();
    streams.watchTerminal(origin,"send","thread","receipt",wake);
    expect(streams.awaitingTerminal("send")).toBe(false);
    await new Promise(resolve=>setImmediate(resolve));
    expect(streams.awaitingTerminal("send")).toBe(true);
    expect(streams.awaitingTerminal("other")).toBe(false);
    now.mockReturnValue(5001);
    expect(streams.awaitingTerminal("send")).toBe(false);
    expect(streams.awaitingTerminal("send")).toBe(true);
    close();
    await new Promise(resolve=>setImmediate(resolve));
    expect(streams.awaitingTerminal("send")).toBe(false);
    expect(wake).not.toHaveBeenCalled();
  });

  it("stops listening on settlement without a terminal frame", async () => {
    const request=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("disconnected"));
    const wake=vi.fn();
    streams.watchTerminal(origin,"send","thread","request",wake);
    streams.finish("send");
    expect(request.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    expect(wake).not.toHaveBeenCalled();
  });

  it("does not fail the chat when an older executor lacks the feed",async()=>{
    vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("offline"));
    await streams.start(origin,"thread","bot","send");
    expect(streams.subscribe("send","thread","receipt")).toBeUndefined();
  });
});
