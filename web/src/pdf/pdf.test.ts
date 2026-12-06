import { describe, expect, it } from "vitest";
import { boardPages, pageStarts } from "./paginate";
import { buildPdf, LETTER } from "./writer";

describe("pageStarts", () => {
  it("ends pages at the last break that fits, never inside a block", () => {
    // Blocks 0–40, 40–90, 90–150, 150–200; pages 100 tall.
    const blocks = [{ top: 0, bottom: 40 }, { top: 40, bottom: 90 }, { top: 90, bottom: 150 }, { top: 150, bottom: 200 }];
    expect(pageStarts(200, 100, blocks.map((b) => b.top), blocks)).toEqual([0, 90, 150]);
    // A break inside another block (a widget beside it) doesn't count.
    expect(pageStarts(200, 100, [60, 90], [{ top: 50, bottom: 120 }])).toEqual([0, 100]);
  });
  it("cuts at the page's end when nothing fits", () => {
    expect(pageStarts(250, 100, [], [])).toEqual([0, 100, 200]);
    expect(pageStarts(100, 100, [50], [])).toEqual([0]);
  });
});

describe("boardPages", () => {
  const sizes = { headH: 50, titleH: 20, theadH: 10 };
  it("fills pages under repeated headers, keeping group titles with their first row", () => {
    const pages = boardPages([{ rows: [0, 1, 2], titled: true }, { rows: [3, 4], titled: true }], [20, 20, 20, 20, 20], 100, sizes);
    // Page 1: head 50 + title 20 + thead 10 + one row = 100. Page 2: thead + rows 1, 2 = 50, then group 2's title,
    // thead and row 3 = 50. Page 3: thead and row 4.
    expect(pages).toEqual([
      [{ section: 0, heading: true, rows: [0] }],
      [{ section: 0, heading: false, rows: [1, 2] }, { section: 1, heading: true, rows: [3] }],
      [{ section: 1, heading: false, rows: [4] }],
    ]);
  });
  it("gives a row taller than a page a page of its own", () => {
    expect(boardPages([{ rows: [0, 1], titled: false }], [10, 500], 100, { ...sizes, headH: 0 })).toEqual([
      [{ section: 0, heading: false, rows: [0] }], [{ section: 0, heading: false, rows: [1] }],
    ]);
  });
});

describe("buildPdf", () => {
  it("writes a cross-reference table pointing at every object", async () => {
    const image = { width: 1, height: 1, data: new Uint8Array([1, 2, 3]) };
    const blob = buildPdf([{ image, x: 36, y: 36, w: 10, h: 10 }, { image, x: 36, y: 36, w: 10, h: 10 }], LETTER, "Roadmap – Q4");
    const text = new TextDecoder("latin1").decode(await blob.arrayBuffer());
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    const xref = Number(/startxref\n(\d+)/.exec(text)![1]);
    expect(text.slice(xref, xref + 4)).toBe("xref");
    const entries = text.slice(xref).split("\n").slice(3).filter((l) => / n $/.test(l)).map((l) => Number(l.slice(0, 10)));
    expect(entries).toHaveLength(9);
    entries.forEach((at, i) => expect(text.slice(at).startsWith(`${i + 1} 0 obj`)).toBe(true));
    expect(text).toContain("/Count 2");
    expect(text).toContain("/Title <FEFF0052006F00610064006D0061007000202013002000510034>");
  });
});
