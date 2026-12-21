import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MarkdownReply, QuotePreview } from "./MarkdownReply";

const render = (content: string) => renderToStaticMarkup(<MarkdownReply content={content} />);

it("keeps a verification date outside the clickable source URL", () => {
  const html=render("来源：https://example.com/；核对日期：2026-12-21。");
  expect(html).toContain('href="https://example.com/"');
  expect(html).toContain('>https://example.com/</a>；核对日期：2026-12-21。');
  expect(render("[原文](https://example.com/a；b)")).toContain('href="https://example.com/a%EF%BC%9Bb"');
});

it("formats the historical CLI answer and preserves field line breaks", () => {
  const html = render([
    "## 查询结果", "", "**name**: `@yunzhijia/cli`", "**version**: `0.1.10`",
    "", "## 来源依据", "", "- **npm**：https://example.org/report（本轮未核验）",
  ].join("\n"));
  expect(html).toContain("<h2>查询结果</h2>");
  expect(html).toContain("<strong>name</strong>: <code>@yunzhijia/cli</code><br/>");
  expect(html).toContain("<li><strong>npm</strong>");
  expect(html).toContain('href="https://example.org/report"');
  expect(html).toContain("</a>（本轮未核验）");
});

it("parses CJK punctuation next to bold labels without editing code, links or quotes", () => {
  const line = "**2026-12-19｜**世卫组织发布消息";
  const html = render("- " + line + " [来源](https://example.org/report)\n- **来源（摘要）**已核对\n\n`" + line + "`");
  expect(html).toContain("<li><strong>2026-12-19｜</strong>世卫组织发布消息");
  expect(html).toContain("<strong>来源（摘要）</strong>已核对");
  expect(html).toContain('href="https://example.org/report"');
  expect(html).toContain("<code>" + line + "</code>");
  expect(renderToStaticMarkup(<QuotePreview author="moni" text={line} />)).toBe("2026-12-19｜世卫组织发布消息");
  expect(render("\\*\\*字面量\\*\\*")).toContain("**字面量**");
});

it("renders GFM tables, quotes, nested lists and literal code", () => {
  const html = render([
    "> 说明", "", "1. 步骤", "   - 检查", "", "| 项目 | 值 |", "|---|---|", "| 命令 | cli |",
    "", "```sh", "echo '**原文**'", "```",
  ].join("\n"));
  for (const tag of ["blockquote", "ol", "ul", "table", "pre"]) expect(html).toContain("<"+tag+">");
  expect(html).toContain("**原文**");
  expect(html).toContain("<td>cli</td>");
});

it("keeps HTML and images inert and opens only explicit web links", () => {
  const html = render('<img src="https://example.org/a"> ![示意图](https://example.org/b) [文档](https://example.org/docs) [其他](javascript:bad) [本地](/admin) [私有](https://u:p@example.org/)');
  expect(html).not.toContain("<img");
  expect(html).toContain("示意图");
  expect(html.match(/<a /g)).toHaveLength(1);
  expect(html).toContain('rel="noopener noreferrer">文档</a>');
});

it("renders a single plain-text quote without Markdown markers, clickable links or remote media", () => {
  const text = "## 能做什么\n\n- **查资料**：查看[说明](https://example.org)\n- `a*b` 和 ![图](https://example.org/img)";
  const preview = renderToStaticMarkup(<QuotePreview author="moni" text={text} />);
  expect(preview.replace(/\s+/g, " ").trim()).toBe("能做什么 查资料：查看说明 a*b 和 图");
  expect(renderToStaticMarkup(<QuotePreview author="我" text="**原文**" />)).toBe("**原文**");
});
