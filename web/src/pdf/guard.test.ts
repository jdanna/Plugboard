// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ExportBoundary, useFirst } from "./guard";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
function mount(node: ReactNode) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host, { onCaughtError: () => {} });
  act(() => root.render(node));
}
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("export guards", () => {
  it("reports a render error once and draws nothing, instead of unmounting the page", () => {
    const onError = vi.fn();
    const Broken = () => { throw new Error("row 12 is gone"); };
    mount(createElement("main", null, "page", createElement(ExportBoundary, { onError }, createElement(Broken))));
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe("row 12 is gone");
    expect(host.textContent).toBe("page");
  });

  it("keeps the first table it was given while later ones arrive", () => {
    const seen: (string | undefined)[] = [];
    const Probe = ({ value }: { value?: string }) => { seen.push(useFirst(value)); return null; };
    mount(createElement(Probe, {}));
    act(() => root.render(createElement(Probe, { value: "first" })));
    act(() => root.render(createElement(Probe, { value: "refetched" })));
    expect(seen[0]).toBeUndefined();
    expect(seen.at(-1)).toBe("first");
    expect(seen).not.toContain("refetched");
  });
});
