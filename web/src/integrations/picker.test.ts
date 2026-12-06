import { describe, expect, it } from "vitest";
import type { Field } from "../lib/types";
import { MAX_IMPORT_PICK, MAX_PICK, type PickerGrant, addPicked, fileCount, grantUsable, itemValues, pickLimit, pickerResult } from "./picker";

const doc = (id: string, more: Record<string, unknown> = {}) => ({ id, name: `${id}.pdf`, mimeType: "application/pdf", ...more });

describe("what Google's picker answers", () => {
  it("gives the chosen files, each once, without folders", () => {
    const data = { action: "picked", docs: [doc("a"), doc("b"), doc("a"), doc("dir", { mimeType: "application/vnd.google-apps.folder" }),
      doc("dir2", { type: "folder", mimeType: "" }), { name: "no id" }, doc("c", { name: undefined })] };
    expect(pickerResult(data)).toEqual({ action: "picked", files: [
      { id: "a", name: "a.pdf", mimeType: "application/pdf" }, { id: "b", name: "b.pdf", mimeType: "application/pdf" },
      { id: "c", name: "c", mimeType: "application/pdf" }] });
  });
  it("tells a closed picker and an error apart from the picker's own messages", () => {
    expect(pickerResult({ action: "cancel" })).toEqual({ action: "cancel" });
    expect(pickerResult({ action: "error" })).toEqual({ action: "error" });
    expect(pickerResult({ action: "loaded" })).toBeNull();
    expect(pickerResult(null)).toBeNull();
    expect(pickerResult({ action: "picked" })).toEqual({ action: "picked", files: [] });
  });
});

describe("the values the server gives for the picker", () => {
  const now = 1_800_000_000_000;
  const grant = (more: Partial<PickerGrant> = {}): PickerGrant =>
    ({ access_token: "at", app_id: "123", api_key: "k", client_id: "c", expires_at: now / 1000 + 600, ...more });
  it("open the picker only while every value is there and the token does not end at once", () => {
    expect(grantUsable(grant(), now)).toBe(true);
    expect(grantUsable(grant({ expires_at: now / 1000 + 30 }), now)).toBe(false);
    expect(grantUsable(grant({ expires_at: now / 1000 - 1 }), now)).toBe(false);
    expect(grantUsable(grant({ app_id: "" }), now)).toBe(false);
    expect(grantUsable(grant({ api_key: "" }), now)).toBe(false);
    expect(grantUsable(grant({ access_token: "" }), now)).toBe(false);
    expect(grantUsable(undefined, now)).toBe(false);
  });
});

describe("how many files", () => {
  it("one for a cell, up to the limit for a list", () => {
    expect(pickLimit(false)).toBe(1);
    expect(pickLimit(false, 200)).toBe(1);
    expect(pickLimit(true)).toBe(MAX_PICK);
    expect(pickLimit(true, MAX_IMPORT_PICK)).toBe(200);
    expect(pickLimit(true, 0)).toBe(1);
  });
  it("adds files to those chosen before, each once, up to the limit", () => {
    const a = { id: "a", name: "a", mimeType: "" }, b = { id: "b", name: "b", mimeType: "" }, c = { id: "c", name: "c", mimeType: "" };
    expect(addPicked([a], [b, a, c]).map((f) => f.id)).toEqual(["a", "b", "c"]);
    expect(addPicked([a], [b, c], 2).map((f) => f.id)).toEqual(["a", "b"]);
    expect(addPicked([], [])).toEqual([]);
  });
  it("says how many", () => {
    expect(fileCount(1)).toBe("1 file");
    expect(fileCount(3)).toBe("3 files");
  });
});

describe("a new item for a chosen file", () => {
  const column = { id: "col" } as Field, primary = { id: "name" } as Field;
  const file = { id: "f1", name: "Plan.pdf" };
  it("links the file, and takes its name when the first column can be typed in", () => {
    expect(itemValues(column, primary, true, file)).toEqual({ col: "f1", name: "Plan.pdf" });
    expect(itemValues(column, primary, false, file)).toEqual({ col: "f1" });
    expect(itemValues(column, undefined, true, file)).toEqual({ col: "f1" });
    expect(itemValues(column, column, true, file)).toEqual({ col: "f1" });
  });
});
