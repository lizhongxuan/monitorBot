import { randomUUID } from "node:crypto";
import { appendOutboxEvent, createNotification, enqueueJob } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";

export async function enqueueInAppNotification(
  tx: StoreTransaction,
  input: { ticketId: string; notificationKey: string; summary: Record<string, unknown> },
): Promise<void> {
  const notification = await createNotification(tx, {
    ticketId: input.ticketId,
    notificationKey: input.notificationKey,
    channel: "in-app",
    summary: input.summary,
  });
  if (!notification.inserted) return;
  await appendOutboxEvent(tx, {
    eventType: "monitor.notification.created",
    aggregateType: "notification",
    aggregateId: String(notification.notification.id),
    dedupeKey: "notification.created:" + notification.notification.id,
    payload: { notificationId: notification.notification.id },
  });
  await enqueueJob(tx, {
    id: randomUUID(),
    kind: "notification.deliver",
    aggregateType: "notification",
    aggregateId: String(notification.notification.id),
    dedupeKey: "notification.deliver:" + notification.notification.id,
    payload: { notificationId: notification.notification.id },
    priority: 2,
  });
}
