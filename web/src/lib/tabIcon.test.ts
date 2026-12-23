// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { setTabIcon } from "./tabIcon";

const icons = () => [...document.head.querySelectorAll<HTMLLinkElement>("link[rel~='icon']")].map((l) => l.getAttribute("href"));

describe("setTabIcon", () => {
  beforeEach(() => {
    document.head.innerHTML = `<meta charset="UTF-8"><link rel="icon" href="/favicon.ico" sizes="32x32">`
      + `<link rel="icon" type="image/svg+xml" href="/plugboard.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png">`
      + `<title>Plugboard</title>`;
  });

  it("replaces every icon link with the one picture and keeps the touch icon", () => {
    setTabIcon("/api/v1/files/pic");
    expect(icons()).toEqual(["/api/v1/files/pic"]);
    expect(document.head.querySelector("link[rel='apple-touch-icon']")).not.toBeNull();
  });

  it("puts the original links back in their place", () => {
    const original = document.head.innerHTML;
    setTabIcon("/api/v1/files/pic")();
    expect(document.head.innerHTML).toBe(original);
  });

  it("restores nested swaps in reverse order", () => {
    const original = document.head.innerHTML;
    const outer = setTabIcon("/a");
    const inner = setTabIcon("/b");
    expect(icons()).toEqual(["/b"]);
    inner();
    expect(icons()).toEqual(["/a"]);
    outer();
    expect(document.head.innerHTML).toBe(original);
  });
});
