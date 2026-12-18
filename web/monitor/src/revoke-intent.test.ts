import { describe, expect, it } from "vitest";
import { requestIntent, revokeIntent } from "../../../server/routes/monitor/demo/request-intent.ts";

describe("D5 revokeIntent", () => {
  it("a whole sentence 不对 / 改回去 / 撤回 asks for the revoke card", () => {
    for (const said of ["不对", "改回去", "撤回", "不对。", "撤回！", "  改回来  ", "错了", "不对，改回去", "撤回吧"])
      expect(revokeIntent(said), said).toBe(true);
  });
  it("a longer sentence is an ordinary message", () => {
    for (const said of ["不对劲，帮我查一下", "不对，这个有问题", "撤回昨天那条消息怎么做", "监控支付接口", ""])
      expect(revokeIntent(said), said).toBe(false);
  });
  it("is never a monitor request", () => {
    for (const said of ["不对", "改回去", "撤回"]) expect(requestIntent(said), said).toBeUndefined();
  });
});
