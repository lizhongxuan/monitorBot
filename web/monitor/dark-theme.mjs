// Tool final audit P2-11: the workbench follows the system dark mode on every page. Every colour written in the
// stylesheets (web/monitor/src/*.css) gets a dark counterpart in web/monitor/src/dark.css, generated here so a new
// light colour can never be left behind: dark-theme.test.ts fails when dark.css is not what this script makes.
//   node web/monitor/dark-theme.mjs          (rewrite dark.css)
// Mapping: lightness is flipped (hue kept, saturation softened for backgrounds); text and accents stay readable on
// dark (lightness at least 0.62); borders sit just above the dark surfaces. Alpha is kept.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(fileURLToPath(new URL(".", import.meta.url)), "src");
export const OUT = join(SRC, "dark.css");
const COLOR = /#[0-9a-fA-F]{8}\b|#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3,4}\b|rgba?\([^)]*\)|\b(?:white|black)\b/g;

function parse(c) {
  if (c === "white") return [255, 255, 255, 1];
  if (c === "black") return [0, 0, 0, 1];
  if (c.startsWith("#")) {
    let h = c.slice(1);
    if (h.length <= 4) h = [...h].map(x => x + x).join("");
    const n = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
    return [...n, h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
  }
  const p = c.slice(c.indexOf("(") + 1, -1).split(/[\s,/]+/).filter(Boolean).map(x => x.endsWith("%") ? Number(x.slice(0, -1)) / 100 : Number(x));
  return [p[0], p[1], p[2], p[3] ?? 1];
}
function toHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
function toRgb([h, s, l]) {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [r, g, b].map(v => Math.round((v + m) * 255));
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const hex = n => n.toString(16).padStart(2, "0");

/** The dark counterpart of one colour, for one property kind. */
export function darkColor(c, kind) {
  const [r, g, b, a] = parse(c);
  const [h, s, l] = toHsl([r, g, b]);
  let L, S = s;
  // Text that was already light sat on a coloured or dark block (a button label): it stays light.
  if (kind === "text") { L = l > 0.85 ? 0.96 : clamp(1 - l, 0.62, 0.93); if (s > 0.25 && l <= 0.85) L = Math.max(L, l < 0.5 ? 0.7 : l); }
  // An accent colour serves as text and as a button fill: a little lighter, still strong.
  else if (kind === "accent") { L = s > 0.25 ? clamp(l + 0.12, 0.55, 0.7) : clamp(1 - l, 0.62, 0.93); }
  else if (kind === "border") { L = clamp(0.16 + (1 - l) * 0.5, 0.18, 0.5); S = s * 0.5; }
  else if (kind === "shadow") { L = clamp(l * 0.15, 0, 0.12); }
  else {
    // Surfaces: light becomes dark; a saturated mid colour (a button, a badge) keeps its strength.
    L = l > 0.6 ? clamp(0.08 + (1 - l) * 0.9, 0.08, 0.3) : s > 0.35 ? clamp(l, 0.38, 0.6) : clamp(1 - l, 0.1, 0.85);
    if (l > 0.6) S = s * 0.55;
  }
  // Design (dark palette: --page #0e121b, --surface #141926, --line #2d3447, --ink #e7eaf2): greys turn a dark
  // navy, not a neutral grey, so the workbench and the design draft look the same in dark mode.
  let H = h;
  if (s < 0.15 && kind !== "shadow") { H = 224; S = kind === "surface" ? 0.3 : kind === "border" ? 0.22 : 0.2; }
  const out = toRgb([H, clamp(S, 0, 1), L]);
  return a < 1 ? `rgba(${out.join(", ")}, ${Math.round(a * 1000) / 1000})` : "#" + out.map(hex).join("");
}

const kindOf = prop => /^(?:color|caret-color|fill|stroke|text-decoration-color|-webkit-text-fill-color)$/.test(prop) ? "text"
  : /^(?:border|outline)/.test(prop) || prop === "column-rule" ? "border" : /shadow/.test(prop) ? "shadow" : "surface";
const darkValue = (prop, value) => {
  const kind = prop.startsWith("--") ? varKind(prop) : kindOf(prop);
  return value.replace(COLOR, c => darkColor(c, kind));
};
// Custom properties are named for what they hold (--ink is text, --line is a border).
const varKind = name => /accent|blue|green|amber|red|violet/.test(name) ? "accent" : /ink|text|muted|subtle|navy/.test(name) ? "text"
  : /line|edge|border/.test(name) ? "border" : "surface";

/** Rules of one stylesheet: [{ media, selector, decls: [[prop, value, important]] }] (keyframes skipped). */
export function rules(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = [];
  const walk = (s, media) => {
    let i = 0;
    while (i < s.length) {
      const open = s.indexOf("{", i);
      if (open < 0) return;
      const head = s.slice(i, open).trim();
      let depth = 1, j = open + 1;
      while (j < s.length && depth) { if (s[j] === "{") depth++; else if (s[j] === "}") depth--; j++; }
      const body = s.slice(open + 1, j - 1);
      if (head.startsWith("@media")) walk(body, [...media, head.slice(6).trim()]);
      else if (head.startsWith("@supports")) walk(body, media);
      else if (!head.startsWith("@")) {
        const decls = body.split(";").map(d => d.trim()).filter(Boolean).map(d => {
          const k = d.indexOf(":");
          if (k < 0) return null;
          const prop = d.slice(0, k).trim().toLowerCase();
          let value = d.slice(k + 1).trim();
          const important = /!important\s*$/.test(value);
          if (important) value = value.replace(/\s*!important\s*$/, "");
          return [prop, value, important];
        }).filter(d => d && d[1].match(COLOR) && !/url\(/.test(d[1]));
        if (decls.length) out.push({ media, selector: head, decls });
      }
      i = j;
    }
  };
  walk(text, []);
  return out;
}

/** One more class of specificity, so a dark rule wins over its light one whatever order the bundle puts them in. */
const lift = sel => sel.split(/,(?![^()]*\))/).map(s => s.trim()).map(s =>
  s.startsWith(":root") ? ":root" + s : /^html\b/.test(s) ? s.replace(/^html/, "html:root") : ":root " + s).join(",\n");

export function generate() {
  const files = readdirSync(SRC).filter(f => f.endsWith(".css") && f !== "dark.css").sort();
  const blocks = new Map();
  for (const f of files) for (const r of rules(readFileSync(join(SRC, f), "utf8"))) {
    const key = ["(prefers-color-scheme: dark)", ...r.media].join(" and ");
    const body = r.decls.map(([p, v, imp]) => `  ${p}: ${darkValue(p, v)}${imp ? " !important" : ""};`).join("\n");
    blocks.set(key, [...(blocks.get(key) ?? []), `/* ${f} */\n${lift(r.selector)} {\n${body}\n}`]);
  }
  const head = "/* Generated by web/monitor/dark-theme.mjs from the other stylesheets: do not edit. Tool final audit P2-11. */\n" +
    ":root { color-scheme: light dark; }\n";
  return head + [...blocks].map(([media, list]) => `@media ${media} {\n${list.join("\n").replace(/^/gm, "  ").replace(/^ +$/gm, "")}\n}`).join("\n") + "\n";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(OUT, generate());
  process.stdout.write("wrote " + OUT + "\n");
}
