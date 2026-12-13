// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Field, Row } from "../lib/types";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { ConnectionEditor, FileEditor } = await import("./editors");
const { BoardContext } = await import("../board/context");
const { api } = await import("../lib/api");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root.unmount()); host.remove(); });

async function openCell(el: ReturnType<typeof createElement>) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(QueryClientProvider, { client: new QueryClient() }, el)));
  const trigger = host.querySelector(".cell-content") as HTMLElement;
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); await new Promise((r) => setTimeout(r, 20)); });
  await act(async () => { (host.querySelector(".cell-content") as HTMLElement).click(); await new Promise((r) => setTimeout(r, 20)); });
}

describe("a connection cell's picker", () => {
  it("opens a linked item with a button of its own", async () => {
    vi.spyOn(api, "get").mockResolvedValue([]);
    const openRow = vi.fn();
    const field = { id: "f", name: "Links", type: "connection", config: {} } as unknown as Field;
    await openCell(createElement(BoardContext.Provider, { value: { openRow } as never },
      createElement(ConnectionEditor, { field, value: [{ id: "r2", title: "Other" }], row: { id: "r", values: {} } as unknown as Row, mode: "grid", onChange: () => Promise.resolve() })));
    const open = document.querySelector<HTMLButtonElement>('button[aria-label="Open Other"]')!;
    expect(open).toBeTruthy();
    act(() => open.click());
    expect(openRow).toHaveBeenCalledWith("r2");
  });
});

describe("the file cell's drop zone", () => {
  it("is a control that Enter and Space open", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const field = { id: "f", name: "Files", type: "file", config: {} } as unknown as Field;
    const qc = new QueryClient();
    act(() => root.render(createElement(QueryClientProvider, { client: qc },
      createElement(FileEditor, { field, value: [], row: { id: "r", values: {} } as unknown as Row, mode: "grid", onChange: () => Promise.resolve() }))));
    const trigger = host.querySelector(".cell-content") as HTMLElement;
    await act(async () => { trigger.focus(); trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); await new Promise((r) => setTimeout(r, 20)); });
    const armed = host.querySelector(".cell-content") as HTMLElement;
    await act(async () => { armed.click(); await new Promise((r) => setTimeout(r, 20)); });
    const zone = document.querySelector<HTMLElement>(".drop-zone")!;
    expect(zone.getAttribute("role")).toBe("button");
    expect(zone.tabIndex).toBe(0);
    expect(zone.getAttribute("aria-label")).toBe("Upload files to Files");
    const input = zone.querySelector("input")!;
    const pick = vi.spyOn(input, "click").mockImplementation(() => {});
    act(() => { zone.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    act(() => { zone.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); });
    expect(pick).toHaveBeenCalledTimes(2);
  });
});
