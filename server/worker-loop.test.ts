import { describe, expect, it, vi } from "vitest";
import { runJobLoop } from "./worker.ts";
import type { MonitorDatabase } from "./monitor/store/database.ts";

describe("retest B P1-4: the job loop survives a failed turn", () => {
  it("a sweep that throws once (a database blip) is logged and retried; the loop keeps going", async () => {
    let sweeps = 0;
    const logged: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation(s => { logged.push(String(s)); return true; });
    try {
      await runJobLoop({
        database: {} as MonitorDatabase, scopes: [], schedulerKey: "loop-test", kinds: [], idleMs: 5, sweepEveryMs: 0,
        sweep: async () => { sweeps += 1; if (sweeps === 1) throw new Error("Connection terminated due to connection timeout"); },
        handle: async () => undefined, stopped: () => sweeps >= 3,
      });
    } finally { write.mockRestore(); }
    expect(sweeps).toBe(3);
    expect(logged.join("")).toContain("job loop turn failed (1): Connection terminated");
  }, 10_000);
});
