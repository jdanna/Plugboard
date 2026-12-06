// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Field, Row } from "../lib/types";
import { NumberEditor, TextEditor } from "./editors";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const field = (type: string, config: Record<string, unknown> = {}) => ({ id: "f", name: "Name", type, config }) as unknown as Field;
const row = { id: "r", values: {} } as unknown as Row;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot> | null;
function mount(editor: typeof TextEditor, f: Field, value: unknown, onChange: (v: unknown) => Promise<unknown>) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(createElement(editor, { field: f, value, row, mode: "grid", onChange })));
}
const unmount = () => { act(() => root?.unmount()); root = null; };
afterEach(() => { unmount(); host.remove(); });

/** Open the cell's editor and type `text` into it, as React sees typing. */
function type(text: string) {
  act(() => (host.querySelector(".cell-content") as HTMLElement).click());
  const input = host.querySelector("input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}
const key = (input: HTMLInputElement, k: string) => act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });

describe("a cell's draft when the cell unmounts", () => {
  it("is saved (a row scrolled out of the rendered range)", () => {
    const onChange = vi.fn(() => Promise.resolve());
    mount(TextEditor, field("text"), "old", onChange);
    type("new name");
    unmount();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("new name");
  });

  it("is not saved when unchanged", () => {
    const onChange = vi.fn(() => Promise.resolve());
    mount(TextEditor, field("text"), "old", onChange);
    type("old");
    unmount();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("is not saved after Escape", () => {
    const onChange = vi.fn(() => Promise.resolve());
    mount(TextEditor, field("text"), "old", onChange);
    key(type("new name"), "Escape");
    unmount();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("is saved once when Enter saved it first", () => {
    const onChange = vi.fn(() => Promise.resolve());
    mount(TextEditor, field("text"), "old", onChange);
    key(type("new name"), "Enter");
    unmount();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("does not reject when the save fails (the writer shows the failure)", async () => {
    const onChange = vi.fn(() => Promise.reject(new Error("refused")));
    mount(TextEditor, field("text"), "old", onChange);
    key(type("new name"), "Enter");
    await Promise.resolve();
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe("a number cell", () => {
  it("sends a JSON number read in the browser's locale", () => {
    const onChange = vi.fn(() => Promise.resolve());
    mount(NumberEditor, field("number", { prefix: "$" }), 2, onChange);
    key(type("$1,234.5"), "Enter");
    expect(onChange).toHaveBeenCalledWith(1234.5);
  });

  it("keeps text that is not a number in the box and marks it, and never sends it", () => {
    const onChange = vi.fn(() => Promise.resolve());
    mount(NumberEditor, field("number"), 2, onChange);
    const input = type("abc");
    key(input, "Enter");
    expect(host.querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
    unmount();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("does not save a number that did not change", () => {
    const onChange = vi.fn(() => Promise.resolve());
    mount(NumberEditor, field("number"), 1.5, onChange);
    key(type("1.50"), "Enter");
    expect(onChange).not.toHaveBeenCalled();
  });
});
