// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Me } from "../../lib/types";

vi.mock("../../edition", () => ({ noteResponse: () => {} }));
vi.mock("../../lib/twoStep", async (orig) => ({
  ...(await orig<typeof import("../../lib/twoStep")>()),
  startTotp: vi.fn(async () => ({ totpURI: "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP", backupCodes: ["aaaa-bbbb", "cccc-dddd"] })),
  verifyTotp: vi.fn(async () => ({})),
}));

const { TwoStepCard } = await import("./TwoStep");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root.unmount()); host.remove(); });

const me = (on: boolean) => ({ user: { email: "a@b.c" }, two_factor: on }) as unknown as Me;
function type(input: HTMLInputElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

describe("TwoStepCard", () => {
  it("keeps the backup codes on screen after /me says that two-step verification is on", async () => {
    const qc = new QueryClient();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const render = (on: boolean) => act(() => root.render(createElement(QueryClientProvider, { client: qc },
      createElement(TwoStepCard, { me: me(on), hasPassword: true }))));
    render(false);
    act(() => button("Set up an authenticator app").click());
    type(host.querySelector("input[type=password]")!, "secret-pass");
    act(() => host.querySelector("form")!.requestSubmit());
    await flush();
    type(host.querySelector("input[autocomplete=one-time-code]")!, "123456");
    act(() => host.querySelector("form")!.requestSubmit());
    await flush();
    // The new /me arrives: two-step verification is on.
    render(true);
    expect(host.textContent).toContain("aaaa-bbbb");
    expect(host.textContent).toContain("cccc-dddd");
    act(() => button("I saved my backup codes").click());
    expect(host.textContent).not.toContain("aaaa-bbbb");
    expect(host.textContent).toContain("On.");
  });
});
