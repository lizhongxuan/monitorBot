import { basename, extname } from "node:path";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { deliveryFile, readDelivery } from "../../monitor/task-files.ts";
import type { MessageQuote } from "../../../web/monitor/src/chat-contract.ts";
import type { Choice } from "./turn-decision.ts";
import { redactSecrets } from "./shared.ts";

type View = Extract<Choice, {action:"file"}>;
export type FileReply = {answer:string; filePreview?:string; failed?:boolean};

export async function quotedFile(tx: StoreTransaction, chat: string, quote: MessageQuote) {
  if (!quote.file) return;
  const file = await deliveryFile(tx, quote.file.deliveryId, quote.file.index, chat);
  if (file && quote.text === "文件：" + basename(file.path)) return file;
}

// Count logical records, including quoted newlines, without materialising a
// whole spreadsheet. Only the selected records ever enter the local preview.
export function fileView(content: {bytes:Buffer; name:string}, view: View): FileReply {
  const unsupported = {failed:true,answer:"这个文件无法按 UTF-8 文本预览。可以从原文件卡下载查看。"};
  let text: string;
  try { text = new TextDecoder("utf-8", {fatal:true}).decode(content.bytes); }
  catch { return unsupported; }
  if (/[\x00-\x08\x0e-\x1f]/.test(text)) return unsupported;
  if (!text) return {answer:"这个文件是空的。"};
  const csv = extname(content.name).toLowerCase() === ".csv";
  if (!csv && view.view === "columns") return {failed:true,answer:"这个文件不是 CSV，无法确认表头。可以查看原文。"};
  const start = view.start ?? 1, limit = Math.min(view.limit ?? 10, 30);
  let quoted = false, begin = 0, columns = 1, records = 0, shown = 0, clipped = false;
  let preview = "";
  for (let i = 0; i <= text.length; ++i) {
    const ch = text[i];
    if (csv && ch === '"') {
      if (quoted && text[i + 1] === '"') ++i;
      else quoted = !quoted;
    }
    if (quoted) continue;
    if (csv && records === 0 && ch === ",") ++columns;
    if (ch !== "\n" && ch !== "\r" && i !== text.length) continue;
    if (i === text.length && begin === i) break;
    ++records;
    const header = csv && records === 1;
    const row = records - Number(csv);
    if (!clipped && view.view !== "count" && (header || (view.view === "preview" && row >= start && shown < limit))) {
      if (shown || (csv && !header)) preview += "\n";
      if (!header) ++shown;
      const end = Math.min(i, begin + Math.max(0, 4096 - preview.length));
      if (end < i) clipped = true;
      preview += text.slice(begin, end);
    }
    if (ch === "\r" && text[i+1] === "\n") ++i;
    begin = i + 1;
  }
  if (quoted) return {failed:true,answer:"CSV 的引号没有闭合，无法可靠分行。请从原文件卡下载核对。"};
  const rows = records - Number(csv);
  let answer = csv ? `按首行作为表头，CSV 有 ${rows} 行数据、${columns} 列。` : `文件共 ${rows} 行。`;
  if (view.view === "preview" && start > rows && start > 1) return {answer:answer+`没有第 ${start} 行。`};
  if (clipped) answer += "预览已截断，可下载查看完整内容。";
  else if (view.view === "preview" && shown && shown < rows)
    answer += shown === 1 ? `下面是第 ${start} 行。` : `下面是第 ${start} 至 ${start+shown-1} 行。`;
  return {answer,...(preview ? {filePreview:redactSecrets(preview.replace(/[\ud800-\udbff]$/, ""))} : {})};
}

export async function viewDelivery(root: string | undefined, file: Awaited<ReturnType<typeof quotedFile>>,
    view: View = {action:"file",view:"preview"}): Promise<FileReply> {
  const content = file && root && await readDelivery(root, file).catch(() => undefined);
  return content ? fileView(content, view) : {failed:true,answer:"这份文件已更改、移走或不可用，无法读取交付时的版本。"};
}
