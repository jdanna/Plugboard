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

/** The JSON body, checked against `schema`. */
export async function body<T extends z.ZodType>(c: Context<HonoEnv>, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    const text = await c.req.text();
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
