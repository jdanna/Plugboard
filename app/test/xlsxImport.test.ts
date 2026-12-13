/** The XLSX reader of services/imports.ts: what it reads from a workbook, and its limits. A damaged or hostile file must
 *  not block the thread (the scans are linear) and must not fill the memory (parts are read while they unpack). */
import { describe, expect, it } from "vitest";
import { MAX_CELLS, readSheets } from "../src/services/imports";
import { Invalid } from "../src/services/errors";
import { zip } from "./zip";

const enc = new TextEncoder();

const WORKBOOK = `<?xml version="1.0"?><workbook xmlns:r="x"><workbookPr date1904="false"/><sheets>
  <sheet name="People" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" r:id="rId2"/></sheets></workbook>`;
const RELS = `<Relationships><Relationship Id="rId1" Type="http://x/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://x/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://x/relationships/styles" Target="styles.xml"/></Relationships>`;
const STYLES = `<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts>
  <cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="164"></xf></cellXfs></styleSheet>`;
const sheetXml = (rows: string) => `<?xml version="1.0"?><worksheet><cols><col min="1" max="1"/></cols><sheetData>${rows}</sheetData><rowBreaks/></worksheet>`;

function workbook(sheet1: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "xl/workbook.xml": WORKBOOK, "xl/_rels/workbook.xml.rels": RELS, "xl/styles.xml": STYLES,
    "xl/sharedStrings.xml": "<sst><si><t>Name</t></si><si><t>Born</t></si><si><r><t>A</t></r><r><t xml:space=\"preserve\">na &amp; Bo</t></r><rPh><t>x</t></rPh></si><si/><si><t>Tom_x000a_Ray</t></si></sst>",
    "xl/worksheets/sheet1.xml": sheet1,
    "xl/worksheets/sheet2.xml": sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>Only</t></is></c></row><row r="2"><c r="A2"><v>7</v></c></row>'),
    ...extra,
  };
}

const PEOPLE = sheetXml(`<row r="1" spans="1:5"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>Ok</t></is></c><c r="E1" t="str"><v>Score</v></c></row>
  <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" s="1"><v>45000</v></c><c r="C2" t="b"><v>1</v></c><c r="D2" s="0"/><c r="E2"><v>1.5</v></c></row>
  <row r="3"/>
  <row r="4"><c t="s"><v>4</v></c><c s="2"><v>45000.5</v></c><c t="b"><v>0</v></c><c/><c t="e"><v>#N/A</v></c></row>`);

describe("the XLSX reader", () => {
  for (const store of [false, true]) {
    it(`reads strings, numbers, dates and booleans (${store ? "stored" : "deflated"} parts)`, async () => {
      const sheets = await readSheets("people.xlsx", await zip(workbook(PEOPLE), { store }));
      expect(sheets.map((s) => s.name)).toEqual(["People", "Second"]);
      expect(sheets[0].headers).toEqual(["Name", "Born", "Ok", "Score"]);
      expect(sheets[0].rows).toEqual([["Ana & Bo", "2023-03-15", true, 1.5], ["Tom\nRay", "2023-03-15T12:00", false, "#N/A"]]);
      expect(sheets[0].total).toBe(2);
      expect(sheets[1].headers).toEqual(["Only"]);
      expect(sheets[1].rows).toEqual([[7]]);
    });
  }

  it("reads a sheet that is longer than one piece of unpacked text, and counts the rows past a board's limit", async () => {
    const rows = ['<row r="1"><c r="A1" t="inlineStr"><is><t>N</t></is></c><c r="B1" t="inlineStr"><is><t>Text</t></is></c></row>'];
    for (let i = 2; i <= 12_001; i++) rows.push(`<row r="${i}" spans="1:2"><c r="A${i}"><v>${i}</v></c><c r="B${i}" t="inlineStr"><is><t>row ${i} ${"é".repeat(i % 40)}</t></is></c></row>`);
    const [s] = await readSheets("big.xlsx", await zip(workbook(sheetXml(rows.join("")))));
    expect(s.rows.length).toBe(10_000);
    expect(s.total).toBe(12_000);
    expect(s.rows[0]).toEqual([2, "row 2 éé"]);
    expect(s.rows[9_999]).toEqual([10_001, `row 10001 ${"é".repeat(10_001 % 40)}`]);
    for (let i = 0; i < s.rows.length; i++) if (s.rows[i][0] !== i + 2) throw new Error(`row ${i} is ${String(s.rows[i][0])}`);
  });

  // Each of these took 5 to 13 seconds with the lazy regular expressions that the reader used before.
  const hostile: [string, Record<string, string>][] = [
    ["80,000 <row> tags without an end", workbook(sheetXml("<row>".repeat(80_000)))],
    ["80,000 <c> tags without an end in one row", workbook(sheetXml(`<row>${"<c>".repeat(80_000)}</row>`))],
    ["80,000 <v> tags without an end in one cell", workbook(sheetXml(`<row><c>${"<v>".repeat(80_000)}</c></row>`))],
    ["80,000 <si> tags without an end", workbook(PEOPLE, { "xl/sharedStrings.xml": "<sst>" + "<si>".repeat(80_000) })],
    ["80,000 <t> and <rPh> tags without an end", workbook(PEOPLE, { "xl/sharedStrings.xml": `<sst><si>${"<t><rPh>".repeat(80_000)}</si></sst>` })],
    ["80,000 <Relationship tags without >", workbook(PEOPLE, { "xl/_rels/workbook.xml.rels": "<Relationships>" + "<Relationship ".repeat(80_000) })],
    ["80,000 <sheet and <workbookPr tags without >", workbook(PEOPLE, { "xl/workbook.xml": "<workbook>" + "<workbookPr <sheet ".repeat(80_000) })],
    ["80,000 <cellXfs> tags without an end", workbook(PEOPLE, { "xl/styles.xml": "<styleSheet>" + "<cellXfs><xf ".repeat(80_000) })],
  ];
  for (const [what, files] of hostile) {
    it(`reads ${what} in linear time`, async () => {
      const data = await zip(files);
      const t0 = performance.now();
      await readSheets("x.xlsx", data).catch((e) => {
        if (!(e instanceof Invalid)) throw e;
      });
      expect(performance.now() - t0).toBeLessThan(1500);
    });
  }

  it("finds the rows after a row that has no end, as before", async () => {
    const [s] = await readSheets("x.xlsx", await zip(workbook(sheetXml('<row><c t="str"><v>lost</v></c><row r="2"/>'))));
    expect(s.name).toBe("Second");
  });

  it("refuses a part that unpacks to more than the limit, whatever size the zip declares", async () => {
    const bomb = enc.encode(sheetXml(" ".repeat(34 * 1024 * 1024)));
    await expect(readSheets("bomb.xlsx", await zip({ ...workbook(PEOPLE), "xl/worksheets/sheet1.xml": bomb }, { declared: 1000 })))
      .rejects.toThrow("The spreadsheet is too large to read here");
    const strings = enc.encode(`<sst>${" ".repeat(17 * 1024 * 1024)}</sst>`);
    await expect(readSheets("bomb.xlsx", await zip({ ...workbook(PEOPLE), "xl/sharedStrings.xml": strings }, { declared: 1000 })))
      .rejects.toThrow("The spreadsheet is too large to read here");
  });

  it("refuses a row that does not end in 8 million characters", async () => {
    const data = await zip(workbook(sheetXml(`<row><c t="str"><v>${"a".repeat(9 * 1024 * 1024)}`)));
    await expect(readSheets("x.xlsx", data)).rejects.toThrow("The spreadsheet is too large to read here");
  });

  it("refuses a file with more cells than a full board holds", async () => {
    const width = 900;
    const row = (i: number) => `<row r="${i}">${Array.from({ length: width }, () => "<c><v>1</v></c>").join("")}</row>`;
    const rows: string[] = [];
    for (let i = 1; i <= Math.ceil(MAX_CELLS / width) + 2; i++) rows.push(row(i));
    await expect(readSheets("wide.xlsx", await zip(workbook(sheetXml(rows.join("")))))).rejects.toThrow("more than 2,000,000 cells");
    // It builds and reads 2 million cells: under the release gate's parallel checks it can take longer than 5 seconds.
  }, 30_000);
});

describe("CSV", () => {
  it("still reads a CSV file", async () => {
    const [s] = await readSheets("a.csv", enc.encode("Name;Age\n\"Ana;B\";3\n\nBo;4\n"));
    expect(s.headers).toEqual(["Name", "Age"]);
    expect(s.rows).toEqual([["Ana;B", "3"], ["Bo", "4"]]);
    expect(s.describe()).toMatchObject({ total: 2, columns: [{ name: "Name", type: "text" }, { name: "Age", type: "number" }] });
  });
});
