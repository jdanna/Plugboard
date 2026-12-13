import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

describe("motion and focus rules", () => {
  it("stop animations and transitions for a person who asked for reduced motion, except the spinner", () => {
    const ui = css("ui.css");
    const block = ui.slice(ui.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
    expect(block).toMatch(/\*, \*::before, \*::after \{[^}]*animation-duration: 0\.01ms !important/);
    expect(block).toMatch(/transition-duration: 0\.01ms !important/);
    expect(block).toMatch(/\.spinner \{[^}]*animation-iteration-count: infinite !important/);
  });

  it("give a focused Kanban card an outline, not only a border tint", () => {
    expect(css("board.css")).toMatch(/\.kanban-card:focus-visible \{[^}]*outline: 2px solid/);
  });

  it("color hints and placeholders with the readable --hint token", () => {
    const ui = css("ui.css");
    expect(ui).toMatch(/\.hint \{[^}]*color: var\(--hint\)/);
    expect(ui).toMatch(/::placeholder \{ color: var\(--hint\)/);
    expect(css("tokens.css").match(/--hint:/g)?.length).toBe(2);
  });
});
