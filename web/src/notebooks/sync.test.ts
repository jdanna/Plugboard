// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Notebook } from "../lib/types";

const patch = vi.fn();
vi.mock("../lib/api", async (orig) => {
  const real = await orig<typeof import("../lib/api")>();
  return { ...real, api: { patch: (...a: unknown[]) => patch(...a) } };
});
let me: { user: { id: string } } | undefined = { user: { id: "u1" } };
vi.mock("../lib/hooks", () => ({
  useMe: () => ({ data: me }),
  useMembers: () => ({ data: [] }),
  useNotebookRefs: () => ({ data: undefined }),
}));

const { useNotebookSync, RETRY_DELAYS } = await import("./sync");
const stash = await import("../lib/notebookStash");
const K = { user: "u1", workspace: "w", notebook: "nb1" };
const readUnsaved = (_id: string) => stash.readUnsaved(K);
const { ApiError } = await import("../lib/api");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const NB = { id: "nb1", workspace_id: "w", version: 1, body: "old", refs: {}, updated_at: new Date().toISOString() } as unknown as Notebook;
type Sync = ReturnType<typeof useNotebookSync>;

let sync: Sync;
let root: ReturnType<typeof createRoot> | null = null;
function Probe({ notebook }: { notebook: Notebook }) {
  sync = useNotebookSync(notebook, (b) => b);
  return null;
}
function mount(notebook: Notebook = NB) {
  const qc = new QueryClient();
  root = createRoot(document.createElement("div"));
  act(() => root!.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe, { notebook }))));
}
const unmount = () => { act(() => root?.unmount()); root = null; };

/** A PATCH answer that the test settles. */
function deferred() {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => { vi.useFakeTimers(); patch.mockReset(); sessionStorage.clear(); me = { user: { id: "u1" } }; });
afterEach(() => { unmount(); vi.useRealTimers(); });

describe("notebook saves", () => {
  it("send the text typed during a save when the view closes before the save ends", async () => {
    const first = deferred();
    patch.mockImplementationOnce(() => first.promise).mockImplementation((_p, b: { body: string }) => Promise.resolve({ ...NB, version: 3, body: b.body }));
    mount();
    act(() => sync.onChange("old and new"));
    act(() => { vi.advanceTimersByTime(700); });
    expect(patch).toHaveBeenCalledTimes(1);
    act(() => sync.onChange("old and new, and more"));
    unmount();
    await act(async () => { first.resolve({ ...NB, version: 2, body: "old and new" }); });
    await flush();
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch.mock.calls[1][1]).toEqual({ body: "old and new, and more", version: 2 });
    expect(readUnsaved("nb1")).toBeNull();
  });

  it("keep the text in the tab when the view closes during a conflict, and offer it at the next open", async () => {
    patch.mockRejectedValueOnce(new ApiError(409, "conflict"));
    mount();
    act(() => sync.onChange("mine"));
    act(() => { vi.advanceTimersByTime(700); });
    await flush();
    expect(sync.state).toBe("conflict");
    unmount();
    expect(patch).toHaveBeenCalledTimes(1);
    expect(readUnsaved("nb1")?.body).toBe("mine");

    patch.mockImplementation((_p, b: { body: string }) => Promise.resolve({ ...NB, version: 5, body: b.body }));
    mount({ ...NB, version: 4, body: "theirs" });
    expect(sync.unsaved?.body).toBe("mine");
    act(() => sync.restoreUnsaved());
    expect(readUnsaved("nb1")).toBeNull();
    act(() => { vi.advanceTimersByTime(700); });
    await flush();
    expect(patch.mock.calls.at(-1)?.[1]).toEqual({ body: "mine", version: 4 });
  });

  it("offer nothing when the kept text is the server's text", () => {
    stash.writeUnsaved(K, "old");
    mount();
    expect(sync.unsaved).toBeNull();
    expect(readUnsaved("nb1")).toBeNull();
  });

  it("try a failed save again by themselves", async () => {
    patch.mockRejectedValueOnce(new ApiError(500, "down")).mockImplementation((_p, b: { body: string }) => Promise.resolve({ ...NB, version: 2, body: b.body }));
    mount();
    act(() => sync.onChange("new"));
    act(() => { vi.advanceTimersByTime(700); });
    await flush();
    expect(sync.state).toBe("error");
    act(() => { vi.advanceTimersByTime(RETRY_DELAYS[0] - 1); });
    expect(patch).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(1); });
    await flush();
    expect(patch).toHaveBeenCalledTimes(2);
    expect(sync.state).toBe("saved");
  });

  it("do not try again by themselves after a refusal that a retry cannot change", async () => {
    patch.mockRejectedValueOnce(new ApiError(403, "Forbidden")).mockImplementation((_p, b: { body: string }) => Promise.resolve({ ...NB, version: 2, body: b.body }));
    mount();
    act(() => sync.onChange("new"));
    act(() => { vi.advanceTimersByTime(700); });
    await flush();
    expect(sync.state).toBe("error");
    expect(sync.status).toMatch(/^Couldn't save: /);
    act(() => { vi.advanceTimersByTime(RETRY_DELAYS[2] * 3); });
    expect(patch).toHaveBeenCalledTimes(1);
    act(() => sync.retry());
    await flush();
    expect(patch).toHaveBeenCalledTimes(2);
    expect(sync.state).toBe("saved");
  });

  it("try again by themselves after a rate limit", async () => {
    patch.mockRejectedValueOnce(new ApiError(429, "slow down")).mockImplementation((_p, b: { body: string }) => Promise.resolve({ ...NB, version: 2, body: b.body }));
    mount();
    act(() => sync.onChange("new"));
    act(() => { vi.advanceTimersByTime(700); });
    await flush();
    act(() => { vi.advanceTimersByTime(RETRY_DELAYS[0]); });
    await flush();
    expect(patch).toHaveBeenCalledTimes(2);
  });
});

describe("text kept in the tab", () => {
  it("is offered only to the person who wrote it", () => {
    stash.writeUnsaved(K, "secret draft");
    me = { user: { id: "u2" } };
    mount();
    expect(sync.unsaved).toBeNull();
    unmount();
    me = { user: { id: "u1" } };
    mount();
    expect(sync.unsaved?.body).toBe("secret draft");
  });

  it("is kept for no one while the person is not known", () => {
    me = undefined;
    stash.writeUnsaved({ ...K, user: null }, "x");
    expect(sessionStorage.length).toBe(0);
  });

  it("is not offered after 24 hours", () => {
    stash.writeUnsaved(K, "old draft", new Date(Date.now() - stash.STASH_MAX_AGE - 1000));
    expect(stash.readUnsaved(K)).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it("is removed for everyone at sign-out", () => {
    stash.writeUnsaved(K, "a");
    stash.writeUnsaved({ ...K, user: "u2", notebook: "nb2" }, "b");
    sessionStorage.setItem("plugboard:other", "stays");
    stash.clearUnsaved();
    expect(stash.readUnsaved(K)).toBeNull();
    expect(sessionStorage.getItem("plugboard:other")).toBe("stays");
    expect(sessionStorage.length).toBe(1);
  });
});
