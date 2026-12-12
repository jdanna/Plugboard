/** One log line for a failure, as JSON: where it happened, what it was about, the error and its stack. A Tail Worker or
 *  the Workers logs can then read the method, the path and the tenant of a failure. Both editions.
 *  Do not pass a query string, a body, a token or a cell value: the line goes to the logs as it is. A `path` field
 *  passes `redactPath` here, so a caller cannot forget it. */
export function logError(at: string, fields: Record<string, string | number | null | undefined>, err: unknown): void {
  const e = err instanceof Error ? err : null;
  const safe = typeof fields.path === "string" ? { ...fields, path: redactPath(fields.path) } : fields;
  console.error(JSON.stringify({ at, ...safe, error: e ? `${e.name}: ${e.message}` : String(err), stack: e?.stack?.slice(0, 4000) ?? null }));
}

/** The path segments that hold a secret: the segment after one of these names. The webhook addresses
 *  (`/api/v1/hooks/<token>`, `/api/v1/integrations/hooks/<token>`), public links (`/api/v1/public/<token>/…`, the page
 *  `/p/<token>`, its preview `/api/unfurl/p/<token>`), invites (`/api/v1/invites/accept/<token>`, the page
 *  `/invite/<token>`), the backup status (`/api/v1/backups/status/<token>`) and Better Auth's
 *  `/reset-password/<token>`. A new route with a secret in its path must go into this list. */
const SECRET_SEGMENT = /\/(hooks|public|p|invite|invites\/accept|backups\/status|reset-password)\/[^/?#]+/g;

/** The path with each secret segment replaced by `:token`, and without a query or a fragment. Use it for every path
 *  that goes to a log, a stored failure or an email. */
export function redactPath(path: string): string {
  return path.split(/[?#]/, 1)[0].replace(SECRET_SEGMENT, "/$1/:token");
}
