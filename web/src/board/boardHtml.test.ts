import { describe, expect, it } from "vitest";
import { schemeVars } from "../theme/engine";
import { PRESETS } from "../theme/schemes";
import { boardHtml, labelsIn } from "./boardHtml";

const options = [{ id: "1", label: "Open", color: "blue" }, { id: "2", label: "Done", color: "green" }, { id: "3", label: "Red, hot", color: "red" }, { id: "4", label: "Red", color: "pink" }];
const fields = [{ id: "name" }, { id: "stage", config: { options } }, { id: "tags", config: { options } }, { id: "n" }, { id: "site" }, { id: "mail" }];
const columns = [
  { id: "name", name: "Name", type: "text" }, { id: "stage", name: "Stage", type: "single_select" }, { id: "tags", name: "Tags", type: "multi_select" },
  { id: "n", name: "Cost <$>", type: "number" }, { id: "site", name: "Site", type: "url" }, { id: "mail", name: "Mail", type: "email" }, { id: "$group", name: "Group", type: "group" },
];
const table = {
  title: "Plan & <b>build</b>",
  columns,
  groups: [{ id: "g1", name: "Now", color: "violet" }, { id: "g2", name: "Empty", color: "teal" }, { id: "g3", name: "Later", color: "not-a-color" }],
  rows: [
    { group_id: "g1", cells: ["<script>alert(1)</script>", "Open", "Done, Red, hot", "1,200", "https://example.com/a?b=1&c=2", "a@example.com", "Now"] },
    { group_id: "g3", cells: ["Second", "Gone", "Done, Gone", "", "javascript:alert(1)", "not a mail", "Later"] },
  ],
};
const dark = PRESETS[0], light = PRESETS[1];
const make = (t = table, s = dark) => boardHtml({ table: t, fields, vars: schemeVars(s), mode: s.mode, exported: "exported today" });

describe("labelsIn", () => {
  const map = new Map(options.map((o) => [o.label, o]));
  it("reads the joined labels of a multi select, also a label that holds a comma", () => {
    expect(labelsIn("Done, Red, hot", map)?.map((o) => o.label)).toEqual(["Done", "Red, hot"]);
    expect(labelsIn("Red, Done", map)?.map((o) => o.label)).toEqual(["Red", "Done"]);
    expect(labelsIn("Red, hot", map)?.map((o) => o.label)).toEqual(["Red, hot"]);
  });
  it("gives null when a part is no label", () => {
    expect(labelsIn("Done, Gone", map)).toBeNull();
    expect(labelsIn("Donee", map)).toBeNull();
  });
});

describe("boardHtml", () => {
  const html = make();
  it("is one file without a script, a picture or an outside address", () => {
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).not.toMatch(/<script|<img|<link|@import|url\(|src=/i);
    expect(html.match(/https?:\/\/[^"<]+/g)?.every((u) => u.startsWith("https://example.com/"))).toBe(true);
  });
  it("escapes every text of the board", () => {
    expect(html).toContain("<title>Plan &amp; &lt;b&gt;build&lt;/b&gt;</title>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("Cost &lt;$&gt;");
    expect(html).not.toContain("<b>build");
  });
  it("makes a section for each group that has items, in the group's color", () => {
    expect(html.match(/<section/g)).toHaveLength(2);
    expect(html).toContain('<section class="c-violet">\n<h2>Now <span class="count">1</span></h2>');
    expect(html).toContain('<section class="c-slate">\n<h2>Later');
    expect(html).not.toContain("Empty");
    expect(html).not.toContain("<th>Group</th>");
    expect(html).toContain("2 items · exported today");
  });
  it("shows select values as labels in the option's color, and other text plain", () => {
    expect(html).toContain('<td class="c"><span class="status c-blue">Open</span></td>');
    expect(html).toContain('<span class="pill c-green">Done</span> <span class="pill c-red">Red, hot</span>');
    expect(html).toContain('<td class="c">Gone</td>');
    expect(html).toContain("<td>Done, Gone</td>");
    expect(html).toContain('<td class="r">1,200</td>');
  });
  it("links only web and mail addresses", () => {
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2" rel="noopener noreferrer">');
    expect(html).toContain('<a href="mailto:a@example.com">');
    expect(html).toContain("<td>javascript:alert(1)</td>");
    expect(html).toContain("<td>not a mail</td>");
  });
  it("carries the scheme's tokens and its mode", () => {
    expect(html).toContain('data-theme="dark"');
    expect(html).toContain(`--bg:${dark.colors.bg}`);
    const other = make(table, light);
    expect(other).toContain('data-theme="light"');
    expect(other).toContain(`--bg:${light.colors.bg}`);
    for (const c of ["teal", "slate"]) expect(html).toMatch(new RegExp(`--c-${c}:\\d+, ?\\d+, ?\\d+`));
  });
  it("keeps a token's value inside its rule", () => {
    const out = boardHtml({ table, fields, vars: { "--bg": "#000}</style><script>x", "bad key": "1" }, mode: "dark", exported: "" });
    expect(out).not.toContain("<script");
    expect(out).not.toContain("bad key");
  });
  it("is one table without group headings when the group column is not chosen", () => {
    const flat = make({ ...table, columns: columns.slice(0, 2), rows: table.rows.map((r) => ({ ...r, cells: r.cells.slice(0, 2) })) });
    expect(flat.match(/<section/g)).toHaveLength(1);
    expect(flat).not.toContain("<h2>");
  });
  it("says so when no item matches", () => {
    expect(make({ ...table, rows: [] })).toContain("No items.");
  });
});
