// Flywheel v4 P0-13 (design 5.2 「防止写入和重放歧义」): the request key of an item split out of one hand-over. The old
// key was `${parent}:t${n}` cut to 200 characters, so a parent of 198 to 200 characters gave every item the same key
// (the second item was refused as "请求编号已用于不同内容", or replayed the first), and a parent of 197 gave 9 keys for 10
// items. A client may also send `abc:t1` or `turn:<id>` as its own key and take an item's place.
import { createHash } from "node:crypto";
import { requestDigest } from "../routes/monitor/shared.ts";
import type { StoreTransaction } from "./store/types.ts";

export const DISPATCH_PROTOCOL = "dispatch-v1";
/** task / monitor / demand: an item of a split hand-over; card: the task a permission card turns into; follow: a routed follow-up. */
export type ChildKind = "task" | "monitor" | "demand" | "card" | "follow";

/**
 * A fixed-length key from the whole parent key: SHA-256 of the UTF-8 bytes of
 * JSON.stringify(["dispatch-v1", parentRequestId, itemKind, ordinal]). Its "#" never appears in a client's key (the
 * routes accept [a-zA-Z0-9_.:-] only) nor in the server's other keys (tool-, investigate:, answer-), so no other entry
 * can produce it.
 */
export function childRequestId(parentRequestId: string, itemKind: ChildKind, ordinal: number): string {
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) throw new Error("ordinal must be a positive integer");
  const hex = createHash("sha256").update(Buffer.from(JSON.stringify([DISPATCH_PROTOCOL, parentRequestId, itemKind, ordinal]), "utf8")).digest("hex");
  return `${DISPATCH_PROTOCOL}#${itemKind}#${hex}`;
}

export interface SplitItem { kind: "task" | "monitor" | "demand"; payload: unknown }

/**
 * A routed follow-up split into several items (assistant-actions.ts planWork) keeps the keys task-runner.ts and
 * local-reminders.ts know: parent `follow:<turn id>` (43 characters), item i (from 0) `follow:<turn id>:<i>`. Both are
 * fixed-length, so P0-13's cut-off cannot happen; the split is still written to monitor_dispatch_children (migration
 * 089 allows the protocol) so the reconciliation and the proxy answer can trace each item back to its turn.
 */
export const FOLLOW_PROTOCOL = "follow-v1";
export type ChildProtocol = typeof DISPATCH_PROTOCOL | typeof FOLLOW_PROTOCOL;
export const followChildKey = (parentRequestId: string, ordinal: number) => `${parentRequestId}:${ordinal - 1}`;

/**
 * The child keys of one split, in item order. The first split of a parent fixes them (kind, ordinal -> key, with the
 * item's content digest); a retry of the same parent gets the same keys back, and the same parent with another
 * content at any position is refused (409) instead of being pointed at another item's task.
 */
export async function fixChildren(tx: StoreTransaction, parentRequestId: string, items: readonly SplitItem[],
  protocol: ChildProtocol = DISPATCH_PROTOCOL): Promise<string[]> {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["dispatch-children", ...keys, parentRequestId])]);
  const want = items.map((item, i) => ({ kind: item.kind, ordinal: i + 1, digest: requestDigest([protocol, item.kind, item.payload]) }));
  const fixed = (await tx.query<{ item_kind: string; ordinal: number; child_request_id: string; payload_digest: string }>(`SELECT item_kind,ordinal,
      child_request_id,payload_digest FROM monitor_dispatch_children WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND parent_request_id=$4
    ORDER BY ordinal`, [...keys, parentRequestId])).rows;
  if (fixed.length) {
    const same = fixed.length === want.length && fixed.every((f, i) => f.item_kind === want[i]!.kind && f.ordinal === want[i]!.ordinal && f.payload_digest === want[i]!.digest);
    if (!same) throw Object.assign(new Error("请求编号已用于不同内容。"), { statusCode: 409 });
    return fixed.map(f => f.child_request_id);
  }
  const out: string[] = [];
  for (const w of want) {
    const child = protocol === FOLLOW_PROTOCOL ? followChildKey(parentRequestId, w.ordinal) : childRequestId(parentRequestId, w.kind, w.ordinal);
    await tx.query(`INSERT INTO monitor_dispatch_children (organization_id,project_id,user_id,parent_request_id,item_kind,ordinal,child_request_id,
        payload_digest,protocol) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [...keys, parentRequestId, w.kind, w.ordinal, child, w.digest, protocol]);
    out.push(child);
  }
  return out;
}
