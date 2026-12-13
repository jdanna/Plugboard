// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isEnter } from "../../lib/util";
import { ConfirmProvider, useConfirm } from "./confirm";
import { Modal } from "./primitives";
import { PromptProvider, usePrompt } from "./prompt";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ""; });

function mount(provider: (p: { children: ReactNode }) => ReactNode, grab: () => void) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const Grab = () => { grab(); return null; };
  act(() => root.render(createElement(provider, null, createElement(Grab))));
}
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

describe("useConfirm", () => {
  it("answers an open question 'no' when a second question replaces it", async () => {
    let ask!: ReturnType<typeof useConfirm>;
    mount(ConfirmProvider, () => { ask = useConfirm(); });
    let first: Promise<boolean>, second: Promise<boolean>;
    act(() => { first = ask({ title: "One?" }); });
    act(() => { second = ask({ title: "Two?" }); });
    await expect(first!).resolves.toBe(false);
    act(() => button("Confirm").click());
    await expect(second!).resolves.toBe(true);
  });

  it("focuses Cancel for a dangerous action and the action otherwise", async () => {
    let ask!: ReturnType<typeof useConfirm>;
    mount(ConfirmProvider, () => { ask = useConfirm(); });
    act(() => { void ask({ title: "Delete?", confirm: "Delete", danger: true }); });
    await flush();
    expect(document.activeElement?.textContent).toBe("Cancel");
    act(() => button("Cancel").click());
    await flush();
    act(() => { void ask({ title: "Go?", confirm: "Go" }); });
    await flush();
    expect(document.activeElement?.textContent).toBe("Go");
  });

  it("keeps the title while the dialog closes", async () => {
    let ask!: ReturnType<typeof useConfirm>;
    mount(ConfirmProvider, () => { ask = useConfirm(); });
    act(() => { void ask({ title: "Keep me" }); });
    act(() => button("Cancel").click());
    // The closed dialog may still be in the DOM for its animation: its title must not be empty then.
    const title = document.querySelector(".dialog-title");
    if (title) expect(title.textContent).toBe("Keep me");
  });
});

describe("usePrompt", () => {
  it("masks a secret and keeps Save off below the minimum length", async () => {
    let ask!: ReturnType<typeof usePrompt>;
    mount(PromptProvider, () => { ask = usePrompt(); });
    let answer: Promise<string | null>;
    act(() => { answer = ask({ title: "Password", secret: true, minLength: 8, confirm: "Set" }); });
    const input = document.querySelector<HTMLInputElement>(".dialog input")!;
    expect(input.type).toBe("password");
    const set = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    set("short");
    expect(button("Set").disabled).toBe(true);
    set("long enough");
    expect(button("Set").disabled).toBe(false);
    act(() => button("Set").click());
    await expect(answer!).resolves.toBe("long enough");
  });
});

describe("isEnter", () => {
  it("ignores the Enter that confirms an input method's composition", () => {
    expect(isEnter({ key: "Enter" })).toBe(true);
    expect(isEnter({ key: "Enter", nativeEvent: { isComposing: true } })).toBe(false);
    expect(isEnter({ key: "Enter", keyCode: 229 })).toBe(false);
    expect(isEnter({ key: "Enter", isComposing: true })).toBe(false);
    expect(isEnter({ key: "a" })).toBe(false);
  });
});

describe("Modal keepOpen", () => {
  const escape = () => act(() => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  it("does not close on Escape when it shows a secret once", () => {
    const onOpenChange = vi.fn();
    mount(({ children }) => createElement("div", null, children, createElement(Modal, { open: true, onOpenChange, title: "Secret", keepOpen: true })), () => {});
    escape();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
  it("closes on Escape otherwise", () => {
    const onOpenChange = vi.fn();
    mount(({ children }) => createElement("div", null, children, createElement(Modal, { open: true, onOpenChange, title: "Plain" })), () => {});
    escape();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
