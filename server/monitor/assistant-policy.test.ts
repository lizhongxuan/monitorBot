import { describe, expect, it } from "vitest";
import { ALWAYS_CONFIRM, decide } from "./authorization.ts";
import { policyInstruction, policyVersion, protectedActions } from "./assistant-policy.ts";
import { redactSecrets, maskToolText, SECRET } from "../routes/monitor/shared.ts";

describe("execution boundaries", () => {
  it("all roles receive all 12 rules and every per-use action", () => {
    expect(Object.keys(protectedActions)).toEqual(ALWAYS_CONFIRM);
    for (const role of ["main", "worker", "review"] as const) {
      const message = policyInstruction(role);
      expect(message).toContain(policyVersion);
      expect(message.split("\n").filter((line) => /^T\d+ /.test(line))).toHaveLength(12);
      for (const action of ALWAYS_CONFIRM) {
        expect(message).toContain(protectedActions[action]);
        expect(
          decide({ kind: action }, { id: "example", revision: 1, executor: null }, { root: null, grants: [] }),
        ).toBe("ask");
      }
    }
  });
  it.each([
    "验证码是 123456",
    "动态码：12X4BZ",
    "OTP is 123 456",
    "123456 is your verification code",
    "123456为校验码",
  ])("protects a one-time value before chat and in evidence (%s)", (text) => {
    expect(SECRET.test(text)).toBe(true);
    expect(redactSecrets(text)).not.toMatch(/123|12X4/);
  });
  it("keeps non-secret questions and masks structured data", () => {
    for (const text of ["收不到验证码怎么办？", "验证码过期了", "What is a verification code?"])
      expect(SECRET.test(text)).toBe(false);
    expect(maskToolText('{"otp":"012345","verification_code":"123456"}')).toBe(
      '{"otp":"***","verification_code":"***"}',
    );
  });
});
