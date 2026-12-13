/** A read-only client for monday.com's GraphQL API (https://api.monday.com/v2), for the import (services/monday/client.py).
 *
 *  Nothing here may change anything on monday.com. Every GraphQL document is a constant in this module (nothing a person
 *  types is ever sent as GraphQL), and `query` refuses any document that isn't a single `query` operation before it is sent:
 *  no `mutation`, no `subscription`. Files are plain GETs of the signed links monday hands out. The API key lives in this
 *  object. It is never logged, and errors never include it. The import job keeps it sealed between its slices
 *  (runs.ts) and deletes it when the import ends. */
import { Invalid } from "../errors";

export const ENDPOINT = "https://api.monday.com/v2";
export const API_VERSION = "2026-07";
/** Items per page: full column values for 500 can pass monday's per-query complexity limit. */
export const PAGE = 200;
export const TIMEOUT = 60_000;
export const RETRIES = 5;
/** Seconds, however long monday asks to wait. */
export const MAX_WAIT = 60;
/** The most bytes read of one API response. A page of 200 items is about 1 MB. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

type Dict = Record<string, any>;

/** monday.com refused or failed a request (the message is safe to show). */
export class MondayError extends Invalid {}

/** Refuse anything but one `query` operation. Comments and string literals are ignored, so a word in them can't hide
 *  or fake an operation. */
export function assertReadOnly(doc: string): void {
  const code = doc.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#[^\n]*/g, " ");
  if (!/^\s*query\b/.test(code)) throw new Error("Only `query` operations may be sent to monday.com");
  if (/\b(mutation|subscription)\b/.test(code)) throw new Error("monday.com is read-only here: no mutations or subscriptions");
  // One operation: every top-level `{ … }` after the first must be inside it.
  let depth = 0, ops = 0;
  for (const c of code) {
    if (c === "{") {
      if (depth === 0) ops++;
      depth++;
    } else if (c === "}") depth--;
  }
  if (ops !== 1) throw new Error("Send one query operation at a time");
}

// ── the queries (constants only) ──

export const BOARDS = `query Boards($page: Int!) {
  boards(limit: 100, page: $page, state: active) {
    id name type description items_count workspace { id name }
  }
}`;

export const USERS = `query Users($page: Int!) {
  users(limit: 200, page: $page) { id name email }
}`;

export const SCHEMA = `query Schema($ids: [ID!]) {
  boards(ids: $ids) {
    id name description items_count
    groups { id title color position }
    columns { id title type settings }
  }
}`;

const VALUES = `
  id name
  group { id }
  parent_item { id }
  column_values {
    id type text value
    ... on StatusValue { label }
    ... on DropdownValue { values { label } }
    ... on BoardRelationValue { linked_item_ids display_value }
    ... on DependencyValue { linked_item_ids display_value }
    ... on MirrorValue { display_value }
    ... on PeopleValue { persons_and_teams { id kind } }
    ... on CreationLogValue { created_at }
  }`;
const ASSETS = "\n  assets { id name public_url file_size }";

export const ITEMS = `query Items($board: ID!, $limit: Int!) {
  boards(ids: [$board]) { items_page(limit: $limit) { cursor items { ${VALUES} } } }
}`;
export const ITEMS_WITH_ASSETS = `query Items($board: ID!, $limit: Int!) {
  boards(ids: [$board]) { items_page(limit: $limit) { cursor items { ${VALUES}${ASSETS} } } }
}`;
export const NEXT_ITEMS = `query NextItems($cursor: String!, $limit: Int!) {
  next_items_page(cursor: $cursor, limit: $limit) { cursor items { ${VALUES} } }
}`;
export const NEXT_ITEMS_WITH_ASSETS = `query NextItems($cursor: String!, $limit: Int!) {
  next_items_page(cursor: $cursor, limit: $limit) { cursor items { ${VALUES}${ASSETS} } }
}`;

// Formula results, only for formulas that come in as values: monday computes at most 5 formula columns per request.
export const FORMULAS = `query Formulas($board: ID!, $columns: [String!], $limit: Int!) {
  boards(ids: [$board]) { items_page(limit: $limit) { cursor items {
    id column_values(ids: $columns) { id ... on FormulaValue { display_value } }
  } } }
}`;
export const NEXT_FORMULAS = `query NextFormulas($cursor: String!, $columns: [String!], $limit: Int!) {
  next_items_page(cursor: $cursor, limit: $limit) { cursor items {
    id column_values(ids: $columns) { id ... on FormulaValue { display_value } }
  } }
}`;

export const UPDATES = `query Updates($board: ID!, $page: Int!) {
  boards(ids: [$board]) {
    updates(limit: 100, page: $page) {
      id item_id text_body created_at creator { name }
      replies { id text_body created_at creator { name } }
    }
  }
}`;

export const QUERIES = [BOARDS, USERS, SCHEMA, ITEMS, ITEMS_WITH_ASSETS, NEXT_ITEMS, NEXT_ITEMS_WITH_ASSETS, FORMULAS, NEXT_FORMULAS, UPDATES];
export const FORMULAS_PER_REQUEST = 5;

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
const wait = (seconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

/** `fetcher` and `sleep`: tests pass their own. Workers' `fetch` reaches public addresses only, which is the guard the
 *  original's connect-time address checks gave. */
export class MondayClient {
  private headers: Record<string, string>;
  private fetcher: Fetcher;
  private sleep: (seconds: number) => Promise<void>;

  constructor(apiKey: string, opts: { fetcher?: Fetcher; sleep?: (seconds: number) => Promise<void>; maxBytes?: number } = {}) {
    const key = (apiKey || "").trim();
    if (!key) throw new Invalid("Enter a monday.com API key");
    this.fetcher = opts.fetcher ?? ((input, init) => fetch(input, init));
    this.headers = { Authorization: key, "API-Version": API_VERSION, "Content-Type": "application/json" };
    this.sleep = opts.sleep ?? wait;
    this.maxBytes = opts.maxBytes ?? 100 * 1024 * 1024;
  }
  /** The largest file `download` takes (the upload limit). */
  maxBytes: number;

  /** Run one of this module's queries; returns its `data`. */
  async query(doc: string, variables: Dict = {}): Promise<Dict> {
    assertReadOnly(doc);
    if (!QUERIES.includes(doc)) throw new Error("Only this module's queries may be sent to monday.com");
    const body = JSON.stringify({ query: doc, variables });
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      let r: Response;
      try {
        r = await this.fetcher(ENDPOINT, { method: "POST", body, headers: this.headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT) });
      } catch {
        if (attempt === RETRIES - 1) throw new MondayError("Couldn't reach monday.com");
        await this.sleep(2 ** attempt);
        continue;
      }
      if (r.status === 401 || r.status === 403) throw new MondayError("monday.com didn't accept that API key");
      const read = await this.json(r);
      // An answer that could not be read whole, or that is not a JSON object, or a good status without data: try again
      // as for a server error. Read as an empty page, it would end an import early as "done" (GAPE-5).
      const unreadable = read === null || (r.status < 400 && !("data" in read) && !read.errors && !read.error_message);
      if (unreadable && (r.status < 400 || r.status >= 500)) {
        if (attempt === RETRIES - 1) throw new MondayError("monday.com sent an answer that could not be read; try again in a minute");
        await this.sleep(2 ** attempt);
        continue;
      }
      const payload: Dict = read ?? {};
      const errors: Dict[] = Array.isArray(payload.errors) && payload.errors.length ? payload.errors
        : payload.error_message ? [{ message: payload.error_message }] : [];
      if (r.status === 429 || errors.some(retryable) || r.status >= 500) {
        if (attempt === RETRIES - 1) throw new MondayError("monday.com is busy (rate limit); try again in a minute");
        await this.sleep(waitFor(r, errors, attempt));
        continue;
      }
      if (errors.length) {
        if (errors.some((e) => ["UserUnauthorizedException", "Unauthorized", "USER_UNAUTHORIZED"].includes(code(e)))) {
          throw new MondayError("monday.com didn't accept that API key");
        }
        throw new MondayError("monday.com: " + errors.slice(0, 3).map((e) => String(e?.message || "error").slice(0, 200)).join("; "));
      }
      if (r.status >= 400) throw new MondayError(`monday.com answered ${r.status}`);
      return payload.data || {};
    }
    throw new MondayError("monday.com is busy; try again in a minute");
  }

  // ── reads ──
  /** Every active board the key's user can see, subitem boards and docs left out. */
  async boards(): Promise<Dict[]> {
    const out: Dict[] = [];
    for (let page = 1; page < 1000; page++) {
      const got: Dict[] = (await this.query(BOARDS, { page })).boards || [];
      out.push(...got.filter((b) => (b.type || "board") === "board"));
      if (got.length < 100) break;
    }
    return out;
  }

  async users(): Promise<Dict[]> {
    const out: Dict[] = [];
    for (let page = 1; page < 1000; page++) {
      const got: Dict[] = (await this.query(USERS, { page })).users || [];
      out.push(...got);
      if (got.length < 200) break;
    }
    return out;
  }

  async schemas(boardIds: string[]): Promise<Dict[]> {
    const out: Dict[] = [];
    for (let i = 0; i < boardIds.length; i += 25) out.push(...((await this.query(SCHEMA, { ids: boardIds.slice(i, i + 25) })).boards || []));
    return out;
  }

  /** One page of the board's items, in board order. `cursor`: null for the first page, then what the page before gave
   *  (monday.com keeps a cursor for 60 minutes). The answer's `cursor` is null after the last page. */
  async itemsPage(boardId: string, cursor: string | null, assets = false): Promise<{ items: Dict[]; cursor: string | null }> {
    let page: Dict;
    if (cursor === null) {
      const boards: Dict[] = (await this.query(assets ? ITEMS_WITH_ASSETS : ITEMS, { board: boardId, limit: PAGE })).boards || [];
      page = (boards.length ? boards[0].items_page : null) || {};
    } else page = (await this.query(assets ? NEXT_ITEMS_WITH_ASSETS : NEXT_ITEMS, { cursor, limit: PAGE })).next_items_page || {};
    return { items: page.items || [], cursor: page.cursor || null };
  }

  /** {item id: {column id: what monday shows}} for these formula columns, a few columns per request. */
  async formulaValues(boardId: string, columnIds: string[], opts: { limit?: number | null } = {}): Promise<Map<string, Record<string, string>>> {
    const out = new Map<string, Record<string, string>>();
    for (let i = 0; i < columnIds.length; i += FORMULAS_PER_REQUEST) {
      const cols = columnIds.slice(i, i + FORMULAS_PER_REQUEST);
      let seen = 0;
      for await (const page of this.pages(FORMULAS, NEXT_FORMULAS, { board: boardId, columns: cols })) {
        for (const it of page) {
          for (const cv of it.column_values || []) {
            if (cv.display_value === null || cv.display_value === undefined || cv.display_value === "") continue;
            const id = String(it.id);
            if (!out.has(id)) out.set(id, {});
            out.get(id)![cv.id] = cv.display_value;
          }
        }
        seen += page.length;
        if (opts.limit !== null && opts.limit !== undefined && seen >= opts.limit) break;
      }
    }
    return out;
  }

  /** The board's updates, as monday.com orders them (`limit`: stop after that many). */
  async updates(boardId: string, opts: { limit?: number | null } = {}): Promise<Dict[]> {
    const out: Dict[] = [];
    for (let page = 1; page < 10000; page++) {
      const boards: Dict[] = (await this.query(UPDATES, { board: boardId, page })).boards || [];
      const got: Dict[] = (boards.length ? boards[0].updates : null) || [];
      out.push(...got);
      if (got.length < 100) break;
      if (opts.limit !== null && opts.limit !== undefined && out.length >= opts.limit) return out.slice(0, opts.limit);
    }
    return opts.limit !== null && opts.limit !== undefined ? out.slice(0, opts.limit) : out;
  }

  /** A file monday links to (a signed link, valid for an hour): GET only, https only, a few redirects at most. */
  async download(url: string, maxBytes?: number | null): Promise<Uint8Array> {
    const cap = maxBytes ?? this.maxBytes;
    for (let hop = 0; hop < 4; hop++) {
      if (!url.toLowerCase().startsWith("https://")) throw new MondayError("A monday.com file link isn't https");
      let r: Response;
      try {
        r = await this.fetcher(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT) });
      } catch {
        throw new MondayError("A file couldn't be downloaded from monday.com");
      }
      const location = r.headers.get("location");
      if ([301, 302, 303, 307, 308].includes(r.status) && location) {
        await r.body?.cancel();
        url = new URL(location, url).toString();
        continue;
      }
      if (r.status >= 400) {
        await r.body?.cancel();
        throw new MondayError(`A file couldn't be downloaded from monday.com (${r.status})`);
      }
      // With a declared length, the bytes go into one buffer of that length. Without one, the chunks are kept and
      // joined, which holds the file two times for a moment.
      const declared = Number(r.headers.get("content-length") ?? "");
      const known = r.headers.get("content-length") !== null && Number.isInteger(declared) && declared >= 0;
      if (known && declared > cap) {
        await r.body?.cancel();
        throw new MondayError(TOO_BIG(cap));
      }
      let whole: Uint8Array | null = known ? new Uint8Array(declared) : null;
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = r.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        if (size + value.length > cap) {
          await reader.cancel();
          throw new MondayError(TOO_BIG(cap));
        }
        if (whole && size + value.length > whole.length) {
          // More bytes than declared: continue with chunks.
          chunks.push(whole.subarray(0, size));
          whole = null;
        }
        if (whole) whole.set(value, size);
        else chunks.push(value);
        size += value.length;
      }
      if (whole) return size === whole.length ? whole : whole.subarray(0, size);
      const out = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.length;
      }
      return out;
    }
    throw new MondayError("A monday.com file link redirected too often");
  }

  /** The JSON object of a response, or null when the body could not be read whole or is not a JSON object. The body is
   *  read to MAX_RESPONSE_BYTES. */
  private async json(r: Response): Promise<Dict | null> {
    let text: string | null;
    try {
      text = await readCapped(r, MAX_RESPONSE_BYTES);
    } catch {
      return null;
    }
    if (text === null) throw new MondayError("monday.com sent more data than one answer may hold");
    try {
      const v = JSON.parse(text);
      return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Dict) : null;
    } catch {
      return null;
    }
  }

  private async *pages(first: string, then: string, variables: Dict): AsyncGenerator<Dict[]> {
    const data = await this.query(first, { ...variables, limit: PAGE });
    const boards: Dict[] = data.boards || [];
    let page: Dict = (boards.length ? boards[0].items_page : null) || {};
    for (;;) {
      yield page.items || [];
      const cursor = page.cursor;
      if (!cursor) return;
      const { board: _board, ...rest } = variables;
      page = (await this.query(then, { ...rest, cursor, limit: PAGE })).next_items_page || {};
    }
  }
}

const TOO_BIG = (cap: number): string => `A file is larger than ${Math.floor(cap / (1024 * 1024))} MB, the most that an import copies`;

/** The text of a response, read to `max` bytes. Null when the body is longer: the rest is cancelled. */
async function readCapped(r: Response, max: number): Promise<string | null> {
  if (!r.body) return "";
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  const parts: string[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(dec.decode(value, { stream: true }));
  }
  parts.push(dec.decode());
  return parts.join("");
}

function code(e: Dict): string {
  return String(e?.extensions?.code || "");
}

function retryable(e: Dict): boolean {
  const c = code(e).toUpperCase();
  return ["COMPLEXITY", "RATE_LIMIT", "CONCURRENCY", "MAXCONCURRENCY"].some((k) => c.includes(k));
}

function waitFor(r: Response, errors: Dict[], attempt: number): number {
  for (const e of errors) {
    const data = e?.extensions?.error_data;
    if (data && typeof data === "object" && typeof data.retry_in_seconds === "number") return Math.min(MAX_WAIT, Math.max(1, data.retry_in_seconds));
  }
  const after = Number(r.headers.get("retry-after") ?? "");
  if (r.headers.get("retry-after") && Number.isFinite(after)) return Math.min(MAX_WAIT, Math.max(1, after));
  return Math.min(MAX_WAIT, 2 ** (attempt + 1));
}
