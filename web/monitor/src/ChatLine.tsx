import type { ComponentPropsWithoutRef, ReactNode } from "react";

const paths = {
  up: "M12 20V4m-7 7 7-7 7 7",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  copy: "M8 8h12v13H8z M15 5V3H4v12h2",
  quote: "M4 6h6v7l-4 5m-2-5h6 M14 6h6v7l-4 5m-2-5h6",
  edit: "M16 4l4 4M3 21l5-1L21 7l-4-4L4 16z",
  paperclip: "M21 11 12 20a6 6 0 0 1-8-9l9-9a4 4 0 0 1 6 6L9 18a2 2 0 1 1-3-3l9-9",
  point: "M10 10l11 5-5 1-1 5zM6 6 3 3M10 5V2M5 10H2M13 6l2-2M6 13l-2 2",
  target: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  close: "M6 6l12 12M18 6 6 18",
  chat: "M5 18 3 21l.8-5A9 9 0 1 1 8 20H5z M8 10h8m-8 4h5",
  bot: "M10 4Q11 11 18 12Q11 13 10 21Q9 13 2 12Q9 11 10 4ZM19 2v6m-3-3h6M18 16v4m-2-2h4",
  plus: "M5 12h14M12 5v14",
  menu: "M3 4h18v16H3z M9 4v16",
  rail: "M3 4h18v16H3z M15 4v16",
  left: "M15 18l-6-6 6-6",
  doc: "M6 3h9l4 4v14H6zM9 12h7M9 16h5",
  sliders: "M4 7h5m4 0h7M4 17h9m4 0h3M13 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  layers: "M12 3l10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5",
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24"><path d={paths[name]} /></svg>;
}

// One transcript layout. The body owns its content and actions. A receipt
// stays plain text even when displayed alongside rich assistant replies.
type LineProps = ComponentPropsWithoutRef<"article"> & {
  author?: string;
  mine?: boolean;
  continued?: boolean;
  tools?: ReactNode;
};

export function ChatLine({ author, mine, continued, tools, children, className, ...props }: LineProps) {
  const side = mine ? "mb-mine" : continued ? "mb-reply mb-cont" : "mb-reply";
  return <article {...props} className={className ? side + " " + className : side}>
    {!mine && !continued && <span className="mb-bot"><Icon name="bot" /></span>}
    <div>{!mine && !continued && author && <b className="mb-who">{author}</b>}{children}</div>
    {tools}
  </article>;
}
