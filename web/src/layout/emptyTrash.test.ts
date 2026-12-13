// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "../components/ui/confirm";

const del = vi.fn(async (_path: string) => ({ boards: 1, notebooks: 0, panes: 0, items: 3, more: false }));
vi.mock("../lib/api", () => ({ api: { del: (path: string) => del(path) } }));
vi.mock("../lib/hooks", () => ({
  useApiAction: () => async <T,>(fn: () => Promise<T>) => fn(),
}));

const { emptiedText, useEmptyTrash } = await import("./emptyTrash");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); root = null; host?.remove(); document.body.innerHTML = ""; del.mockClear(); del.mockReset(); del.mockImplementation(async () => ({ boards: 1, notebooks: 0, panes: 0, items: 3, more: false })); });

const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

function mount(grab: (f: ReturnType<typeof useEmptyTrash>) => void) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const Grab = () => { grab(useEmptyTrash()); return null; };
  act(() => root!.render(createElement(ConfirmProvider, null, createElement(Grab) as ReactNode)));
}

describe("emptiedText", () => {
  it("names what went", () => {
    expect(emptiedText({ boards: 2, notebooks: 1, panes: 0, items: 14, more: false })).toBe("Deleted 2 boards, 1 notebook and 14 items and subitems for good.");
    expect(emptiedText({ boards: 0, notebooks: 0, panes: 1, items: 0, more: false })).toBe("Deleted 1 pane for good.");
    expect(emptiedText({ boards: 0, notebooks: 0, panes: 0, items: 0, more: false })).toBe("The trash was already empty.");
    expect(emptiedText({ boards: 1, notebooks: 0, panes: 0, items: 0, more: true })).toBe("Deleted 1 board for good. The trash still holds more: empty it again.");
  });
});

describe("useEmptyTrash", () => {
  it("asks in a danger dialog first and sends nothing when the person cancels", async () => {
    let empty!: ReturnType<typeof useEmptyTrash>;
    mount((f) => { empty = f; });
    let done!: Promise<unknown>;
    act(() => { done = empty({ id: "w1", name: "Main" }); });
    await flush();
    expect(document.body.textContent).toContain("Empty the trash of “Main”?");
    expect(button("Empty trash").className).toContain("danger");
    act(() => button("Cancel").click());
    await expect(done).resolves.toBeUndefined();
    expect(del).not.toHaveBeenCalled();
  });

  it("empties the trash after the confirmation", async () => {
    let empty!: ReturnType<typeof useEmptyTrash>;
    mount((f) => { empty = f; });
    let done!: Promise<unknown>;
    act(() => { done = empty({ id: "w1", name: "Main" }); });
    await flush();
    act(() => button("Empty trash").click());
    await expect(done).resolves.toEqual({ boards: 1, notebooks: 0, panes: 0, items: 3, more: false });
    expect(del).toHaveBeenCalledWith("/workspaces/w1/trash");
  });

  it("calls again while the server answers more, and adds up the counts", async () => {
    del.mockResolvedValueOnce({ boards: 50, notebooks: 0, panes: 0, items: 0, more: true })
      .mockResolvedValueOnce({ boards: 2, notebooks: 1, panes: 0, items: 10, more: false });
    let empty!: ReturnType<typeof useEmptyTrash>;
    mount((f) => { empty = f; });
    let done!: Promise<unknown>;
    act(() => { done = empty({ id: "w1", name: "Main" }); });
    await flush();
    act(() => button("Empty trash").click());
    await expect(done).resolves.toEqual({ boards: 52, notebooks: 1, panes: 0, items: 10, more: false });
    expect(del).toHaveBeenCalledTimes(2);
  });
});
