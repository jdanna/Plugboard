/** Request bodies and query strings (the original's pydantic schemas, api/schemas.py). A body that doesn't fit its schema
 *  is a 422 `{detail: "Invalid request", errors: [...]}` with pydantic-like entries ({type, loc, msg}). */
import type { Context } from "hono";
import { z } from "zod";
import { ServiceError } from "../services/errors";
import type { HonoEnv } from "./app";

export class RequestInvalid extends ServiceError {
  status = 422;
  constructor(readonly errors: { type: string; loc: (string | number)[]; msg: string }[]) {
    super("Invalid request");
  }
}

function fail(where: "body" | "query", e: z.ZodError): never {
  throw new RequestInvalid(e.issues.map((i) => ({ type: i.code, loc: [where, ...(i.path as (string | number)[])], msg: i.message })));
}

/** The largest JSON body a route reads, unless it asks for more (`body(c, schema, { maxBytes })`). */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Routes of other modules whose JSON body is larger by design. A route can also pass `maxBytes` itself. */
const LARGE_BODIES: [RegExp, number][] = [
  // A spreadsheet import sends every cell: up to MAX_BOARD_ROWS rows.
  [/\/workspaces\/[^/]+\/import$/, 32 * 1024 * 1024],
  // A notebook's text.
  [/\/(workspaces\/[^/]+\/notebooks|notebooks\/[^/]+)$/, 8 * 1024 * 1024],
  // Items: a long text value, or many rows in one call (`/boards/:id/rows`, `/rows/:id`, `/rows/bulk`, `/rows/move`).
  [/\/rows(\/[^/]+)?$/, 8 * 1024 * 1024],
];

export class BodyTooLarge extends ServiceError {
  status = 413;
  constructor(maxBytes: number) {
    super(`The request body is too large (the limit is ${Math.floor(maxBytes / 1024)} KB)`);
  }
}

/** The pace rule of a JSON body: a slow body would hold the request open. A body may take any time during the first
 *  `graceMs`. After that, its average rate since the start must stay at `floorBytesPerSecond` or more, else it is a
 *  408. A large import on a slow line passes; a body that trickles in fails after the grace time. */
export interface BodyPace {
  graceMs: number;
  floorBytesPerSecond: number;
}
export const BODY_PACE: BodyPace = { graceMs: 30_000, floorBytesPerSecond: 16 * 1024 };

export class BodyTimeout extends ServiceError {
  status = 408;
  constructor() {
    super("The request body took too long to arrive");
  }
}

/** The next chunk of a body, or BodyTimeout when the deadline passes first (the read is then cancelled). */
async function readBefore(reader: ReadableStreamDefaultReader<Uint8Array>, deadline: number): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BodyTimeout()), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([reader.read(), late]);
  } catch (e) {
    if (e instanceof BodyTimeout) await reader.cancel().catch(() => undefined);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** The request body as text, at most `maxBytes` bytes: a larger body is a 413. The `Content-Length` header refuses it
 *  before a byte is read. The header can be absent or wrong, so the bytes are also counted while they are read. A body
 *  that arrives slower than the pace rule allows (`BODY_PACE`) is a 408. */
export async function limitedText(req: Request, maxBytes: number, pace: BodyPace = BODY_PACE): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLarge(maxBytes);
  if (!req.body) return "";
  const reader = req.body.getReader();
  const start = Date.now();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    // The time at which the bytes so far fall under the floor rate, never before the grace time ends.
    const deadline = start + Math.max(pace.graceMs, (size / pace.floorBytesPerSecond) * 1000);
    const { done, value } = await readBefore(reader, deadline);
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLarge(maxBytes);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** The JSON body, checked against `schema`. It is at most `maxBytes` bytes (default MAX_BODY_BYTES): a larger one is a 413. */
export async function body<T extends z.ZodType>(c: Context<HonoEnv>, schema: T, opts: { maxBytes?: number } = {}): Promise<z.infer<T>> {
  const path = new URL(c.req.url).pathname;
  const maxBytes = opts.maxBytes ?? LARGE_BODIES.find(([re]) => re.test(path))?.[1] ?? MAX_BODY_BYTES;
  let raw: unknown;
  let text: string;
  try {
    // A body that something read before is in Hono's cache: `text()` gives it again.
    text = c.req.raw.bodyUsed ? await c.req.text() : await limitedText(c.req.raw, maxBytes);
  } catch (e) {
    if (e instanceof BodyTooLarge || e instanceof BodyTimeout) throw e;
    throw new RequestInvalid([{ type: "json_invalid", loc: ["body"], msg: "JSON decode error" }]);
  }
  if (text.length > maxBytes) throw new BodyTooLarge(maxBytes);
  try {
    raw = text ? JSON.parse(text) : {};
  } catch {
    throw new RequestInvalid([{ type: "json_invalid", loc: ["body"], msg: "JSON decode error" }]);
  }
  const r = schema.safeParse(raw);
  if (!r.success) fail("body", r.error);
  return r.data;
}

/** The query string, checked against `schema` (values are strings; use z.coerce for numbers). Repeated keys become arrays
 *  only for keys whose schema is an array. */
export function query<T extends z.ZodObject>(c: Context<HonoEnv>, schema: T): z.infer<T> {
  const url = new URL(c.req.url);
  const raw: Record<string, unknown> = {};
  for (const key of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(key);
    const s = schema.shape[key] as z.ZodType | undefined;
    const isArray = s && (s instanceof z.ZodArray || (s instanceof z.ZodOptional && s.unwrap() instanceof z.ZodArray));
    raw[key] = isArray ? all : all[all.length - 1];
  }
  const r = schema.safeParse(raw);
  if (!r.success) fail("query", r.error);
  return r.data;
}

/** A path parameter that must be a UUID (FastAPI's `uuid.UUID` path type): anything else is a 422. */
export function uuidParam(c: Context<HonoEnv>, name: string): string {
  const v = c.req.param(name) ?? "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
    throw new RequestInvalid([{ type: "uuid_parsing", loc: ["path", name], msg: "Input should be a valid UUID" }]);
  }
  return v.toLowerCase();
}
