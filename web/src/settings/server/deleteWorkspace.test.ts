// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DeleteWorkspaceDialog, nameMatches } from "./DeleteWorkspace";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); root = null; host?.remove(); document.body.innerHTML = ""; });

const button = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Delete workspace forever")!;
function type(text: string) {
  const input = document.querySelector("input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("nameMatches", () => {
  it("needs the same name, case included", () => {
    expect(nameMatches("Production", "Production")).toBe(true);
    expect(nameMatches("  Production ", "Production")).toBe(true);
    expect(nameMatches("My  team", "My team")).toBe(true);
    expect(nameMatches("production", "Production")).toBe(false);
    expect(nameMatches("Prod", "Production")).toBe(false);
    expect(nameMatches("", "")).toBe(false);
  });
});

describe("the delete workspace dialog", () => {
  it("keeps the delete button off until the typed name matches", async () => {
    const onDelete = vi.fn(() => Promise.resolve());
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(createElement(DeleteWorkspaceDialog, { workspace: { name: "Production", board_count: 40 }, onClose: () => {}, onDelete })));
    expect(document.body.textContent).toContain("40 boards");
    expect(button().disabled).toBe(true);
    act(() => button().click());
    expect(onDelete).not.toHaveBeenCalled();
    type("Sandbox");
    expect(button().disabled).toBe(true);
    type("Production");
    expect(button().disabled).toBe(false);
    await act(async () => button().click());
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});
