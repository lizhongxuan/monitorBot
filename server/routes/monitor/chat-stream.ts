import { PassThrough } from "node:stream";
import { appendItem, publicItem } from "./chat-text.ts";

// Only the active answer is transient. Polling still owns settlement, approvals and history.
type Frame = {
  kind?: string; threadId?: string;
  message?: { role?: string; id?: string; sendId?: string; requestMessageId?:string; turnTerminal?:boolean };
  event?: { threadId?: string; botId?: string; type?: string; eventId?: string; turnId?: string;
    itemId?: string; streamKind?: string; delta?: string; synthetic?: boolean };
};

// OpenMausBot may mark a previously received text as terminal by patching
// that same message. The provider's turn.completed alone is not a receipt.
function terminalFor(frame:Frame, thread:string, request:string) {
  return (frame.kind==="message" || frame.kind==="message.patch") && frame.threadId===thread &&
    frame.message?.role==="bot" && frame.message.requestMessageId===request && frame.message.turnTerminal===true;
}

const RECONCILE_MS=4000;
async function frames(body: ReadableStream<Uint8Array>, consume: (frame: Frame) => void) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const bytes of body) {
    pending += decoder.decode(bytes, {stream:true});
    const parts = pending.split(/\r?\n\r?\n/);
    pending = parts.pop()!;
    if (pending.length > 1_000_000) return;
    for (const part of parts) {
      const data = part.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
      if (data) consume(JSON.parse(data));
    }
  }
}

// Never pass through the executor's global feed, including reasoning, tool arguments or other threads.
export class ChatStreams {
  // Structured replies are private. A terminal receipt only wakes the normal
  // authenticated inspector. No event data can settle a turn or reach the UI.
  private wakeups = new Map<string, { stop:()=>void; nextCheck:number }>();

  // The live feed normally wakes settlement. Reconcile periodically in case
  // the terminal frame preceded subscription or a connection stalls.
  awaitingTerminal(turn:string) {
    const watch=this.wakeups.get(turn);
    if (!watch?.nextCheck) return false;
    const now=Date.now();
    if (now<watch.nextCheck) return true;
    watch.nextCheck=now+RECONCILE_MS;
    return false;
  }

  watchTerminal(origin: string, turn: string, thread: string, request: string, wake: () => void) {
    if (!thread || !request || this.wakeups.has(turn) || this.wakeups.size >= 20) return;
    const controller = new AbortController();
    const stop = () => {
      if (controller.signal.aborted) return;
      this.wakeups.delete(turn);
      clearTimeout(timer);
      controller.abort();
    };
    const timer = setTimeout(stop, 120_000);
    timer.unref();
    const watch={stop,nextCheck:0};
    this.wakeups.set(turn, watch);
    // Best effort, after POST. A missed frame, disconnect, queue or restart
    // just falls back to the ordinary database poll.
    void fetch(origin + "/api/events?screens=off", {
      headers: { Origin: origin, Accept: "text/event-stream" }, signal: controller.signal, redirect: "error", credentials: "omit",
    }).then(async response => {
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) return;
      watch.nextCheck=Date.now()+RECONCILE_MS;
      await frames(response.body, frame => {
        if (!controller.signal.aborted && terminalFor(frame,thread,request)) {
          stop();
          wake();
        }
      });
    }).catch(() => {}).finally(stop);
  }

  private live = new Map<string, {
    thread: string; bind:(id:string)=>void; listen: (expected: string) => PassThrough | undefined; stop: () => void;
  }>();

  async start(origin: string, thread: string, bot: string, turn: string) {
    if (this.live.size >= 20 || this.live.has(turn)) return;
    const controller = new AbortController();
    const clients = new Set<PassThrough>();
    let expected: string | undefined, request: string | undefined, providerTurn: string | undefined, item: string | undefined;
    let prior = "", text = "", preview = "", flush: NodeJS.Timeout | undefined;
    const seen = new Set<string>();
    const stop = () => {
      if (controller.signal.aborted) return;
      this.live.delete(turn);
      clearTimeout(expire);
      clearTimeout(flush);
      controller.abort();
      for (const client of clients) client.end();
    };
    const expire = setTimeout(stop, 5 * 60_000);
    expire.unref();
    const listen = (receipt: string) => {
      // The SSE user frame may arrive after the POST receipt and the browser subscription.
      if ((request && request !== receipt) || (expected && expected !== receipt) || clients.size >= 8) return;
      expected = receipt;
      const client = new PassThrough();
      clients.add(client);
      client.once("close", () => clients.delete(client));
      client.write(preview || ": ready\n\n");
      return client;
    };
    this.live.set(turn, {get thread(){return thread;}, bind:id=>{thread ||= id;}, listen, stop});
    const publish = () => {
      flush = undefined;
      // Redact across chunk boundaries and hold back unfinished credential-like tokens.
      const frame = "data: " + JSON.stringify(appendItem(prior, publicItem(text))) + "\n\n";
      if (frame === preview) return;
      preview = frame;
      for (const client of clients) {
        if (client.writableEnded || client.destroyed) clients.delete(client);
        else if (client.writableLength > 512_000) client.end();
        else client.write(frame);
      }
    };
    const consume = (frame: Frame) => {
      if (controller.signal.aborted) return; // More frames can already be buffered after a terminal patch.
      // Worker lookups reserve the generated sendId before the upstream thread exists.
      // A subscriber must still match the DB thread and exact user receipt below.
      if(!thread && frame.kind==="message" && frame.message?.role==="user" && frame.message.sendId===turn && frame.threadId)
        thread=frame.threadId;
      if(!thread)return;
      if (frame.kind === "message" && frame.threadId === thread && frame.message?.role === "user") {
        if ((expected && expected !== frame.message.id) || frame.message.sendId !== turn || (request && frame.message.id !== request)) return stop();
        request = frame.message.id;
        return;
      }
      if(request && terminalFor(frame,thread,request)){
        if(flush){clearTimeout(flush);publish();}
        // Signal only the matching receipt. The authenticated inspector still owns the result.
        if (expected === request) for (const client of clients) {
          if (!client.writableEnded && !client.destroyed) client.write("event: settled\ndata: {}\n\n");
        }
        return stop();
      }
      const e = frame.event;
      if (!request || frame.kind !== "runtime" || !e || e.threadId !== thread || e.synthetic ||
          (e.botId && e.botId !== bot)) return;
      if (e.type === "turn.started") {
        if (providerTurn && providerTurn !== e.turnId) return stop();
        providerTurn = e.turnId;
      }
      if (e.type !== "content.delta" || e.streamKind !== "assistant_text" || typeof e.delta !== "string" ||
          !e.delta || !e.eventId || seen.has(e.eventId) || (providerTurn && e.turnId && e.turnId !== providerTurn)) return;
      providerTurn ??= e.turnId;
      if (seen.size >= 50_000 || prior.length + text.length + e.delta.length > 100_000) return stop();
      seen.add(e.eventId);
      if (item && e.itemId && e.itemId !== item) {
        prior = appendItem(prior, publicItem(text).trim());
        text = "";
      }
      item = e.itemId ?? item;
      text += e.delta;
      if (!preview) publish();
      else flush ??= setTimeout(publish, 32);
    };
    // Subscribe before POST, including on a new thread. A missing feed must not block sending.
    const connect = setTimeout(stop, 1000);
    try {
      const response = await fetch(origin + "/api/events?screens=off", {
        headers: {Origin: origin, Accept: "text/event-stream"}, signal: controller.signal, redirect: "error", credentials: "omit",
      });
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) return stop();
      void frames(response.body, consume).catch(() => {}).finally(stop);
    } catch { stop(); } finally { clearTimeout(connect); }
  }

  // Called only after reading the current turn under the authenticated member's scope.
  subscribe(turn: string, thread: string, request: string) {
    const live = this.live.get(turn);
    // A verified DB receipt can precede the SSE user frame. Binding does not
    // authorize deltas until that frame matches both the sendId and receipt.
    if(thread && request)live?.bind(thread);
    return thread && request && live?.thread === thread ? live.listen(request) : undefined;
  }

  finish(turn: string) { this.wakeups.get(turn)?.stop(); this.live.get(turn)?.stop(); }
  close() { for (const {stop} of this.wakeups.values()) stop(); for (const live of this.live.values()) live.stop(); }
}
