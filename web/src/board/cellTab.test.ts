// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Field, Row } from "../lib/types";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { SingleSelectEditor, TextEditor } = await import("../fields/editors");
const { BoardContext } = await import("./context");
const { activateFirst, gridTab, listCells, propListTab, tableRows } = await import("./cellTab");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  host.remove();
  document.body.innerHTML = "";
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const key = (el: Element, k: string, shiftKey = false) =>
  act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, shiftKey, bubbles: true, cancelable: true })); });

const name = { id: "n", name: "Name", type: "text", config: {} } as unknown as Field;
const status = {
  id: "s", name: "Status", type: "single_select",
  config: { options: [{ id: "a", label: "Todo", color: "grey" }, { id: "b", label: "Doing", color: "blue" }, { id: "c", label: "Done", color: "green" }] },
} as unknown as Field;
const row = { id: "r", title: "", values: {} } as unknown as Row;

/** A `.prop-list` as the New item dialog and the item panel have it: a name, then a status set to "Doing". */
function mountList(onStatus: (v: unknown) => void) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const cell = (child: ReactNode) => createElement("div", { className: "prop-value" }, createElement("div", { className: "cell" }, child));
  const ctx = { canEdit: true, members: [], rootBoard: { workspace_id: "w" }, openRow: () => {} };
  act(() => root!.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(BoardContext.Provider, { value: ctx as never },
    createElement("div", { className: "prop-list", onKeyDownCapture: propListTab },
      createElement("div", { className: "prop-name" }, "Name"),
      cell(createElement(TextEditor, { field: name, row, mode: "panel", value: "Hello", onChange: () => Promise.resolve() })),
      createElement("div", { className: "prop-name" }, "Status"),
      cell(createElement(SingleSelectEditor, { field: status, row, mode: "panel", value: "b", onChange: (v) => { onStatus(v); return Promise.resolve(); } })),
    )))));
  return host.querySelector<HTMLElement>(".prop-list")!;
}

const highlighted = () => document.querySelector("[data-highlight]")?.textContent;

describe("Tab between fields", () => {
  it("opens the name's text box, then the next field's list with the current choice highlighted, and Shift+Tab goes back", async () => {
    const list = mountList(() => {});
    act(() => { activateFirst(listCells(list)); });
    await settle();
    const input = list.querySelector<HTMLInputElement>("input.cell-input")!;
    expect(input).toBeTruthy();
    expect(document.activeElement).toBe(input);

    key(input, "Tab");
    await settle();
    const search = document.querySelector<HTMLInputElement>(".pop-frame input")!;
    expect(search).toBeTruthy();
    expect(document.activeElement).toBe(search);
    expect(highlighted()).toBe("Doing");
    key(search, "ArrowDown");
    expect(highlighted()).toBe("Done");

    key(search, "Tab", true);
    await settle();
    expect(document.activeElement).toBe(list.querySelector("input.cell-input"));
  });

  it("keeps a single select's value when Enter picks the highlighted current choice", async () => {
    const onStatus = vi.fn();
    const list = mountList(onStatus);
    act(() => { activateFirst(listCells(list).slice(1)); });
    await settle();
    const search = document.querySelector<HTMLInputElement>(".pop-frame input")!;
    expect(highlighted()).toBe("Doing");
    key(search, "Enter");
    await settle();
    expect(onStatus).not.toHaveBeenCalled();
  });
});

describe("Tab out of a single select's list", () => {
  /** The status list, open, with "Doing" chosen and highlighted. */
  async function openStatus(onStatus: (v: unknown) => void) {
    const list = mountList(onStatus);
    act(() => { activateFirst(listCells(list).slice(1)); });
    await settle();
    return { list, search: document.querySelector<HTMLInputElement>(".pop-frame input")! };
  }
  const type = (input: HTMLInputElement, text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("picks the choice that the arrow keys went to, and closes the list", async () => {
    const onStatus = vi.fn();
    const { search } = await openStatus(onStatus);
    key(search, "ArrowDown");
    expect(highlighted()).toBe("Done");
    key(search, "Tab");
    await settle();
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledWith("c");
    expect(document.querySelector(".pop-frame")).toBeNull();
  });

  it("picks it on Shift+Tab too, and goes to the field before", async () => {
    const onStatus = vi.fn();
    const { list, search } = await openStatus(onStatus);
    key(search, "ArrowUp");
    expect(highlighted()).toBe("Todo");
    key(search, "Tab", true);
    await settle();
    expect(onStatus).toHaveBeenCalledWith("a");
    expect(document.activeElement).toBe(list.querySelector("input.cell-input"));
  });

  it("changes nothing when no key chose a choice", async () => {
    const onStatus = vi.fn();
    const { search } = await openStatus(onStatus);
    key(search, "Tab");
    await settle();
    expect(onStatus).not.toHaveBeenCalled();
  });

  it("keeps the value when the arrow keys came back to the current choice", async () => {
    const onStatus = vi.fn();
    const { search } = await openStatus(onStatus);
    key(search, "ArrowDown");
    key(search, "ArrowUp");
    expect(highlighted()).toBe("Doing");
    key(search, "Tab");
    await settle();
    expect(onStatus).not.toHaveBeenCalled();
  });

  it("picks the one option that the typed text leaves", async () => {
    const onStatus = vi.fn();
    const { search } = await openStatus(onStatus);
    type(search, "tod");
    key(search, "Tab");
    await settle();
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledWith("a");
  });

  it("picks nothing when the typed text leaves several options", async () => {
    const onStatus = vi.fn();
    const { search } = await openStatus(onStatus);
    type(search, "do");
    expect(document.querySelectorAll(".pop-frame .option-main").length).toBe(3);
    key(search, "Tab");
    await settle();
    expect(onStatus).not.toHaveBeenCalled();

  });

  it("creates no option from typed text that names none", async () => {
    const onStatus = vi.fn();
    const { search } = await openStatus(onStatus);
    type(search, "Blocked");
    expect(document.querySelector(".pop-frame")!.textContent).toContain("Create");
    key(search, "Tab");
    await settle();
    expect(onStatus).not.toHaveBeenCalled();
  });

  it("does not pick a choice that the arrow keys went to before the text changed", async () => {
    const onStatus = vi.fn();
    const { search } = await openStatus(onStatus);
    key(search, "ArrowDown");
    type(search, "o");
    key(search, "Tab");
    await settle();
    expect(onStatus).not.toHaveBeenCalled();
  });

});

/** Two groups of a top-level table, the second with a subitem table under its row, and an add row under each group. */
function gridDom() {
  host = document.createElement("div");
  host.innerHTML = `
    <div class="group-list">
      <section class="group"><div class="grid"><div class="grid-frame">
        <div class="grid-row body" id="r1"><div class="cell handle"></div><div class="cell primary" data-field-id="n"><div tabindex="0" data-cell-edit="focus" id="r1n"></div></div><div class="cell" data-field-id="s"><div tabindex="0" data-cell-edit="focus" id="r1s"></div></div><div class="cell readonly" data-field-id="f"></div></div>
        <div class="grid-row body" id="r2"><div class="cell handle"></div><div class="cell primary" data-field-id="n"><div tabindex="0" data-cell-edit="focus" id="r2n"></div></div><div class="cell" data-field-id="s"><div tabindex="0" data-cell-edit="focus" id="r2s"></div></div><div class="cell readonly" data-field-id="f"></div></div>
      </div></div><div class="grid-row add-row"><div class="cell primary"><input id="add1"></div></div></section>
      <section class="group"><div class="grid"><div class="grid-frame">
        <div class="grid-row body" id="r3"><div class="cell primary" data-field-id="n"><div tabindex="0" data-cell-edit="focus" id="r3n"></div></div></div>
        <div class="subitems-wrap"><section class="group"><div class="grid"><div class="grid-frame">
          <div class="grid-row body" id="s1"><div class="cell primary" data-field-id="n"><div tabindex="0" data-cell-edit="focus" id="s1n"></div></div></div>
        </div></div></section></div>
      </div></div><div class="grid-row add-row"><div class="cell primary"><input id="add2"></div></div></section>
    </div>`;
  document.body.append(host);
}

function tab(from: string, shiftKey = false) {
  const target = document.getElementById(from)!;
  const e = {
    key: "Tab", shiftKey, altKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, nativeEvent: { isComposing: false },
    target, currentTarget: target.closest(".grid"), preventDefault: vi.fn(), stopPropagation: vi.fn(),
  };
  const handled = gridTab(e as never);
  return { handled, focused: document.activeElement?.id };
}

describe("a table's rows and Tab", () => {
  it("lists a top-level table's rows across its groups, and a subitem table's rows alone", () => {
    gridDom();
    expect(tableRows(document.getElementById("r1")!).map((r) => r.id)).toEqual(["r1", "r2", "r3"]);
    expect(tableRows(document.getElementById("s1")!).map((r) => r.id)).toEqual(["s1"]);
  });

  it("goes to the next editable cell, skips read-only ones, then the next row, then the group's add row", () => {
    gridDom();
    expect(tab("r1n")).toEqual({ handled: true, focused: "r1s" });
    expect(tab("r1s")).toEqual({ handled: true, focused: "r2n" });
    expect(tab("r2s")).toEqual({ handled: true, focused: "add1" });
    expect(tab("r2n", true)).toEqual({ handled: true, focused: "r1s" });
  });

  it("keeps its place from a cell whose text box is open (the box has replaced the cell's edit mark)", () => {
    gridDom();
    // Three editable cells in the row r1: the name, a text cell in edit (only its input is left), and one more.
    const row = document.getElementById("r1")!;
    const text = document.createElement("div");
    text.className = "cell";
    text.innerHTML = '<input id="r1t">';
    const last = document.createElement("div");
    last.className = "cell";
    last.innerHTML = '<div tabindex="0" data-cell-edit="focus" id="r1z"></div>';
    row.querySelector('[data-field-id="s"]')!.after(text, last);
    expect(tab("r1t")).toEqual({ handled: true, focused: "r1z" });
    expect(tab("r1t", true)).toEqual({ handled: true, focused: "r1s" });
  });
});
