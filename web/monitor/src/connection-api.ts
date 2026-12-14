import { request } from "./api";

export type SampleMode = "live" | "expired" | "missing";
export interface ConnectionInput {
  userId: string;
  minutes: number;
  count: number;
  text: string;
  recoveryNotification?: boolean;
}
export interface Connection extends ConnectionInput {
  ruleId: string;
  collectorId: string;
  ruleVersion: number;
  collectorVersion: number;
  ruleStatus: string;
  collectorStatus: string;
  active: boolean;
  paused: boolean;
  eventId?: string;
  lastPollAt?: string | null;
  nextPollAt?: string | null;
  runningVersion?: number;
  runningMinutes?: number;
  runningCount?: number;
  failure?: string;
  sampleMode?: SampleMode;
  sampleRevision?: number;
  verificationBatchId?: string;
  verifiedAt?: string;
  comment?: string;
}

const path = "/api/monitor/connections";
function post(body: object) {
  return request<Connection>(path, {
    method: "POST", body: JSON.stringify({ ...body, requestId: crypto.randomUUID() }),
  });
}
function target(item: Connection) {
  return { ruleId: item.ruleId, version: item.ruleVersion, collectorVersion: item.collectorVersion };
}
function verificationTarget(item: Connection) {
  return {
    ...target(item),
    sampleRevision: item.sampleRevision ?? 0,
    ...(item.verificationBatchId ? { previousBatchId: item.verificationBatchId } : {}),
  };
}
export const connectionApi = {
  list: () => request<Connection[]>(path),
  trial: (input: ConnectionInput, mode: "new" | "merge" | "edit", existing?: Connection) =>
    post({ action: mode, userId: input.userId, minutes: input.minutes, count: input.count, text: input.text, recoveryNotification: input.recoveryNotification ?? false,
      ...(existing && mode !== "new" ? target(existing) : {}) }),
  sample: (item: Connection, sampleMode: SampleMode) =>
    post({ action: "sample", sampleMode, ...verificationTarget(item) }),
  action: (item: Connection, action: "approveRule" | "approveCollector" | "enable" | "pause" | "resume" | "simulate" | "simulateRecovery" | "rejectRule" | "rejectCollector", comment?: string) =>
    post({ action, comment, ...(action === "enable" || action === "resume" ? verificationTarget(item) : target(item)) }),
};
