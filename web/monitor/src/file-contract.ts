export interface FileLabels {
  alias: string;
  starred: boolean;
  archived: boolean;
  revision: number;
}
export type FileChange = { alias: string } | { starred: boolean } | { archived: boolean };
export interface FileVersion extends FileLabels {
  id: string;
  groupId: string;
  name: string;
  source: "mine" | "delivery";
  at: string;
  size?: number;
  task?: string;
  version?: number;
  basedOn?: number;
  messageId?: string;
  delivery?: { deliveryId: string; index: number };
  state: "ready" | "missing" | "decide" | "current" | "passed";
  taskId?: string;
  count: number;
}
export type FilePage = { items: FileVersion[]; next?: string };
export type FileSelection = { id: string } | { deliveryId: string; index: number } | { result: string };
export function displayName(file: FileVersion) {
  return file.alias ? file.alias + (file.name.match(/\.[^.]+$/)?.[0] ?? "") : file.name;
}
