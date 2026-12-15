import { describe, expect, it } from "vitest";
import { offlineError } from "./runner.ts";

// R6 P2-1: only a failed connection is "offline" (waited for); anything else is a counted failure.
describe("R6 P2-1 offline means a failed connection", () => {
  it("waits for 503, refused connections and timeouts", () => {
    expect(offlineError(Object.assign(new Error("x"), { statusCode: 503 }))).toBe(true);
    expect(offlineError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }))).toBe(true);
    expect(offlineError(Object.assign(new Error("t"), { name: "TimeoutError" }))).toBe(true);
  });
  it("does not wait for a refusal, a bug, a database error or a malformed reply", () => {
    expect(offlineError(Object.assign(new Error("x"), { statusCode: 502 }))).toBe(false);
    expect(offlineError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(offlineError(Object.assign(new Error("deadlock detected"), { code: "40P01" }))).toBe(false);
    expect(offlineError(new SyntaxError("Unexpected token < in JSON"))).toBe(false);
  });
});
