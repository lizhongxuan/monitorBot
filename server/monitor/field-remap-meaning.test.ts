import { describe, expect, it } from "vitest";
import { meaningCheck, unitOf } from "./field-remap.ts";

// R6 P1-8: a rename with the same JS type can still change meaning; it must not switch on its own.
const rule = (field: string) => ({ checks: [{ field, op: "gt", value: 500 }] });
const rows = (field: string, values: number[], outcome = (v: number) => (v > 500 ? "RISK" : "PASS")) =>
  values.map((v) => ({ payload: { [field]: v }, outcome: outcome(v) }));

describe("R6 P1-8 field remap keeps the meaning", () => {
  it("reads the unit from the field name", () => {
    expect(unitOf("latency_ms")).toBe("ms");
    expect(unitOf("latency_s")).toBe("s");
    expect(unitOf("durationSec")).toBe("sec");
    expect(unitOf("metrics.size_kb")).toBe("kb");
    expect(unitOf("status")).toBe("");
  });

  it("refuses latency_ms -> latency_s (unit suffix), and a same-named field whose magnitude changed", () => {
    const history = rows("latency_ms", [100, 200, 300, 700, 800, 900]);
    const unit = meaningCheck({ mapping: { latency_ms: "latency_s" }, v2: rule("latency_s"), history, fresh: rows("latency_s", [0.1, 0.2, 0.9]) });
    expect(unit).toMatchObject({ id: "meaning", ok: false, detail: expect.stringContaining("单位后缀不同") });
    const scale = meaningCheck({ mapping: { latency_ms: "latency" }, v2: rule("latency"), history: rows("latency_ms", [100, 200, 300, 700, 800, 900]),
      fresh: rows("latency", [0.1, 0.2, 0.9]) });
    expect(scale.ok).toBe(false);
  });

  it("refuses when fresh data stops producing the history's risks", () => {
    const history = rows("latency", [600, 700, 800, 900, 650, 100]);
    const check = meaningCheck({ mapping: { latency: "lat" }, v2: rule("lat"), history, fresh: rows("lat", [400, 450, 480]) });
    expect(check).toMatchObject({ ok: false, detail: expect.stringContaining("风险比例") });
  });

  it("accepts a plain rename with the same unit and magnitude", () => {
    const history = rows("latency_ms", [100, 200, 300, 700, 800, 900]);
    const check = meaningCheck({ mapping: { latency_ms: "lat_ms" }, v2: rule("lat_ms"), history, fresh: rows("lat_ms", [150, 650, 250, 750]) });
    expect(check).toMatchObject({ ok: true });
  });
});
