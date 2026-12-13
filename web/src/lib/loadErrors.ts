/** How the pages tell a missing thing from a failed load. Pure, so tests read it without React. */
import { ApiError } from "./api";

/** "missing": the server refused or does not know it (403, 404). "failed": anything else (offline, a 5xx, a 429). */
export function loadErrorKind(error: unknown): "missing" | "failed" {
  return error instanceof ApiError && (error.status === 403 || error.status === 404) ? "missing" : "failed";
}

/** Whether a request failed before the server answered (offline, a dropped connection): fetch throws, and no ApiError
 *  with a status comes back. */
export const isNetworkFailure = (error: unknown) => !(error instanceof ApiError) && error instanceof TypeError;

/** The message of a refused unlock of a public link: "wrong password" only when the server said so (401 or 403). */
export function unlockError(err: unknown): string {
  if (err instanceof ApiError && err.status === 429) return "Too many tries. Wait a minute and try again.";
  if (err instanceof ApiError && (err.status === 401 || err.status === 403)) return "That password isn't right.";
  if (err instanceof ApiError && err.status === 404) return "This link no longer works.";
  return "Couldn't check the password. Check the connection, then try again.";
}
