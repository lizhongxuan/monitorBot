import type { Connection } from "./connection-api";

export type ReviewTarget = { kind: string; id: string; version: number };

export function matchReview(item: Connection, target: ReviewTarget) {
  if (target.kind === "rules") return item.ruleId === target.id && item.ruleVersion === target.version;
  return target.kind === "collectors" && item.collectorId === target.id && item.collectorVersion === target.version;
}

export function reviewKey(scope: string, item: Connection) {
  return scope + ":monitor-assistant:" + JSON.stringify([item.ruleId, item.ruleVersion, item.collectorId, item.collectorVersion]);
}

export function nextReview(item: Connection, collectorFirst = false) {
  const { ruleStatus, collectorStatus } = item;
  if ([ruleStatus, collectorStatus].some(status => status !== "DRAFT" && status !== "APPROVED")) return;
  if (collectorStatus === "DRAFT" && (ruleStatus === "APPROVED" || collectorFirst)) return "approveCollector";
  if (ruleStatus === "DRAFT") return "approveRule";
}

export function needsContinue(item: Connection) {
  return Boolean(nextReview(item)) && [item.ruleStatus, item.collectorStatus].includes("APPROVED");
}
