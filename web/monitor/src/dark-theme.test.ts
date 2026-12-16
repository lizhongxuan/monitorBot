import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script, no types
import { darkColor, generate, OUT, rules } from "../dark-theme.mjs";
import { endpointProblems, splitParams } from "./ToolEndpoints";

// Tool final audit P2-11: every page follows the system dark mode; no colour in a stylesheet is left without a dark one.
describe("dark mode", () => {
  it("dark.css is exactly what dark-theme.mjs makes from the stylesheets (run node web/monitor/dark-theme.mjs after a colour change)", () => {
    expect(readFileSync(OUT, "utf8")).toBe(generate());
  });
  it("every rule with a colour has a dark rule with the same declarations", () => {
    const dark = readFileSync(OUT, "utf8");
    const dir = join(import.meta.dirname);
    let n = 0;
    for (const f of readdirSync(dir).filter(x => x.endsWith(".css") && x !== "dark.css"))
      for (const r of rules(readFileSync(join(dir, f), "utf8"))) for (const [p] of r.decls) { n++; expect(dark, `${f} ${r.selector} ${p}`).toContain(`  ${p}: `); }
    expect(n).toBeGreaterThan(200);
  });
  it("light surfaces turn dark, dark text turns light, light text on a button stays light, alpha is kept", () => {
    const L = (hex: string) => { const n = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255); return (Math.max(...n) + Math.min(...n)) / 2; };
    expect(L(darkColor("#ffffff", "surface"))).toBeLessThan(0.15);
    expect(L(darkColor("#fafbfe", "surface"))).toBeLessThan(0.15);
    expect(L(darkColor("#192238", "text"))).toBeGreaterThan(0.75);
    expect(L(darkColor("#fff", "text"))).toBeGreaterThan(0.9);
    expect(darkColor("rgba(39, 101, 212, .24)", "border")).toMatch(/^rgba\(.*, 0\.24\)$/);
  });
});

describe("api_call endpoint form", () => {
  it("checks the draft the way the server does", () => {
    expect(endpointProblems({ name: "release-status", url: "https://ci.example.com/api", params: "env, branch", perMinute: "10" })).toEqual([]);
    expect(endpointProblems({ name: "Bad Name", url: "ftp://x", params: "", perMinute: "0" })).toHaveLength(3);
    expect(endpointProblems({ name: "ok-name", url: "https://u:p@x.com/a?b=1", params: "a/b", perMinute: "5" })).toHaveLength(2);
    expect(splitParams("env，branch  env")).toEqual(["env", "branch"]);
  });
});
