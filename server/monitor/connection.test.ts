import { describe, expect, it } from "vitest";
import { evaluateAttempts, type Attempt } from "./connection.ts";
import { createRegisteredSourceAdapter } from "./adapters/source/factory.ts";

const condition = { userId: "demo-user-01", minutes: 5, count: 3 };
const row = (minute: number, extra: Partial<Attempt> = {}): Attempt => ({
  userId: condition.userId, attemptId: "A-" + minute, complete: true,
  result: "failed", happenedAt: new Date(Date.UTC(2026,11,14,1,minute)).toISOString(), ...extra,
});
const first = row(0), second = row(2), third = row(4);

describe("connection attempts by event time", () => {
  it.each([
    ["within", [first,second,third],"RISK"],
    ["shuffled", [third,first,second],"RISK"],
    ["inclusive boundary", [first,second,row(5)],"RISK"],
    ["expired", [first,second,row(6)],"PASS"],
    ["reset", [first,second,row(3,{result:"success"}),third],"PASS"],
    ["duplicate", [first,second,second],"PASS"],
    ["other user", [first,second,row(4,{userId:"demo-user-02"})],"PASS"],
    ["missing segment", [first,row(2,{complete:false}),third],"UNKNOWN"],
    ["identity conflict", [first,second,row(2,{result:"success"}),third],"UNKNOWN"],
    ["unknown order", [first,second,row(2,{attemptId:"B"})],"UNKNOWN"],
  ] as const)("%s", (_, rows, result) => {
    const observed=evaluateAttempts([...rows],condition);
    expect(observed.outcome).toBe(result);
    if(result==="RISK") expect(observed.attempts.map(a=>a.attemptId).slice(0,2)).toEqual(["A-0","A-2"]);
  });
  it("resumes a saved cursor with the same unique requests after an adapter restart", async () => {
    const opts={ sourceId:"conn-test", sourceRef:"fixture://simulated-user/demo-user-01",
      objectType:"connection_attempt", scope:{userId:condition.userId}, cadenceSeconds:300,
      freshnessSeconds:600, observedAt:third.happenedAt };
    const input={sourceId:opts.sourceId, scope:opts.scope,now:new Date(third.happenedAt)};
    const adapter=createRegisteredSourceAdapter(opts,"test");
    const a=await adapter.readPage({...input,limit:2,cursor:null});
    expect(a.nextCursor).toBeTruthy();
    const b=await createRegisteredSourceAdapter(opts,"test").readPage({...input,limit:3,cursor:a.nextCursor});
    const full=await adapter.readPage({...input,limit:10,cursor:null});
    expect([...a.records,...b.records]).toEqual(full.records);
    expect(new Set(full.records.map(x=>x.payload.attemptId)).size).toBe(5);
    await expect(adapter.readPage({...input,scope:{userId:"demo-user-02"},limit:3,cursor:null})).rejects.toThrow();
    expect(()=>createRegisteredSourceAdapter(opts,"production")).toThrow();
  });
});
