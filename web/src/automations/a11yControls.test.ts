// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Board, Field } from "../lib/types";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { api } = await import("../lib/api");
const { TokenInput } = await import("./TokenInput");
const { FlowCanvas } = await import("./FlowCanvas");
const { imageKeyWidth } = await import("../notebooks/Editor");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

function render(el: ReactElement) {
  vi.spyOn(api, "get").mockReturnValue(new Promise(() => {}));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(QueryClientProvider, { client: new QueryClient() }, el)));
}

describe("the token box", () => {
  it("takes the name of its line, and its button says what it does", () => {
    render(createElement(TokenInput, { value: "", onChange: () => {}, fields: [] as Field[], ariaLabel: "Customer" }));
    expect(host.querySelector("input")!.getAttribute("aria-label")).toBe("Customer");
    expect(host.querySelector("button")!.getAttribute("aria-label")).toBe("Insert a token");
  });
});

describe("the branch node of the automation builder", () => {
  it("keeps its + Path button outside the node's button role", () => {
    const board = { id: "b", workspace_id: "w", fields: [], groups: [], linked_boards: [], views: [] } as unknown as Board;
    render(createElement(FlowCanvas, {
      board, trigger: { type: "item_created" } as never, conditions: [], selected: null, onSelect: () => {}, onAdd: () => {},
      onAddPath: () => {}, menuFor: () => [], issues: new Set<string>(),
      steps: [{ type: "branch", paths: [{ name: "A", conditions: [], steps: [] }], otherwise: [] }] as never,
    }));
    const add = host.querySelector<HTMLButtonElement>('button[aria-label="Add a path"]')!;
    expect(add).toBeTruthy();
    expect(add.closest("[role=button]")).toBeNull();
  });
});

describe("the notebook image handle", () => {
  it("steps 10 px with the arrow keys and stays between the smallest width and the editor's width", () => {
    expect(imageKeyWidth("ArrowRight", 300, 700)).toBe(310);
    expect(imageKeyWidth("ArrowLeft", 300, 700)).toBe(290);
    expect(imageKeyWidth("ArrowLeft", 62, 700)).toBe(60);
    expect(imageKeyWidth("ArrowRight", 698, 700)).toBe(700);
    expect(imageKeyWidth("Home", 300, 700)).toBe(60);
    expect(imageKeyWidth("End", 300, 700)).toBe(700);
    expect(imageKeyWidth("a", 300, 700)).toBeNull();
  });
});

describe("the header list of a webhook step", () => {
  it("names each header box and each value box", async () => {
    const { SettingInput } = await import("./StepSettings");
    const board = { id: "b", workspace_id: "w", fields: [], groups: [], linked_boards: [], views: [] } as unknown as Board;
    render(createElement(SettingInput, {
      setting: { key: "headers", type: "keyvalue", label: "Headers" } as never, board, step: { type: "send_webhook" } as never,
      value: { "X-Token": "a" }, onChange: () => {},
    }));
    expect(host.querySelector('input[aria-label="Header name"]')).toBeTruthy();
    expect(host.querySelector('input[aria-label="Value of X-Token"]')).toBeTruthy();
  });
});
