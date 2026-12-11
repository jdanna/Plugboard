/** Item keys in GitHub text (github-integration-plan.md section 4.11, stage 2). A pull request names an item by its key
 *  (`WEB-120`: the connection's prefix and the row number) or by its address (`<origin>/rows/<row id>`).
 *
 *  Grammar:
 *  - A prefix is 2 to 10 capital letters A-Z. Only the prefixes given count.
 *  - A number is 1 to 9 digits without a leading zero.
 *  - In a title or a body, a key is in capitals (`WEB-120`). Before it: the start, or a character that is not a letter, a
 *    digit, `_` or `-`. After it: no letter, digit or `_`. So `XWEB-120`, `WEB-120a` and `WEB-0120` name nothing.
 *  - In a branch name, case does not count (`web-120-fix-login`, `feature/WEB-120`). Before the key: the start or a
 *    character that is not a letter or a digit. After the number: no letter or digit.
 *  - An address is `<origin>/rows/<uuid>` for one of the origins given (case of the origin does not count).
 *  - A closing word right before a key or an address marks it as "closes": GitHub's words close, closes, closed, fix,
 *    fixes, fixed, resolve, resolves, resolved, in any case, with an optional colon, then spaces, then optionally a
 *    Markdown link's `[` (or `[text](` before an address). As on GitHub, each key needs its own word: in
 *    `Fixes WEB-1, WEB-2` only WEB-1 closes. Branch names never close: a `fix/web-120` branch is ordinary work. */

export const PREFIX_RE = /^[A-Z]{2,10}$/;
/** The longest branch name `branchName` gives. */
export const BRANCH_MAX = 60;

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const TEXT_KEY = /(?<![A-Za-z0-9_-])([A-Z]{2,10})-([1-9][0-9]{0,8})(?![A-Za-z0-9_])/g;
const BRANCH_KEY = /(?<![A-Za-z0-9])([A-Za-z]{2,10})-([1-9][0-9]{0,8})(?![A-Za-z0-9])/g;
const CLOSING = /(?:^|[^A-Za-z0-9_])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]+(?:\[|\[[^\]\n]{0,200}\]\()?$/i;

export interface KeyScan {
  /** Keys in capitals (`WEB-120`), in the order first seen: branch, title, body. */
  keys: string[];
  /** The keys and row ids of `keys` and `rows` that a closing word names. */
  closes: string[];
  /** Row ids (lowercase) of item addresses. */
  rows: string[];
}

export function validPrefix(prefix: unknown): boolean {
  return typeof prefix === "string" && PREFIX_RE.test(prefix);
}

/** A typed prefix, trimmed and in capitals; null when it is not 2 to 10 letters A-Z. */
export function cleanPrefix(text: unknown): string | null {
  const p = String(text ?? "").trim().toUpperCase();
  return PREFIX_RE.test(p) ? p : null;
}

/** `WEB-120` → its prefix and row number; null when it is not a key. */
export function splitKey(key: string): { prefix: string; number: number } | null {
  const m = /^([A-Z]{2,10})-([1-9][0-9]{0,8})$/.exec(key);
  return m ? { prefix: m[1], number: Number(m[2]) } : null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function prefixSet(prefixes: Iterable<string>): Set<string> {
  return new Set([...prefixes].map((p) => String(p).toUpperCase()).filter((p) => PREFIX_RE.test(p)));
}

function closing(text: string, at: number): boolean {
  return CLOSING.test(text.slice(Math.max(0, at - 240), at));
}

class Scan {
  keys: string[] = [];
  closes: string[] = [];
  rows: string[] = [];

  add(list: "keys" | "rows", value: string, closes: boolean): void {
    if (!this[list].includes(value)) this[list].push(value);
    if (closes && !this.closes.includes(value)) this.closes.push(value);
  }

  result(): KeyScan {
    return { keys: this.keys, closes: this.closes, rows: this.rows };
  }
}

function scanText(scan: Scan, text: string, prefixes: Set<string>, origins: string[]): void {
  for (const m of text.matchAll(TEXT_KEY)) {
    if (prefixes.has(m[1])) scan.add("keys", `${m[1]}-${m[2]}`, closing(text, m.index!));
  }
  for (const origin of origins) {
    const re = new RegExp(`${escapeRe(origin)}/rows/(${UUID})(?![0-9A-Za-z-])`, "gi");
    for (const m of text.matchAll(re)) scan.add("rows", m[1].toLowerCase(), closing(text, m.index!));
  }
}

function cleanOrigins(origins: Iterable<string> | undefined): string[] {
  return [...new Set([...(origins ?? [])].map((o) => String(o).trim().replace(/\/+$/, "")).filter((o) => /^https?:\/\/[^/\s]+/i.test(o)))];
}

/** The keys of a branch name (no closing words, no addresses). */
export function branchKeys(branch: string | null | undefined, prefixes: Iterable<string>): string[] {
  const valid = prefixSet(prefixes);
  const out: string[] = [];
  for (const m of String(branch ?? "").matchAll(BRANCH_KEY)) {
    const key = `${m[1].toUpperCase()}-${m[2]}`;
    if (valid.has(m[1].toUpperCase()) && !out.includes(key)) out.push(key);
  }
  return out;
}

/** The keys and addresses of a title or a body. */
export function textKeys(text: string | null | undefined, prefixes: Iterable<string>, origins: Iterable<string> = []): KeyScan {
  const scan = new Scan();
  scanText(scan, String(text ?? ""), prefixSet(prefixes), cleanOrigins(origins));
  return scan.result();
}

/** What a pull request names: the keys of its branch, title and body, and the item addresses in its title and body,
 *  without repeats. */
export function parseKeys(source: { branch?: string | null; title?: string | null; body?: string | null },
  opts: { prefixes: Iterable<string>; origins?: Iterable<string> }): KeyScan {
  const prefixes = prefixSet(opts.prefixes);
  const origins = cleanOrigins(opts.origins);
  const scan = new Scan();
  for (const key of branchKeys(source.branch, prefixes)) scan.add("keys", key, false);
  scanText(scan, String(source.title ?? ""), prefixes, origins);
  scanText(scan, String(source.body ?? ""), prefixes, origins);
  return scan.result();
}

/** A name as ASCII: accents dropped, everything else not a letter or a digit becomes one `-`, in lowercase. */
export function slug(text: string): string {
  return String(text ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The branch name for an item: `web-120-fix-the-login`. At most BRANCH_MAX characters, cut at a `-` when the name is
 *  long; the key part always stays whole. */
export function branchName(prefix: string, number: number, itemName: string): string {
  const head = `${String(prefix).toLowerCase()}-${Math.trunc(number)}`;
  const tail = slug(itemName);
  if (!tail) return head;
  const full = `${head}-${tail}`;
  if (full.length <= BRANCH_MAX) return full;
  let out = full.slice(0, BRANCH_MAX);
  const cut = out.lastIndexOf("-");
  if (full[BRANCH_MAX] !== "-" && cut > head.length) out = out.slice(0, cut); // do not end inside a word
  return out.replace(/-+$/, "");
}

/** Prefixes that a pull request's text often holds in front of a number without meaning an item: algorithms, standards,
 *  versions, models (SHA-256, AES-128, RFC-9110, GPT-4, PR-12, ISO-8601, UTF-8, TLS-1). A default prefix is never one
 *  of them, and a person cannot choose one (`reservedPrefix`). */
export const RESERVED_PREFIXES: ReadonlySet<string> = new Set([
  "SHA", "MD", "AES", "RSA", "DSA", "DES", "ECDSA", "HMAC", "CRC", "ARM", "GPT", "LLM", "CVE", "CWE", "GHSA", "GH", "RFC",
  "ISO", "IEC", "IEEE", "ANSI", "ECMA", "ES", "UTF", "TLS", "SSL", "HTTP", "HTTPS", "TCP", "UDP", "IP", "IPV", "PR", "MR",
  "IE", "UTC", "GMT", "RC", "COVID", "PEP", "JSR", "JEP", "KB", "MS", "CSS", "WCAG", "OWASP", "FIPS", "PCI", "SOC",
]);

/** Whether a prefix is reserved (case aside). */
export function reservedPrefix(prefix: unknown): boolean {
  return RESERVED_PREFIXES.has(String(prefix ?? "").trim().toUpperCase());
}

/** A prefix from a workspace's name: the initials of two or more words ("Web Team" → WT), else the first three letters
 *  of the word ("Website" → WEB), then longer forms, then a letter added. A name without two letters gives PB. Never one
 *  of `taken` (case aside). */
export function defaultPrefix(workspaceName: string, taken: Iterable<string> = []): string {
  // A reserved prefix (SHA-256, GPT-4, PR-12) is never a default: text that names no item would name one.
  const used = new Set([...[...taken].map((t) => String(t).toUpperCase()), ...RESERVED_PREFIXES]);
  const words = (String(workspaceName ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").match(/[A-Za-z]+/g) ?? []).map((x) => x.toUpperCase());
  const candidates: string[] = [];
  if (words.length >= 2) candidates.push(words.slice(0, 10).map((x) => x[0]).join(""));
  if (words.length) for (let n = 3; n <= 10; n++) candidates.push(words[0].slice(0, n));
  if (words.length) candidates.push(words[0].slice(0, 2));
  const valid = candidates.filter((c) => PREFIX_RE.test(c));
  if (!valid.length) valid.push("PB"); // a name without two letters
  for (const c of valid) if (!used.has(c)) return c;
  const base = valid[0].slice(0, 9);
  for (let i = 0; i < 26; i++) {
    const c = base + String.fromCharCode(65 + i);
    if (!used.has(c)) return c;
  }
  for (let i = 0; i < 26 * 26; i++) { // every one-letter form is taken: an unlikely workspace
    const c = base.slice(0, 8) + String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26));
    if (!used.has(c)) return c;
  }
  return base; // the caller's uniqueness check refuses it
}
