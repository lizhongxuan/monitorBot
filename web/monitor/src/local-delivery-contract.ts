export const MAX_LOCAL_FILES = 32;
export type LocalSchedule = { minutes: number; deadline: string; end: string; update: boolean };
export type LocalReceipt =
  | {
      type: "merge";
      inputRows: number;
      keptRows: number;
      reviewRows: number;
      reviewGroups: number;
      droppedRows: number;
      latestBy: string;
      earliest?: true;
    }
  | {
      type: "compare";
      recommended: string[];
      missing: string[];
      otherIssues: string[];
      uncertain: string[];
      savings: number | null;
      against: string | null;
      total: number | null;
      freeUntil: number | null;
      thresholds: { name: string; below: number }[];
      budget: number;
      eligible: number;
      preferFreeCancellation: boolean;
    };
export type LocalCheckState = "new" | "pending" | "active" | "stopped" | "declined" | "expired" | "done";
export type LocalDeliveryView = {
  caseId: string;
  revision: number;
  watch?: LocalWatch;
} & (
  | { watchOnly?: false; pendingDisplay?: string; file: { id: string; name: string }; receipt: LocalReceipt }
  | { watchOnly: true; watch: LocalWatch }
);
export interface LocalWatch {
  collection?: { names: string[]; received: number | null; noRemind: boolean; graceMinutes?: number; missingAt?: string; preparePartial?: boolean; draft?: { id: string; name: string } };

    generation: number;
    update: boolean;
    state: LocalCheckState;
    until: string;
    due: string;
    minutes: number;
    checked: string | null;
    next: string | null;
    problem: string | null;
}
