import { memo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import "./markdown-reply.css";

const plugins = [remarkGfm, remarkBreaks];
const components: Components = {
  a({ children, href }) {
    let url = href && URL.parse(href);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
      return <>{children}</>;

    // GFM includes trailing Chinese punctuation and verification notes in bare URLs.
    let suffix = "";
    if (typeof children === "string" && URL.parse(children)?.href === url.href) {
      const end = children.search(/[。，“”！？、【】（）]/);
      if (end > 0) {
        const trimmed = URL.parse(children.slice(0, end));
        if (!trimmed) return <>{children}</>;
        url = trimmed;
        suffix = children.slice(end);
        children = children.slice(0, end);
      }
    }
    return <><a href={url.href} title={url.href} target="_blank" rel="noopener noreferrer">{children}</a>{suffix}</>;
  },
  // Rendering a reply must not fetch external content.
  img: ({ alt }) => <span>{alt || "图片"}</span>,
  table: ({ children }) => <div className="mb-md-table"><table>{children}</table></div>,
};

// Typing and polling should not parse every historical reply again.
export const MarkdownReply = memo(function MarkdownReply({ content }: { content: string }) {
  return <div className="mb-markdown">
    <Markdown remarkPlugins={plugins} components={components}>{content}</Markdown>
  </div>;
});
