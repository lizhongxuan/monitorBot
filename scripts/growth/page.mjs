// Both formats use the same reviewed text. No scripts, network resources or remotely navigable links.
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
const css = `
:root{color-scheme:light dark;--paper:#fff;--bg:#f5f7fb;--rule:#e2e6ef;--ink:#171e31;--muted:#525f76;--accent:#5146cf}
@media(prefers-color-scheme:dark){:root{--paper:#1a1d27;--bg:#11131b;--ink:#f5f6ff;--muted:#bdc5db;--rule:#353c50;--accent:#beb7ff}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
main{box-sizing:border-box;max-width:560px;margin:clamp(20px,18vh,170px) auto 32px;padding:clamp(22px,5vw,40px);padding-bottom:18px;background:var(--paper);border-radius:22px;overflow-wrap:anywhere}
header{display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--muted);font-size:13px}
header strong,a{color:var(--accent)}header strong{font-size:20px;letter-spacing:-.03em}
h1{font-size:clamp(26px,5vw,36px);line-height:1.3;letter-spacing:-.02em;margin:24px 0}
main>p{display:flex;gap:16px;margin:12px 0;color:var(--muted);text-wrap:pretty}
main>p strong{white-space:nowrap;color:var(--ink);font-weight:600}
main>details{margin-top:26px}main>details>summary{color:var(--accent);font-size:15px;padding-bottom:6px}
summary{padding:1rem 0;font-weight:600;cursor:pointer}summary::marker{color:var(--accent)}
details{border-top:1px solid var(--rule)}details[open]{padding-bottom:16px}
details>summary .less,details[open]>summary .more{display:none}details[open]>summary .less{display:inline}
summary:hover,summary:focus-visible{color:var(--accent)}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
details p{color:var(--muted);font-size:14px;margin:.5em 0}dl{margin:0}dl>div{display:flex;justify-content:space-between;gap:8px;padding:6px 0;font-variant-numeric:tabular-nums}dt{flex:none}dd{margin:0;text-align:right}
@media(max-width:580px){main{margin:12vh 12px 20px;padding:22px 20px 16px}main>p{font-size:15px;gap:12px}}
@media(max-width:380px){main>p{display:block}main>p strong{display:block}}
`;
export function localPage([title, reasons], started, rows) {
  const doc = h(
    "html",
    { lang: "zh-CN" },
    h(
      "head",
      null,
      h("meta", { charSet: "utf-8" }),
      h("meta", { name: "viewport", content: "width=device-width,initial-scale=1" }),
      h("meta", {
        httpEquiv: "Content-Security-Policy",
        content: "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      }),
      h("title", null, "moni · 成长评测"),
      h("style", null, css),
    ),
    h(
      "body",
      null,
      h(
        "main",
        null,
        h(
          "header",
          null,
          h("strong", null, "moni"),
          h(
            "span",
            null,
            new Date(started).toLocaleDateString("zh-CN", {
              month: "long",
              day: "numeric",
              timeZone: "Asia/Shanghai",
            }) + " · 模拟对照",
          ),
        ),
        h("h1", null, title),
        ...reasons.map((line) => {
          const [, label, body] = line.split("**");
          return h("p", { key: line }, label ? h("strong", null, label) : null, body ?? line);
        }),
        rows.length > 0 &&
          h(
            "details",
            null,
            h(
              "summary",
              null,
              h("span", { className: "more" }, "查看依据"),
              h("span", { className: "less" }, "收起依据"),
            ),
            h("p", null, "同一组模拟任务，关闭时 → 开启时"),
            h(
              "dl",
              null,
              ...rows.map(([label, before, after]) =>
                h("div", { key: label }, h("dt", null, label), h("dd", null, before + " → ", h("strong", null, after))),
              ),
            ),
          ),
      ),
    ),
  );
  return "<!doctype html>\n" + renderToStaticMarkup(doc) + "\n";
}
