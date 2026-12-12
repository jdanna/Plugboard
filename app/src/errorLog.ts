/** One log line for a failure, as JSON: where it happened, what it was about, the error and its stack. A Tail Worker or
 *  the Workers logs can then read the method, the path and the tenant of a failure. Both editions.
 *  Do not pass a query string, a body, a token or a cell value: the line goes to the logs as it is. */
export function logError(at: string, fields: Record<string, string | number | null | undefined>, err: unknown): void {
  const e = err instanceof Error ? err : null;
  console.error(JSON.stringify({ at, ...fields, error: e ? `${e.name}: ${e.message}` : String(err), stack: e?.stack?.slice(0, 4000) ?? null }));
}
