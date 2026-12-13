// @vitest-environment happy-dom
import { Editor, type JSONContent } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import { imageMarkdown, notebookExtensions, pastedRef, pasteHasText, tidyEnd } from "./markdown";
import { INDENT, tabKeys } from "./tabKeys";

const ID = "0b6f3d1e-6a0f-4c47-9f7e-2d3c4b5a6978";
const FILE = "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";

/** Load Markdown the way the notebook editor does and serialize it back. */
function roundTrip(md: string): string {
  const editor = new Editor({ extensions: notebookExtensions(), content: md, contentType: "markdown" });
  try {
    return editor.getMarkdown().trimEnd();
  } finally {
    editor.destroy();
  }
}

describe("notebook Markdown", () => {
  it.each([
    ["references", `See {{row:${ID}}} on {{board:${ID}}}, attached {{file:${FILE}}}.`],
    ["page references", `In {{notebook:${ID}}} and {{pane:${FILE}}}.`],
    ["people", "Ask {{user:aB3_x-9}} or {{user:h5uWA4b7ZFnEAT81Mrg6CordBKXQk29n}}."],
    ["headings and marks", "# Title\n\n## Part\n\nSome **bold**, *italic* and `code`."],
    ["task lists", "- [ ] open\n- [x] done"],
    ["images", `![chart](/api/v1/files/${FILE})`],
    ["sized images", `<img src="/api/v1/files/${FILE}" alt="chart" width="320">`],
  ])("keeps %s", (_, md) => expect(roundTrip(md)).toBe(md));

  it.each([["foo]bar.png"], ["a [draft.png"], ["back\\slash [1].png"], ["plain.png"], ["[[x]].png"]])("keeps a picture named %s after a save and a load", (name) => {
    const md = roundTrip(imageMarkdown(`/api/v1/files/${FILE}`, name));
    const editor = new Editor({ extensions: notebookExtensions(), content: md, contentType: "markdown" });
    try {
      const find = (n: JSONContent): JSONContent | undefined => n.type === "image" ? n : n.content?.map(find).find(Boolean);
      const img = find(editor.getJSON());
      expect(img?.attrs).toMatchObject({ src: `/api/v1/files/${FILE}`, alt: name });
    } finally {
      editor.destroy();
    }
  });

  it("leaves out a backslash that would escape the end of a picture's name", () => {
    expect(imageMarkdown("/x", "a\\]b\\")).toBe("![a\\]b](/x)");
    expect(imageMarkdown("/my file (1).png", "p")).toBe("![p](</my file (1).png>)");
  });

  it("keeps a table with a reference in a cell", () => {
    const md = `| Item | Link |\n| --- | --- |\n| One | {{row:${ID}}} |`;
    expect(roundTrip(md).trim().replace(/ +/g, " ").replace(/-+/g, "-")).toBe(md.replace(/-+/g, "-"));
  });
  it("lowercases ids", () => expect(roundTrip(`{{row:${ID.toUpperCase()}}}`)).toBe(`{{row:${ID}}}`));
  it("leaves malformed tokens as text", () => {
    for (const md of ["{{row:123}}", "{{user:a b}}", "{{user:}}", `{{rows:${ID}}}`, `{{ row:${ID} }}`]) expect(roundTrip(md)).not.toMatch(/^\{\{(row|board|file):[0-9a-f-]{36}\}\}$/);
  });
});

describe("a paste with a file", () => {
  it("is text when it holds cells from a spreadsheet (HTML and a picture of them)", () => {
    const html = "<html><head><style>td{}</style></head><body><table><tr><td>Qty</td><td>12</td></tr></table></body></html>";
    expect(pasteHasText(html, "Qty\t12")).toBe(true);
  });
  it("is a file when the HTML holds only the picture", () => {
    expect(pasteHasText('<meta charset="utf-8"><img src="https://x.example/a.png">', "")).toBe(false);
    expect(pasteHasText("<!--StartFragment--><img src=x>&nbsp;<!--EndFragment-->", "")).toBe(false);
  });
  it("is a file without any text, and text for plain text alone", () => {
    expect(pasteHasText("", "")).toBe(false);
    expect(pasteHasText("", "a note")).toBe(true);
  });
  it("is a file when the plain text only names the copied files (a file manager's copy)", () => {
    expect(pasteHasText("", "report.pdf", ["report.pdf"])).toBe(false);
    expect(pasteHasText("", "/home/sam/Pictures/My Photo.PNG", ["My Photo.png"])).toBe(false);
    expect(pasteHasText("", "C:\\Users\\sam\\a.png\r\nC:\\Users\\sam\\b.png", ["a.png", "b.png"])).toBe(false);
    expect(pasteHasText("", "file:///home/sam/My%20Photo.png\nfile:///home/sam/b.png", ["My Photo.png", "b.png"])).toBe(false);
    expect(pasteHasText("", "x-special/nautilus-clipboard\ncopy\nfile:///tmp/a.png\n", ["a.png"])).toBe(false);
    expect(pasteHasText("", '"/Users/sam/a b.png"', ["a b.png"])).toBe(false);
  });
  it("is text when the plain text says more than the files' names", () => {
    expect(pasteHasText("", "See report.pdf", ["report.pdf"])).toBe(true);
    expect(pasteHasText("", "report.pdf\nnotes for Friday", ["report.pdf"])).toBe(true);
    expect(pasteHasText("", "Qty\t12", ["image.png"])).toBe(true);
  });
});

describe("pasted Plugboard links", () => {
  const O = "https://t.example";
  it.each([
    [`${O}/rows/${ID}`, { kind: "row", id: ID }],
    [`  ${O}/boards/${ID.toUpperCase()}/\n`, { kind: "board", id: ID }],
    [`${O}/boards/${FILE}?row=${ID}`, { kind: "row", id: ID }],
    [`${O}/notebooks/${ID}?row=${ID}`, { kind: "row", id: ID }],
    [`${O}/notebooks/${ID}`, { kind: "notebook", id: ID }],
    [`${O}/panes/${ID}#top`, { kind: "pane", id: ID }],
  ])("%s becomes a reference", (text, ref) => expect(pastedRef(text, O)).toEqual(ref));
  it.each([
    [`${O}/settings/${ID}`], [`${O}/folders/${ID}`], [`https://elsewhere.example/rows/${ID}`], [`${O}/rows/123`],
    [`see ${O}/rows/${ID}`], [`${O}/rows/${ID}/extra`], ["not a url"],
  ])("%s stays as pasted", (text) => expect(pastedRef(text, O)).toBeNull());
});

describe("the Tab key", () => {
  /** Press Tab (Shift+Tab: `out`) with the caret after `at`, or `to` the end of that text selected. */
  function press(md: string, at: string, { out = false, to }: { out?: boolean; to?: string } = {}) {
    const editor = new Editor({ element: document.createElement("div"), extensions: [...notebookExtensions(), ...tabKeys], content: md, contentType: "markdown" });
    try {
      const end = (text: string) => {
        let pos = -1;
        editor.state.doc.descendants((n, p) => { if (n.isText && n.text!.includes(text)) pos = p + n.text!.indexOf(text) + text.length; });
        return pos;
      };
      editor.commands.setTextSelection({ from: end(at), to: end(to ?? at) });
      const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: out, bubbles: true, cancelable: true });
      const handled = !!editor.view.someProp("handleKeyDown", (f) => f(editor.view, event));
      const text = editor.getMarkdown().trimEnd();
      return { handled, text, again: roundTrip(text) };
    } finally {
      editor.destroy();
    }
  }
  const kept = (text: string) => ({ handled: true, text, again: text });
  it("nests a list item, and takes it out", () => {
    expect(press("- a\n- b", "b")).toEqual(kept("- a\n  - b"));
    expect(press("- a\n  - b", "b", { out: true })).toEqual(kept("- a\n- b"));
    expect(press("- [ ] a\n- [ ] b", "b")).toEqual(kept("- [ ] a\n  - [ ] b"));
  });
  it("is taken where there's nothing to nest", () => {
    expect(press("- a", "a")).toEqual(kept("- a"));
    expect(press("# a", "a")).toEqual(kept("# a"));
    expect(press("a", "a", { out: true })).toEqual(kept("a"));
  });
  it("indents paragraphs with spaces Markdown keeps", () => {
    expect(press("ab", "a")).toEqual(kept(`a${INDENT}b`));
    expect(press("ab\n\ncd", "a", { to: "c" })).toEqual(kept(`${INDENT}ab\n\n${INDENT}cd`));
    expect(press(`${INDENT}ab\n\n${INDENT}cd`, "a", { to: "c", out: true })).toEqual(kept("ab\n\ncd"));
    expect(press(`a${INDENT}b`, `a${INDENT}`, { out: true })).toEqual(kept("ab"));
  });
  it("indents code", () => {
    expect(press("```\na\nb\n```", "a\nb")).toEqual(kept("```\na\nb  \n```"));
    expect(press("```\na\n  b\n```", "a\n  b", { out: true })).toEqual(kept("```\na\nb\n```"));
  });
  it("stays in a table's first cell on Shift+Tab", () => {
    expect(press("| One | Two |\n| --- | --- |\n| 1 | 2 |", "One", { out: true }).handled).toBe(true);
  });
});

describe("the end of a saved notebook", () => {
  const p = (text?: string) => (text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" });
  const list = (type: string, item: string, ...items: object[]) => ({ type, content: items.map((content) => ({ type: item, content: [content] })) });
  const IMG = { type: "image", attrs: { src: `/api/v1/files/${FILE}`, alt: "x" } };

  /** Save a document and open it again: the Markdown that is stored, and the Markdown of the document it loads as. */
  function saved(content: object[]): [string, string] {
    const a = new Editor({ extensions: notebookExtensions(), content: { type: "doc", content } });
    const md = tidyEnd(a.getMarkdown());
    const b = new Editor({ extensions: notebookExtensions(), content: md, contentType: "markdown" });
    try {
      return [md, tidyEnd(b.getMarkdown())];
    } finally {
      a.destroy();
      b.destroy();
    }
  }

  it.each([
    ["a picture and the editor's empty paragraphs", [p("hello"), IMG, p(), p()], `hello\n\n![x](/api/v1/files/${FILE})`],
    ["empty paragraphs", [p("hello"), p(), p(), p()], "hello"],
    ["an empty bullet alone", [p("hello"), list("bulletList", "listItem", p())], "hello"],
    ["an empty last bullet", [p("hello"), list("bulletList", "listItem", p("a"), p()), p()], "hello\n\n- a"],
    ["an empty task", [p("hello"), list("taskList", "taskItem", p("a"), p())], "hello\n\n- [ ] a"],
    ["an empty numbered item", [list("orderedList", "listItem", p("a"), p())], "1. a"],
    ["an empty bullet under an item", [{ type: "bulletList", content: [{ type: "listItem", content: [p("a"), list("bulletList", "listItem", p())] }] }], "- a"],
  ])("drops %s, and loads as it was saved", (_, content, md) => expect(saved(content)).toEqual([md, md]));

  it("keeps an empty paragraph between two parts, a rule and a list with text", () => {
    expect(tidyEnd("a\n\n&nbsp;\n\nb")).toBe("a\n\n&nbsp;\n\nb");
    expect(tidyEnd("a\n\n---")).toBe("a\n\n---");
    expect(tidyEnd("- a\n- b\n")).toBe("- a\n- b");
    expect(tidyEnd("")).toBe("");
  });
});
