// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_SAVED, useValueAutosave } from "./autosave";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

type Auto = ReturnType<typeof useValueAutosave>;
let auto: Auto;
let shown: string[] = [];
const onSave = vi.fn();
let root: ReturnType<typeof createRoot> | null = null;

function Probe({ value, tooLarge }: { value: string; tooLarge?: (t: string) => string | null }) {
  auto = useValueAutosave({ value, onSave, tooLarge, show: (b) => { shown.push(b); return b; } });
  return null;
}
function render(value: string, tooLarge?: (t: string) => string | null) {
  root ??= createRoot(document.createElement("div"));
  act(() => root!.render(createElement(Probe, { value, tooLarge })));
}
const unmount = () => { act(() => root?.unmount()); root = null; };
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const type = async (text: string) => {
  act(() => auto.onChange(text));
  act(() => { vi.advanceTimersByTime(700); });
  await flush();
};

beforeEach(() => { vi.useFakeTimers(); onSave.mockReset(); onSave.mockResolvedValue({}); shown = []; });
afterEach(() => { unmount(); vi.useRealTimers(); });

describe("long text autosave", () => {
  it("save once typing pauses, without trailing space, and an empty text as null", async () => {
    render("old");
    act(() => auto.onChange("new  \n"));
    act(() => { vi.advanceTimersByTime(699); });
    expect(onSave).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    await flush();
    expect(onSave).toHaveBeenLastCalledWith("new");
    expect(auto.state).toBe("saved");
    await type("  ");
    expect(onSave).toHaveBeenLastCalledWith(null);
  });

  it("treat NOT_SAVED as a failed save and try again", async () => {
    onSave.mockResolvedValueOnce(NOT_SAVED);
    render("old");
    await type("new");
    expect(auto.state).toBe("error");
    act(() => { vi.advanceTimersByTime(5_000); });
    await flush();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(auto.state).toBe("saved");
  });

  it("send nothing when the text is too large, and say why", async () => {
    render("old", (t) => (t.length > 5 ? "Too long." : null));
    await type("far too long");
    expect(onSave).not.toHaveBeenCalled();
    expect(auto.refused).toBe("Too long.");
  });

  it("send what is unsaved when the editor closes", async () => {
    render("old");
    act(() => auto.onChange("new"));
    unmount();
    await flush();
    expect(onSave).toHaveBeenCalledWith("new");
  });

  it("take its own saved text in the cell as no change, and load a change by someone else", async () => {
    render("old");
    await type("mine");
    render("mine");
    expect(shown).toEqual([]);
    render("theirs");
    expect(shown).toEqual(["theirs"]);
    expect(auto.state).toBe("saved");
  });

  it("keep the typed text when the value it opened on never changes (a draft of the quick editor)", async () => {
    render("draft");
    await type("draft and more");
    await type("draft and more, again");
    expect(shown).toEqual([]);
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("ask when someone else changes the cell during unsaved edits, then keep the chosen text", async () => {
    render("old");
    act(() => auto.onChange("mine"));
    render("theirs");
    expect(auto.state).toBe("conflict");
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(onSave).not.toHaveBeenCalled();
    act(() => auto.keepMine());
    act(() => { vi.advanceTimersByTime(700); });
    await flush();
    expect(onSave).toHaveBeenLastCalledWith("mine");

    render("theirs again");
    act(() => auto.onChange("mine again"));
    render("theirs, third");
    act(() => auto.loadTheirs());
    expect(shown.at(-1)).toBe("theirs, third");
    expect(auto.state).toBe("saved");
  });
});
