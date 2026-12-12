/** Shared input checks and hashing. */
export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export async function sha256Hex(secret: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** `base`, or "base 2", "base 3"… whichever isn't in `taken` (lowercased names, which it's added to). */
export function freeName(base: string, taken: Set<string>): string {
  let name = base;
  let n = 2;
  while (taken.has(name.toLowerCase())) name = `${base} ${n++}`;
  taken.add(name.toLowerCase());
  return name;
}

/** URL-safe random token (Python's secrets.token_urlsafe(n)). */
export function tokenUrlsafe(bytes = 32): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function tokenHex(bytes = 32): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The letters A to Z in lower case, the rest as it is: what SQLite's `lower()` and LIKE do without ICU. */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** A SQL condition "`column` holds `q`", in any case of the letters A to Z, and its parameter. It matches as
 *  `column LIKE '%q%'` does, but has no length limit: a Durable Object refuses a LIKE pattern over 50 bytes. */
export function containsSql(column: string, q: string): [string, string] {
  return [`instr(lower(${column}), ?) > 0`, asciiLower(q)];
}
