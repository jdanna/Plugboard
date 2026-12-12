/** An upload into a row's Files column adds its file to the list as the row holds it after the upload: a file that
 *  another request added while the bytes went to the bucket stays in the cell. Both routes: the form
 *  (`POST /rows/{row_id}/fields/{field_id}/files`) and the stream (`PUT /files/raw?row_id=…&field_id=…`). */
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { HonoEnv } from "../src/api/app";
import { router as filesRouter } from "../src/api/routes/files";
import { router as rowsRouter } from "../src/api/routes/rows";
import { Ctx } from "../src/ctx";
import type { Env } from "../src/env";
import type { Row } from "../src/models";
import { ServiceError } from "../src/services/errors";
import type { TenantDO } from "../src/tenant";
import { bucket } from "./bucket";
import { USER, admin, board, db, field, fresh, row } from "./integrationBaselineWorld";

/** `FixedLengthStream` exists only in the Workers runtime. This one has its rule: the bytes must be the length. */
class FixedLength extends TransformStream<Uint8Array, Uint8Array> {
  constructor(length: number) {
    let seen = 0;
    super({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > length) controller.error(new TypeError("too many bytes"));
        else controller.enqueue(chunk);
      },
      flush(controller) {
        if (seen !== length) controller.error(new TypeError("too few bytes"));
      },
    });
  }
}

const owner = { background: () => undefined, secret: () => "owner-secret-for-tests-0123456789" } as unknown as TenantDO;

/** The bucket runs `during` once, in the first write of an object: that is the time the upload waits for the bucket. */
function world(during: (api: Hono<HonoEnv>) => Promise<void>) {
  const files = bucket();
  const put = files.put.bind(files);
  let hooked = false;
  const env = { FILES: files } as unknown as Env;
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => (err instanceof ServiceError ? c.json({ detail: err.message }, err.status as 400) : c.json({ detail: String(err) }, 500)));
  api.use("*", async (c, next) => {
    c.set("ctx", new Ctx(db, env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner));
    const u = db.one<{ id: string; name: string; email: string }>("user", 'SELECT * FROM "user" WHERE id = ?', USER)!;
    c.set("auth", { user: u, actor: admin } as never);
    await next();
  });
  api.route("/api/v1", rowsRouter);
  api.route("/api/v1", filesRouter);
  files.put = async (...args: Parameters<typeof put>) => {
    if (!hooked) {
      hooked = true;
      await during(api);
    }
    return put(...args);
  };
  return api;
}

function formUpload(api: Hono<HonoEnv>, rowId: string, fieldId: string, name: string) {
  const form = new FormData();
  form.set("file", new File([`bytes of ${name}`], name, { type: "text/plain" }));
  const req = new Request(`http://x/api/v1/rows/${rowId}/fields/${fieldId}/files`, { method: "POST", body: form });
  return req.arrayBuffer().then((buf) => api.request(`/api/v1/rows/${rowId}/fields/${fieldId}/files`, {
    method: "POST", body: buf, headers: { "content-type": req.headers.get("content-type")!, "content-length": String(buf.byteLength) } }));
}

function rawUpload(api: Hono<HonoEnv>, rowId: string, fieldId: string, name: string) {
  const body = new TextEncoder().encode(`bytes of ${name}`);
  return api.request(`/api/v1/files/raw?row_id=${rowId}&field_id=${fieldId}&name=${name}`, {
    method: "PUT", body, headers: { "content-type": "text/plain", "content-length": String(body.byteLength) } });
}

const names = (rowId: string, fieldId: string) =>
  ((db.get<Row>("row", rowId)!.data ?? {})[fieldId] as { name: string }[]).map((f) => f.name).sort();

beforeAll(() => void ((globalThis as unknown as { FixedLengthStream: unknown }).FixedLengthStream = FixedLength));
afterAll(() => void delete (globalThis as unknown as { FixedLengthStream?: unknown }).FixedLengthStream);
beforeEach(() => fresh());

describe("an upload into a row's Files column", () => {
  for (const [label, upload] of [["a form", formUpload], ["a stream", rawUpload]] as const) {
    it(`keeps a file that another upload added meanwhile (${label})`, async () => {
      const B = board("Docs");
      const col = field(B, "Files", "file");
      const r = row(B, {});
      let other = 0;
      const api = world(async (inner) => {
        other = (await upload(inner, r.id, col.id, "other.txt")).status;
      });
      const res = await upload(api, r.id, col.id, "first.txt");
      expect(res.status).toBe(201);
      expect(other).toBe(201);
      expect(names(r.id, col.id)).toEqual(["first.txt", "other.txt"]);
    });
  }
});
