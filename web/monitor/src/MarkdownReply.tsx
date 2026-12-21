import { memo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfm from "remark-gfm";
import "./markdown-reply.css";

const plugins = [remarkGfm, remarkCjkFriendly, remarkBreaks];
// Retest I P2: URL.parse is missing in older browsers (Safari < 18); a reply with a link then failed to show at all.
const parseUrl = (text: string) => { try { return new URL(text); } catch { return null; } };
const components: Components = {
  a({ children, href }) {
    let url = href && parseUrl(href);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
      return <>{children}</>;

    // GFM includes trailing Chinese punctuation and verification notes in bare URLs.
    let suffix = "";
    if (typeof children === "string" && parseUrl(children)?.href === url.href) {
      const end = children.search(/[。，；：“”！？、【】（）]/);
      if (end > 0) {
        const trimmed = parseUrl(children.slice(0, end));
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

// Keep inline text, including literal code and image descriptions, without interactive links or media.
// The unmodified quote is still sent to the assistant.
const previewComponents: Components = {
  img: ({ alt }) => <>{alt || "图片"}</>,
  br: () => <> </>,
};
export const QuotePreview = memo(function QuotePreview({ author, text }: { author: string; text: string }) {
  if (author === "我") return <>{text}</>;
  return <Markdown remarkPlugins={plugins} allowedElements={["br", "img"]} unwrapDisallowed
    components={previewComponents}>{text}</Markdown>;
});
