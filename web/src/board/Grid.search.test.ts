// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { Tooltip } from "radix-ui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Board, Row } from "../lib/types";
import { BoardContext, type BoardCtx } from "./context";
import { BoardGrid } from "./Grid";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const primary = { id: "name", name: "Name", type: "text", config: {}, is_primary: true, position: 0, width: 240, fit_width: false,
  summary: { ops: ["count", "empty"], default: "count", numeric: null } };
const group = (id: string, position: number) => ({ id, name: `Group ${id}`, color: "blue", position });
const board = {
  id: "b1", name: "Board", kind: "board", color: "teal", fields: [primary], groups: [group("a", 1), group("b", 2), group("c", 3)],
  views: [], presets: [], subitems_board: null, linked_boards: [],
} as unknown as Board;
const row = (id: string, group_id: string, position: number) =>
  ({ id, board_id: "b1", group_id, position, number: position, title: id, values: { name: id }, subitem_count: 0 }) as unknown as Row;
const all = [row("r1", "a", 1), row("r2", "a", 2), row("r3", "c", 1)];

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot> | null = null;

function render(props: { rows: Row[]; search?: string; canEdit?: boolean; visibleGroupIds?: string[] | null }) {
  const ctx: BoardCtx = { board, rootBoard: board, workspaceId: "w1", members: [], canEdit: props.canEdit ?? true, openRow: () => {} };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  const tree = createElement(MemoryRouter, null, createElement(Tooltip.Provider, null,
    createElement(QueryClientProvider, { client: qc },
      createElement(BoardContext.Provider, { value: ctx },
        createElement("div", { className: "board-body" },
          createElement(BoardGrid, { board, rows: props.rows, search: props.search, visibleGroupIds: props.visibleGroupIds ?? null }))))));
  if (!root) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  act(() => root!.render(tree));
}

const shownGroups = () => Array.from(host.querySelectorAll<HTMLElement>(".group-list > section[data-group-id]")).map((s) => s.dataset.groupId);
const note = () => host.querySelector(".search-empty")?.textContent ?? null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
});

describe("a table during a search", () => {
  it("shows every group, empty ones too, without a search", () => {
    render({ rows: all });
    expect(shownGroups()).toEqual(["a", "b", "c"]);
    expect(host.querySelector(".add-group")).not.toBeNull();
    expect(host.querySelectorAll(".group-grip").length).toBe(3);
    expect(note()).toBeNull();
  });

  it("hides the groups without a matching item", () => {
    render({ rows: [all[2]], search: "r3" });
    expect(shownGroups()).toEqual(["c"]);
    expect(note()).toBeNull();
  });

  it("does not let groups move or new groups start while it hides some", () => {
    render({ rows: all, search: "r" });
    expect(shownGroups()).toEqual(["a", "c"]);
    expect(host.querySelectorAll(".group-grip").length).toBe(0);
    expect(host.querySelector(".add-group")).toBeNull();
  });

  it("shows every group again when the search is cleared", () => {
    render({ rows: [all[0]], search: "r1" });
    expect(shownGroups()).toEqual(["a"]);
    render({ rows: all, search: "" });
    expect(shownGroups()).toEqual(["a", "b", "c"]);
    expect(host.querySelector(".add-group")).not.toBeNull();
  });

  it("says so when the search matches no item", () => {
    render({ rows: [], search: "nothing here" });
    expect(shownGroups()).toEqual([]);
    expect(note()).toBe("No items match “nothing here”.");
  });

  it("keeps the empty groups of a board without items when no search is active", () => {
    render({ rows: [] });
    expect(shownGroups()).toEqual(["a", "b", "c"]);
    expect(note()).toBeNull();
  });

  it("applies after a group filter: only the filter's groups with a match show", () => {
    render({ rows: all, search: "r", visibleGroupIds: ["b", "c"] });
    expect(shownGroups()).toEqual(["c"]);
  });
});
