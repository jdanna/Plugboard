// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Field, Row } from "../lib/types";
import type { GanttColumns, GanttItem } from "./ganttLayout";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { api } = await import("../lib/api");
const { ToastProvider } = await import("../components/ui/toast");
const { Gantt } = await import("./Gantt");
const { dayValue } = await import("../fields/dates");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

describe("an unscheduled item of a Gantt chart", () => {
  it("gets today from its Schedule from today button", async () => {
    const patch = vi.spyOn(api, "patch").mockResolvedValue({} as never);
    const when = { id: "when", name: "When", type: "date", config: {} } as unknown as Field;
    const columns: GanttColumns = { start: when, end: null, depends: null, milestone: null, color: null };
    const item = { row: { id: "r1", title: "Plan", values: {} } as unknown as Row, rowId: "r1", boardId: "b", title: "Plan", span: null, columns,
      after: [], milestone: false, color: null, source: "Board", canEdit: true, movable: true } as GanttItem;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ToastProvider, null,
      createElement(Gantt, { sections: [{ id: "s", name: "S", color: null, items: [item] }], scale: "week", onScale: () => {}, shift: "none",
        openRow: () => {}, collapsed: [], onCollapsed: () => {} } as never)))));
    // "Not scheduled" starts closed: open it.
    const head = [...host.querySelectorAll<HTMLButtonElement>("button.gantt-name")].find((b) => b.getAttribute("aria-expanded") === "false")!;
    act(() => head.click());
    const btn = host.querySelector<HTMLButtonElement>('button[aria-label="Schedule Plan from today"]')!;
    expect(btn).toBeTruthy();
    await act(async () => { btn.click(); await Promise.resolve(); });
    expect(patch).toHaveBeenCalledWith("/rows/r1", expect.objectContaining({ values: { when: dayValue(new Date()) } }));
  });
});
