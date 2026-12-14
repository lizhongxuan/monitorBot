const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * PostgreSQL integration tests stay disabled for arbitrary application DATABASE_URL values.
 * The long-standing local test port remains supported; an explicit MONITOR_TEST_DATABASE_URL
 * may opt into another loopback port only when it names a database ending in `_test` or `-test`.
 */
export function isDisposableTestDatabaseUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    if (!LOOPBACK_HOSTS.has(url.hostname)) return false;
    if (url.port === "55432") return true;
    if (process.env.MONITOR_TEST_DATABASE_URL !== value || !url.port) return false;
    const databaseName = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    return /[_-]test$/i.test(databaseName);
  } catch {
    return false;
  }
}
