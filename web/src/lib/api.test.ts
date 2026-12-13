import { describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { failureDetail } = await import("./api");

describe("failureDetail", () => {
  it("prefers the server's detail", () => {
    expect(failureDetail({ status: 400, statusText: "Bad Request" }, { detail: "Name is required" })).toBe("Name is required");
  });
  it("falls back to the status text, then the status (HTTP/2 has no status text)", () => {
    expect(failureDetail({ status: 502, statusText: "Bad Gateway" }, "<html>proxy error</html>")).toBe("Bad Gateway");
    expect(failureDetail({ status: 502, statusText: "" }, "<html>proxy error</html>")).toBe("HTTP 502");
    expect(failureDetail({ status: 500, statusText: "" }, null)).toBe("HTTP 500");
    expect(failureDetail({ status: 500, statusText: "" }, { detail: "" })).toBe("HTTP 500");
  });
});

describe("uploads", () => {
  interface Answer { status: number; body: unknown; retryAfter?: string }
  /** A fake XMLHttpRequest that gives the answers in their order and keeps what was sent. */
  function fakeXhr(answers: Answer[]) {
    const sent: { method: string; url: string; body: unknown; headers: Record<string, string> }[] = [];
    class Fake {
      upload: { onprogress?: (e: unknown) => void } = {};
      onload?: () => void;
      onerror?: () => void;
      status = 0;
      statusText = "";
      responseText = "";
      private call = { method: "", url: "", body: null as unknown, headers: {} as Record<string, string> };
      private answer?: Answer;
      open(method: string, url: string) { Object.assign(this.call, { method, url }); }
      setRequestHeader(k: string, v: string) { this.call.headers[k] = v; }
      getResponseHeader(name: string) { return name.toLowerCase() === "retry-after" ? this.answer?.retryAfter ?? null : null; }
      send(body: unknown) {
        this.call.body = body;
        sent.push(this.call);
        this.answer = answers.shift()!;
        this.status = this.answer.status;
        this.responseText = JSON.stringify(this.answer.body);
        this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 });
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("XMLHttpRequest", Fake);
    return sent;
  }
  const busy: Answer = { status: 429, body: { detail: "Another large upload is in progress.", code: "upload_busy" }, retryAfter: "7" };

  it("a file goes to the streamed route as the request body, with progress", async () => {
    const { api } = await import("./api");
    const sent = fakeXhr([{ status: 201, body: { id: "f1" } }]);
    const file = new File(["hello"], "a b&c.bin");
    const progress: number[] = [];
    expect(await api.uploadFile(file, { row_id: "r1", field_id: "c1" }, (p) => progress.push(p))).toEqual({ id: "f1" });
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe("PUT");
    expect(sent[0].url).toBe("/api/v1/files/raw?name=a+b%26c.bin&row_id=r1&field_id=c1");
    expect(sent[0].body).toBe(file);
    expect(sent[0].headers["Content-Type"]).toBe("application/octet-stream");
    expect(progress).toEqual([0.5]);
  });

  it("waits Retry-After and sends again when the server answers upload_busy", async () => {
    const { api, uploadTiming } = await import("./api");
    const waits: number[] = [];
    uploadTiming.sleep = async (ms) => void waits.push(ms);
    const sent = fakeXhr([busy, busy, { status: 201, body: { id: "f2" } }]);
    const form = new FormData();
    expect(await api.upload("/files", form)).toEqual({ id: "f2" });
    expect(sent.map((s) => s.method)).toEqual(["POST", "POST", "POST"]);
    expect(waits).toEqual([7000, 7000]);
  });

  it("stops after 5 more tries, and does not retry another 429", async () => {
    const { api, uploadTiming, UploadBusy, ApiError } = await import("./api");
    uploadTiming.sleep = async () => undefined;
    let sent = fakeXhr(Array.from({ length: 6 }, () => busy));
    await expect(api.upload("/files", new FormData())).rejects.toBeInstanceOf(UploadBusy);
    expect(sent).toHaveLength(6);
    sent = fakeXhr([{ status: 429, body: { detail: "Too many requests" } }]);
    const e = await api.upload("/files", new FormData()).catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).not.toBeInstanceOf(UploadBusy);
    expect(sent).toHaveLength(1);
  });
});

describe("the workspace hint", () => {
  it("names the workspace that this tab shows", async () => {
    const { api, WORKSPACE_HEADER } = await import("./api");
    const { setShownWorkspace } = await import("./storage");
    const W = "0b6f3d1e-6a0f-4c47-9f7e-2d3c4b5a6978";
    const seen: Record<string, string>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(init.headers as Record<string, string>);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      setShownWorkspace(W);
      await api.get("/me");
      expect(seen[0][WORKSPACE_HEADER]).toBe(W);
    } finally {
      setShownWorkspace(null);
      vi.unstubAllGlobals();
    }
  });
});

describe("signedInHeaders", () => {
  it("names the tab and the shown workspace for every kind of request", async () => {
    const { signedInHeaders, WORKSPACE_HEADER, CLIENT_ID, setPublicLink } = await import("./api");
    const { setShownWorkspace } = await import("./storage");
    setShownWorkspace("11111111-2222-4333-8444-555555555555");
    expect(signedInHeaders()).toEqual({ "X-Client-Id": CLIENT_ID, [WORKSPACE_HEADER]: "11111111-2222-4333-8444-555555555555" });
    setPublicLink({ token: "t", access: null });
    expect(signedInHeaders()).toEqual({ "X-Client-Id": CLIENT_ID });
    setPublicLink(null);
    setShownWorkspace("not-an-id");
    expect(signedInHeaders()).toEqual({ "X-Client-Id": CLIENT_ID });
    setShownWorkspace(null);
  });
});
