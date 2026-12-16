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

describe("R6 P2-5: the main Bot's upstream id is fixed per member", async () => {
  const { mainBotUpstreamId } = await import("../../routes/monitor/native-bots.ts");
  it("is the same every time, UUID-shaped, and differs between members", () => {
    const a = { organizationId: "o", projectId: "p", userId: "me" };
    expect(mainBotUpstreamId(a)).toBe(mainBotUpstreamId({ ...a }));
    expect(mainBotUpstreamId(a)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(mainBotUpstreamId({ ...a, userId: "you" })).not.toBe(mainBotUpstreamId(a));
  });
});

describe("R6 P2-7 / P2-16: requirement size and secrets", async () => {
  const { revisedSpec, MAX_SPEC, ANSWER_ROOM } = await import("../tasks.ts");
  const { MAX_ASKS } = await import("../ledger/ask.ts");
  const { redactSecrets, SECRET } = await import("../../routes/monitor/shared.ts");
  it("stops a requirement that grew past the cap instead of growing the planning prompt", () => {
    expect(revisedSpec("旧需求", 2, "加一列")).toContain("【第 2 版修改");
    expect(() => revisedSpec("x".repeat(MAX_SPEC), 3, "再改")).toThrow(/累计需求已超过/);
  });
  it("final review P2-11: answers to the sub-Bot's questions always fit, even on a requirement at the cap", () => {
    // The longest answer respondAsk writes: a 400-character question and a 4000-character answer.
    const qa = `你问我：${"问".repeat(400)}\n我的回答：${"答".repeat(4000)}`;
    let spec = "x".repeat(MAX_SPEC);
    for (let i = 0; i < MAX_ASKS; i++) spec = revisedSpec(spec, i + 2, qa, MAX_SPEC + ANSWER_ROOM);
    expect(spec.length).toBeLessThanOrEqual(MAX_SPEC + ANSWER_ROOM);
  });
  it("masks keys and passwords before a requirement is kept as a regression sample", () => {
    const text = redactSecrets("用 sk-abcdefghijklmnopqrstu 登录，密码：hunter2，Bearer abc.def 也行");
    expect(text).not.toMatch(/abcdefghijklmnop|hunter2|abc\.def/);
    expect(SECRET.test(text.replace(/\*\*\*/g, ""))).toBe(true); // the labels stay; only values are masked
  });
});
