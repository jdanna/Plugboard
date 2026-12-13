// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

let answer: () => Promise<unknown> = async () => ({});
const del = vi.fn(() => new Promise(() => {}));
vi.mock("../../edition", () => ({ noteResponse: () => {} }));
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api: { get: () => answer(), del: () => del(), post: vi.fn() },
}));
const { LinkedAccounts } = await import("./LinkedAccounts");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root.unmount()); host.remove(); });

async function mount() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => root.render(createElement(QueryClientProvider, { client: qc }, createElement(LinkedAccounts))));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

describe("LinkedAccounts", () => {
  it("shows why the read failed, with Retry", async () => {
    answer = async () => { throw new Error("Service unavailable"); };
    await mount();
    expect(host.textContent).toContain("Service unavailable");
    expect(host.textContent).toContain("Retry");
  });

  it("takes no second click on Unlink while the first runs", async () => {
    answer = async () => ({ github: { linked: true, can_link: false, source: "link", login: "octo", external_id: "1" } });
    await mount();
    const unlink = [...host.querySelectorAll("button")].find((b) => b.textContent === "Unlink")!;
    act(() => unlink.click());
    expect(unlink.disabled).toBe(true);
    act(() => unlink.click());
    expect(del).toHaveBeenCalledTimes(1);
  });
});
