// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Field, Row } from "../lib/types";
import { TextEditor } from "./editors";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("a text cell and an input method", () => {
  it("does not save on the Enter that confirms a composition, and saves on the next Enter", () => {
    const onChange = vi.fn(() => Promise.resolve());
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const field = { id: "f", name: "Name", type: "text", config: {} } as unknown as Field;
    act(() => root.render(createElement(TextEditor, { field, value: "", row: { id: "r", values: {} } as unknown as Row, mode: "grid", onChange })));
    act(() => (host.querySelector(".cell-content") as HTMLElement).click());
    const input = host.querySelector("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "にほん");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })); });
    expect(onChange).not.toHaveBeenCalled();
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onChange).toHaveBeenCalledWith("にほん");
  });
});
