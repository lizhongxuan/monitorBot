import { describe, expect, it } from "vitest";
import { recoveryNotificationEnabled } from "./notification-policy.ts";

describe("notification policy", () => {
  it("sends recovery notices only when the approved policy explicitly enables them", () => {
    expect(recoveryNotificationEnabled({ recoveryNotification: true })).toBe(true);
    expect(recoveryNotificationEnabled({ recoveryNotification: false })).toBe(false);
    expect(recoveryNotificationEnabled({})).toBe(false);
    expect(recoveryNotificationEnabled(null)).toBe(false);
    expect(recoveryNotificationEnabled({ recoveryNotification: "true" })).toBe(false);
  });
});
