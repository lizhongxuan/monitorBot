import type { ReviewedConfiguration, VersionSummary } from "./types";

export type ReviewKind = "rules" | "collectors";
export type ReviewItem = ReviewedConfiguration & { kind: ReviewKind };

export interface ReviewAssociation {
  requestIds: string[];
  peer?: ReviewItem;
  ambiguous: boolean;
}

export function reviewVersion(item: ReviewItem): VersionSummary | undefined {
  return item.versions.find((candidate) => candidate.version === item.currentVersion);
}

function definition(item: ReviewItem): Record<string, unknown> {
  const value = reviewVersion(item)?.definition;
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function requestIds(item: ReviewItem): string[] {
  const value = definition(item);
  const result = new Set<string>();
  if (typeof value.requestId === "string" && value.requestId.trim()) result.add(value.requestId.trim());
  if (Array.isArray(value.requestIds)) {
    for (const requestId of value.requestIds) {
      if (typeof requestId === "string" && requestId.trim()) result.add(requestId.trim());
    }
  }
  return [...result].sort();
}

function matchesBinding(left: ReviewItem, right: ReviewItem): boolean {
  const leftDefinition = definition(left);
  const rightDefinition = definition(right);
  return typeof leftDefinition.capabilityId === "string"
    && leftDefinition.capabilityId === rightDefinition.capabilityId
    && typeof leftDefinition.objectType === "string"
    && leftDefinition.objectType === rightDefinition.objectType;
}

export function reviewAssociation(item: ReviewItem, allItems: ReviewItem[]): ReviewAssociation {
  const itemRequestIds = requestIds(item);
  if (itemRequestIds.length === 0) return { requestIds: [], ambiguous: false };
  const peers = allItems.filter((candidate) => candidate.kind !== item.kind
    && requestIds(candidate).some((requestId) => itemRequestIds.includes(requestId))
    && matchesBinding(item, candidate));
  return {
    requestIds: itemRequestIds,
    ...(peers.length === 1 ? { peer: peers[0] } : {}),
    ambiguous: peers.length > 1,
  };
}

export function runningCollector(item: ReviewItem): VersionSummary | undefined {
  if (item.kind !== "collectors" || item.connectionManaged || item.status !== "ACTIVE") return;
  const row = item.versions.find(v => v.version === item.runningVersion);
  if (!row || row.status !== "APPROVED" || !row.capabilityVersion ||
      row.currentCapabilityVersion !== row.capabilityVersion) return;
  return row;
}

// A selection remains valid only for the exact collector and authorization the reviewer saw.
export function reuseSelectionKey(item: ReviewItem): string {
  const row = runningCollector(item);
  return row ? [item.id, row.version, row.capabilityVersion].join(":") : "";
}

export function reusableCollectorCandidates(rule: ReviewItem, allItems: ReviewItem[]): ReviewItem[] {
  if (rule.kind !== "rules") return [];
  const ruleDefinition = definition(rule);
  if (typeof ruleDefinition.capabilityId !== "string" || typeof ruleDefinition.objectType !== "string") return [];
  return allItems.filter((candidate) => {
    const approved = runningCollector(candidate);
    const approvedDefinition = approved?.definition;
    return !!approved
      && approvedDefinition?.capabilityId === ruleDefinition.capabilityId
      && approvedDefinition?.objectType === ruleDefinition.objectType;
  }).sort((left, right) => left.name.localeCompare(right.name, "zh-CN") || left.id.localeCompare(right.id));
}
