import { describe, expect, it } from "vitest";
import type { Field, FileRef, Row } from "../lib/types";
import { refPath } from "../lib/files";
import { collect, countTypes, lines, narrow, ordered, rowFiles, shownFiles, textFileIds, toggleType, type FileField } from "./fileItems";

const field = (id: string, source: FileField["source"] = "column"): FileField => ({ field: { id, name: id } as Field, source });
const file = (id: string, name = `${id}.png`, size = 1, created_at?: string): FileRef => ({ id, name, size, content_type: "", created_at });
const row = (id: string, values: Record<string, unknown> = {}, parent?: string) => ({ id, values, parent_row_id: parent ?? null }) as unknown as Row;
const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const names = (list: { file: FileRef }[]) => list.map((e) => e.file.name);

describe("textFileIds", () => {
  it("finds images and attachments, once each, in order", () => {
    expect(textFileIds(`![a](/api/v1/files/${A}) {{file:${B}}} <img src="/api/v1/files/${A.toUpperCase()}">`)).toEqual([A, B]);
    expect(textFileIds(`{{row:${A}}} plain`)).toEqual([]);
    expect(textFileIds(null)).toEqual([]);
    expect(textFileIds(5)).toEqual([]);
  });
});

describe("rowFiles", () => {
  it("reads columns, linked files and text; a file in two columns shows once", () => {
    const texts = new Map([[A, file(A, "in-text.pdf")]]);
    const r = row("r", { c: [file("x"), file("y")], l: file("z"), d: [file("x")], t: `![a](/api/v1/files/${A}) ![gone](/api/v1/files/${B})`, junk: ["not", null] });
    const out = rowFiles(r, r, [field("c"), field("l", "linked"), field("d"), field("t", "text"), field("junk"), field("none")], texts);
    expect(names(out)).toEqual(["x.png", "y.png", "z.png", "in-text.pdf"]);
    expect(out[0].field.id).toBe("c");
  });
});

describe("a service's files", () => {
  const rec = (over: object = {}) => ({ id: "id:a1", name: "logo.png", status: null, url: "https://www.dropbox.com/home?preview=logo.png", missing: false,
    file: { id: "id:a1", name: "logo.png", size: 680, content_type: "image/png", created_at: "2026-12-01T00:00:00Z", version: "r7" }, ...over });
  const remote: FileField = { field: { id: "f", name: "File" } as Field, source: "record", service: "Dropbox" };
  it("reads a record cell's file, read through its row and column", () => {
    const r = row("r", { f: rec() });
    const [e] = rowFiles(r, r, [remote], new Map());
    expect(e.file).toEqual({ id: "id:a1", name: "logo.png", size: 680, content_type: "image/png", created_at: "2026-12-01T00:00:00Z",
      remote: { row: "r", field: "f", version: "r7", url: "https://www.dropbox.com/home?preview=logo.png", service: "Dropbox" } });
    expect(refPath(e.file)).toBe("/rows/r/records/f/content");
    expect(refPath(e.file, { preview: "tile" })).toBe("/rows/r/records/f/preview?v=r7");
    expect(refPath(e.file, { preview: "large" })).toBe("/rows/r/records/f/preview?size=large&v=r7");
    expect(refPath(e.file, { row: "r", download: true })).toBe("/rows/r/records/f/content?download=true");
    expect(refPath(file("abc"), { row: "r" })).toBe("/files/abc?row=r");
  });
  it("has none for missing records, records without a file (public pages), or other values", () => {
    for (const v of [rec({ missing: true }), rec({ file: undefined }), null, "id:a1", [rec()]]) {
      const r = row("r", { f: v });
      expect(rowFiles(r, r, [remote], new Map()), JSON.stringify(v)).toEqual([]);
    }
  });
});

describe("collect and narrow", () => {
  const items = collect([row("a", { f: [file("1"), file("2", "2.pdf")] }), row("b"), row("c", { f: [file("3", "3.pdf")] })], [field("f")],
    [row("s", { sf: [file("4")] }, "b"), row("lost", { sf: [file("5")] }, "elsewhere")], [field("sf")], new Map());
  it("puts subitems' files under their item, and leaves out subitems of items not shown", () => {
    expect(items.map((i) => names(i.files))).toEqual([["1.png", "2.pdf"], ["4.png"], ["3.pdf"]]);
    expect(items[1].files[0].item.id).toBe("b");
    expect(items[1].files[0].row.id).toBe("s");
  });
  it("keeps the types chosen, and items left without any only when asked", () => {
    expect(narrow(items, ["image"], false).map((i) => i.row.id)).toEqual(["a", "b"]);
    expect(narrow(items, ["image"], true).map((i) => i.files.length)).toEqual([1, 1, 0]);
    expect(narrow(items, ["ext:pdf"], false).map((i) => names(i.files))).toEqual([["2.pdf"], ["3.pdf"]]);
    expect(narrow(items, [], false)).toEqual(items);
  });
  it("counts each file once by kind and extension", () => {
    const twice = [...items, { row: row("d"), files: items[0].files }];
    expect(countTypes(twice)).toEqual({ total: 4, kinds: [
      { key: "image", count: 2, exts: [{ ext: "png", count: 2 }] }, { key: "document", count: 2, exts: [{ ext: "pdf", count: 2 }] }] });
  });
});

describe("ordered", () => {
  const list = rowFiles(row("r", { f: [file("1", "b10.pdf", 5, "2026-01-02T00:00:00Z"), file("2", "B2.pdf", 9), file("3", "a.png", 5, "2026-03-01T00:00:00Z")] }), row("r"), [field("f")], new Map());
  it("by name (numbers as numbers), newest, size and type", () => {
    expect(names(ordered(list, "item"))).toEqual(["b10.pdf", "B2.pdf", "a.png"]);
    expect(names(ordered(list, "name"))).toEqual(["a.png", "B2.pdf", "b10.pdf"]);
    expect(names(ordered(list, "newest"))).toEqual(["a.png", "b10.pdf", "B2.pdf"]);
    expect(names(ordered(list, "size"))).toEqual(["B2.pdf", "b10.pdf", "a.png"]);
    expect(names(ordered(list, "type"))).toEqual(["a.png", "B2.pdf", "b10.pdf"]);
  });
});

describe("types chosen", () => {
  it("go on and off, kinds and extensions together", () => {
    expect(toggleType(["image"], "ext:pdf", true)).toEqual(["image", "ext:pdf"]);
    expect(toggleType(undefined, "image", true)).toEqual(["image"]);
    expect(toggleType(["image", "ext:pdf"], "image", false)).toEqual(["ext:pdf"]);
  });
});

describe("lines", () => {
  const item = (id: string, n: number) => { const r = row(id, { f: Array.from({ length: n }, (_, i) => file(`${id}${i}`)) }); return { row: r, files: rowFiles(r, r, [field("f")], new Map()) }; };
  const sections = [{ id: "g1", name: "One", color: null, items: [item("a", 3), item("b", 1)] }, { id: "g2", name: "Two", color: null, items: [item("c", 1)] }];
  it("lays out cards, tiles and rows under their headings", () => {
    expect(lines(sections, "items", 2, "item", [], true).map((l) => l.type)).toEqual(["head", "cards", "head", "cards"]);
    expect(lines(sections, "gallery", 3, "item", [], true).map((l) => l.type)).toEqual(["head", "tiles", "tiles", "head", "tiles"]);
    expect(lines(sections, "list", 1, "item", [], true).map((l) => l.type)).toEqual(["head", "row", "row", "row", "row", "head", "row"]);
    expect(lines(sections, "list", 1, "item", ["g1"], true).map((l) => l.type)).toEqual(["head", "head", "row"]);
    expect(lines(sections, "items", 2, "item", ["g1"], false).map((l) => l.type)).toEqual(["cards", "cards"]);
    const keys = lines(sections, "list", 1, "item", [], true).map((l) => l.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
  it("the viewer goes through the files in the order shown, each once", () => {
    const again = [...sections, { ...sections[0], id: "g3" }];  // an item in two groups (tags)
    expect(names(shownFiles(again, "gallery", "item"))).toEqual(["a0.png", "a1.png", "a2.png", "b0.png", "c0.png"]);
  });
});
