import { noteResponse } from "../edition";
import { shownWorkspaceId } from "./storage";
import { noteMaintenance, restoreToken } from "./maintenance";

export class ApiError extends Error {
  status: number;
  fieldErrors: Record<string, string>;
  constructor(status: number, message: string, fieldErrors: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.fieldErrors = fieldErrors;
  }
  describe(): string {
    const fields = Object.entries(this.fieldErrors);
    return fields.length ? fields.map(([k, v]) => `${k}: ${v}`).join("\n") : this.message;
  }
}

/** The id of this browser tab: 32 random hexadecimal characters, made once for each page load. Each API request sends
 *  it (`X-Client-Id`), and so does the live feed's socket (realtime.ts). The server returns the id on the live messages
 *  that this tab's own requests caused, so the tab does not fetch again what it already holds. It gives no access.
 *  `crypto.randomUUID` is not available on a page without HTTPS (a self-hosted server on a local network). */
/** The header that names the workspace this browser shows (a hint for the server, see `request`). */
export const WORKSPACE_HEADER = "X-Plugboard-Workspace";
export const CLIENT_ID = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const CLIENT_HEADER = "X-Client-Id";

/** A public link's page (pages/PublicPage.tsx): every call goes through the link (`/public/{token}…`, which serves only the
 *  reads its page makes, within what it shows), never the signed-in API, and nothing writes but a form's answers. `access`: the unlock grant. */
let publicLink: { token: string; access: string | null } | null = null;
export const setPublicLink = (link: typeof publicLink) => { publicLink = link; };
export const isPublic = () => publicLink !== null;
const PUBLIC_POSTS = /^\/(boards\/[^/]+\/rows\/query|unlock|form)$/;

/** Where a file or picture is read from: the signed-in API, or the public link's. */
export const apiUrl = (path: string) => (publicLink ? `/api/v1/public/${publicLink.token}${path}` : `/api/v1${path}`);
/** Elements (`<img>`, `<video>`, links) can't send a password link's unlock grant: what they show is fetched first. */
export const needsGrant = () => !!publicLink?.access;

/** The bytes at `path` (a file, a preview, part of one), as the page may read them. */
export async function fetchBytes(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(apiUrl(path), publicLink
    ? { ...init, credentials: "omit", headers: { ...init.headers, ...(publicLink.access ? { "X-Public-Access": publicLink.access } : {}) } }
    : { ...init, credentials: "same-origin" });
  noteResponse(res);
  if (!res.ok) throw new ApiError(res.status, res.statusText || `HTTP ${res.status}`);
  return res;
}

/** A public link's picture (the workspace's icon) as an object URL: `<img>` can't send the unlock grant itself. */
export async function publicPicture(path: string): Promise<string> {
  if (!publicLink) throw new ApiError(404, "Not a public page");
  return URL.createObjectURL(await (await fetchBytes(path)).blob());
}

/** The headers of every signed-in request: this tab's id, and the workspace that this browser shows. The workspace is a
 *  hint only: a server that keeps each workspace's data apart looks there first (a request whose workspace is only in
 *  its body). It gives no access, and a server with one database ignores it. `request`, `send` (uploads), `download`
 *  and `postStream` all send them. A public link's page sends no workspace. */
export function signedInHeaders(): Record<string, string> {
  const headers: Record<string, string> = { [CLIENT_HEADER]: CLIENT_ID };
  const shown = publicLink ? null : shownWorkspaceId();
  if (shown && /^[0-9a-f-]{36}$/i.test(shown)) headers[WORKSPACE_HEADER] = shown;
  return headers;
}

/** `signal`: aborting it closes the request, so the server stops working on it (a row query checks between chunks of rows). */
async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const init: RequestInit = { method, credentials: "same-origin", headers: signedInHeaders(), signal };
  if (publicLink) {
    if (path.startsWith("/api/") || (method !== "GET" && !(method === "POST" && PUBLIC_POSTS.test(path)))) {
      throw new ApiError(403, "Not available on a public page");
    }
    path = `/public/${publicLink.token}${path}`;
    init.credentials = "omit";
    if (publicLink.access) (init.headers as Record<string, string>)["X-Public-Access"] = publicLink.access;
  }
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)["Content-Type"] = "application/json";
  }
  const res = await fetch(path.startsWith("/api/") ? path : `/api/v1${path}`, init);
  noteResponse(res);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) throw failure(res, data);
  return data as T;
}

/** The window event of a 403 answer with a `code` (its `detail` is the code). */
export const REFUSED_EVENT = "plugboard:refused";

/** The message of a failed answer: the server's `detail`, else the status text, else the status. HTTP/2 sends no status
 *  text, and a proxy's error page is not JSON, so without the last fallback the message was empty. */
export function failureDetail(res: { status: number; statusText: string }, data: unknown): string {
  const detail = data && typeof data === "object" && "detail" in data ? String((data as any).detail) : "";
  return detail || res.statusText || `HTTP ${res.status}`;
}

function failure(res: { status: number; statusText: string }, data: unknown): ApiError {
  const detail = failureDetail(res, data);
  const fields = (data as any)?.errors?.fields ?? {};
  if (res.status === 503 && (data as any)?.code === "maintenance") noteMaintenance(detail);
  // A refusal with a code (the hosted rule "Require two-step verification": `totp_required`). The edition listens
  // (src/edition.tsx `useEditionGate`).
  if (res.status === 403 && typeof (data as any)?.code === "string" && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(REFUSED_EVENT, { detail: (data as any).code }));
  }
  // Not while following a restore: it signs everyone out, and its screen says so when it's done.
  if (res.status === 401 && !publicLink && !restoreToken() && !location.pathname.startsWith("/sign")) {
    location.href = `/signin?next=${encodeURIComponent(location.pathname + location.search)}`;
  }
  return new ApiError(res.status, detail, fields);
}

/** The server lets one large form upload in at a time. It answers 429 with the code `upload_busy` and `Retry-After`
 *  (seconds) to the others. */
export class UploadBusy extends ApiError {
  retryAfter: number;
  constructor(message: string, retryAfter: number) {
    super(429, message);
    this.retryAfter = retryAfter;
  }
}

const BUSY_RETRIES = 5;
/** Replaced in tests. */
export const uploadTiming = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

/** Run `send`. After each `upload_busy` answer, wait the time the server gives, then send again (up to 5 more times). */
async function retryBusy<T>(send: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (e) {
      if (!(e instanceof UploadBusy) || attempt >= BUSY_RETRIES) throw e;
      await uploadTiming.sleep(Math.min(Math.max(e.retryAfter, 1), 60) * 1000);
    }
  }
}

/** Send `body` (a form or a file) with XMLHttpRequest, telling `onProgress` the share of its bytes sent so far (0 to 1):
 *  fetch can't report an upload's progress, XMLHttpRequest can. The answer and errors read as `request`'s. Signed-in
 *  pages only. */
function send<T>(method: "POST" | "PUT", path: string, body: FormData | Blob, onProgress?: (sent: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    if (publicLink) {
      reject(new ApiError(403, "Not available on a public page"));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open(method, path.startsWith("/api/") ? path : `/api/v1${path}`);
    for (const [name, value] of Object.entries(signedInHeaders())) xhr.setRequestHeader(name, value);
    // A file without a type: the server then reads the type from the name.
    if (body instanceof Blob && !body.type) xhr.setRequestHeader("Content-Type", "application/octet-stream");
    if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      noteResponse({ headers: { get: (name: string) => xhr.getResponseHeader(name) } } as unknown as Response);
      const data = xhr.responseText ? safeJson(xhr.responseText) : null;
      if (xhr.status >= 200 && xhr.status < 300) resolve((xhr.status === 204 ? undefined : data) as T);
      else if (xhr.status === 429 && (data as any)?.code === "upload_busy") {
        const wait = Number(xhr.getResponseHeader("Retry-After"));
        reject(new UploadBusy(failureDetail(xhr, data), Number.isFinite(wait) && wait > 0 ? wait : 10));
      } else reject(failure(xhr, data));
    };
    xhr.onerror = () => reject(new Error("The upload didn't reach Plugboard: check the connection and try again"));
    xhr.send(body);
  });
}

/** The address of the streamed upload route (`PUT /files/raw`): the file is the request body, and the server sends it
 *  to storage without holding it in memory. */
export function rawUploadPath(file: { name: string }, to: { workspace_id: string; field_id?: string } | { row_id: string; field_id: string },
  opts: { tile?: boolean } = {}): string {
  // `tile=client`: this browser sends the picture's tile after the upload (lib/picturePreview.ts), so the server makes none.
  const q = new URLSearchParams({ name: file.name || "file", ...to, ...(opts.tile ? { tile: "client" } : {}) });
  return `/files/raw?${q}`;
}

/** POST `body` and save the response as a file, named as the server says (Content-Disposition) or `fallback`. */
export async function download(path: string, body: unknown, fallback: string): Promise<void> {
  const res = await fetch(`/api/v1${path}`, {
    method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", ...signedInHeaders() }, body: JSON.stringify(body),
  });
  noteResponse(res);
  if (!res.ok) throw failure(res, safeJson(await res.text()));
  const header = res.headers.get("content-disposition") ?? "";
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  const name = encoded ? decodeURIComponent(encoded) : /filename="([^"]+)"/i.exec(header)?.[1] ?? fallback;
  saveFile(await res.blob(), name);
}

/** POST `body` to an endpoint that answers as it goes (NDJSON: one JSON value per line), handing each line to `onEvent`
 *  as it arrives. Resolves once the answer ends. */
export async function postStream(path: string, body: unknown, onEvent: (event: unknown) => void): Promise<void> {
  const res = await fetch(`/api/v1${path}`, {
    method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", ...signedInHeaders() }, body: JSON.stringify(body),
  });
  noteResponse(res);
  if (!res.ok || !res.body) throw failure(res, safeJson(await res.text()));
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    rest += value ?? "";
    const lines = rest.split("\n");
    rest = done ? "" : lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line));
    if (done) return;
  }
}

/** Hand the browser a file to save, as a download. Typed as plain bytes: browsers that view PDFs (and some other types)
 *  themselves would open the file in a tab instead of saving it, `download` attribute or not. */
export function saveFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function safeJson(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

export const api = {
  get: <T>(path: string, opts?: { signal?: AbortSignal }) => request<T>("GET", path, undefined, opts?.signal),
  post: <T>(path: string, body?: unknown, opts?: { signal?: AbortSignal }) => request<T>("POST", path, body ?? {}, opts?.signal),
  patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
  del: <T = { ok: boolean }>(path: string) => request<T>("DELETE", path),
  /** POST a form with a file. `onProgress`: the share of the form's bytes sent so far (0 to 1), as they go.
   *  The server reads a form into memory: use `uploadFile` where the streamed route can take the file. */
  upload: <T>(path: string, form: FormData, onProgress?: (sent: number) => void) =>
    retryBusy(() => send<T>("POST", path, form, onProgress)),
  /** Send a file through the streamed upload route (see `rawUploadPath`). `onProgress`: as `upload`. */
  uploadFile: <T>(file: File, to: Parameters<typeof rawUploadPath>[1], onProgress?: (sent: number) => void, opts: Parameters<typeof rawUploadPath>[2] = {}) =>
    retryBusy(() => send<T>("PUT", rawUploadPath(file, to, opts), file, onProgress)),
};

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.describe();
  if (e instanceof Error) return e.message;
  return String(e);
}
