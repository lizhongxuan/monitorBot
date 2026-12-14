import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope } from "./store/types.ts";
import { appendAudit, appendOutboxEvent } from "./store/repositories.ts";

export interface ReceiptIdentity {
  notificationId: string;
  channel: string;
  attempt: number;
}

export type ReceiptLookup = (input: Readonly<ReceiptIdentity>) => Promise<
  | (ReceiptIdentity & { status: "DELIVERED"; deliveryRef: string })
  | { status: "UNKNOWN" }
>;

// The lookup capability has no send operation. Query outside the transaction so a
// slow channel cannot hold a database lock. Compare-and-set binds the receipt to
// the original scoped notification, channel and attempt even on concurrent checks.
export async function inspectNotificationReceipt(
  database: MonitorDatabase, scope: StoreScope, notificationId: string, lookup: ReceiptLookup,
): Promise<{ status: string }> {
  const params = [scope.organizationId, scope.projectId, notificationId];
  const row = await database.transaction(scope, async tx => (await tx.query<{
    channel: string; attempt: number; status: string;
  }>(
    `SELECT channel, attempt_count AS attempt, status FROM notifications
      WHERE organization_id=$1 AND project_id=$2 AND id=$3`, params,
  )).rows[0]);
  if (!row || row.status !== "UNKNOWN" || row.attempt < 1) return { status: row?.status ?? "MISSING" };
  const { channel, attempt } = row;
  let ref: string | undefined;
  try {
    const receipt = await lookup({ notificationId, channel, attempt });
    if (receipt.status === "DELIVERED" && receipt.notificationId === notificationId
      && receipt.channel === channel && receipt.attempt === attempt
      && typeof receipt.deliveryRef === "string" && receipt.deliveryRef.trim()
      && receipt.deliveryRef.length <= 300 && !/[\u0000-\u001f\u007f]/.test(receipt.deliveryRef)) {
      ref = receipt.deliveryRef;
    }
  } catch {
    // Lost or malformed lookup replies never authorize a resend or prove delivery.
  }
  return database.transaction(scope, async tx => {
    if (!ref) {
      await appendAudit(tx, {
        action: "notification.receipt.unconfirmed", objectType: "notification", objectId: notificationId,
        outcome: "FAILED", details: { attempt, status: "UNKNOWN" },
      });
      return { status: "UNKNOWN" };
    }
    const updated = await tx.query(
      `UPDATE notifications SET status='DELIVERED', delivery_ref=$6, last_error=NULL,
              sent_at=clock_timestamp(), updated_at=clock_timestamp()
        WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND channel=$4
          AND status='UNKNOWN' AND attempt_count=$5`,
      [...params, channel, attempt, ref],
    );
    if (!updated.rowCount) {
      const current = await tx.query<{status: string}>(
        "SELECT status FROM notifications WHERE organization_id=$1 AND project_id=$2 AND id=$3", params,
      );
      return { status: current.rows[0]?.status ?? "MISSING" };
    }
    await appendOutboxEvent(tx, {
      eventType: "monitor.notification.delivered", aggregateType: "notification", aggregateId: notificationId,
      dedupeKey: "notification.delivered:" + notificationId, payload: { notificationId, status: "DELIVERED" },
    });
    await appendAudit(tx, {
      action: "notification.receipt.delivered", objectType: "notification", objectId: notificationId,
      outcome: "SUCCEEDED", details: { attempt, previousStatus: "UNKNOWN", status: "DELIVERED" },
    });
    return { status: "DELIVERED" };
  });
}
