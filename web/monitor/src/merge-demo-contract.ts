export type MergeOptions = { groupBy: string; latestBy: string; sourceFirst: boolean };
export interface MergeDemo {
  state: "off" | "observing" | "expired" | "unsafe" | "suggestion" | "draft" | "stale";
  revision: number;
  session?: string;
  until?: string;
  options?: MergeOptions;
  evidence?: { id: string; at: string; rows: number; caseId: string; version: number }[];
  trial?: {
    until: string;
    inputRows: number;
    keptRows: number;
    droppedRows: number;
    reviewRows: number;
    reviewGroups: number;
  };
  /** Returned on successful trial only. Never persisted or sent to the model. */
  examples?: { file: number; row: number; decision: "keep" | "review" | "drop" }[];
  file?: { id: string; name: string };
}
export type DemoDecision = {
  revision: number;
  action: "observe" | "adopt" | "stop" | "try" | "edit" | "confirm";
  session?: string;
  evidence?: string[];
  options?: MergeOptions;
  files?: { name: string; data: string }[];
};
