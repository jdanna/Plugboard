// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Choice, SearchList } from "./editors";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root.unmount()); host.remove(); });

function mount(stale: boolean, onPick: (name: string) => void) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const list = ["Acme", "Beta"].map((n) => createElement(Choice, { key: n, active: false, onClick: () => onPick(n) }, n));
  act(() => root.render(createElement(SearchList, { q: "acme", setQ: () => {}, placeholder: "Search", stale }, list)));
  return host.querySelector("input")!;
}
const key = (input: HTMLInputElement, k: string) => act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });

describe("a search list's keys", () => {
  it("pick the highlighted choice with ↓ and Enter", () => {
    const onPick = vi.fn();
    const input = mount(false, onPick);
    key(input, "ArrowDown");
    key(input, "Enter");
    expect(onPick).toHaveBeenCalledWith("Acme");
  });

  it("pick nothing while the list is an earlier search's answer", () => {
    const onPick = vi.fn();
    const input = mount(true, onPick);
    key(input, "ArrowDown");
    key(input, "Enter");
    expect(onPick).not.toHaveBeenCalled();
  });
});
