export function recoveryNotificationEnabled(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (value as Record<string, unknown>).recoveryNotification === true;
}
