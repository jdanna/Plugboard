import { describe, expect, it } from "vitest";
import { markdownPreview } from "./markdownText";

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("markdownPreview", () => {
  it("keeps plain text as it is, line by line", () => {
    expect(markdownPreview("first line\nsecond line")).toBe("first line\nsecond line");
    expect(markdownPreview("a\n\n\nb  ")).toBe("a\nb");
    expect(markdownPreview(null)).toBe("");
  });

  it("drops formatting marks", () => {
    expect(markdownPreview("# Title\n**bold** and _it_ and *em* and ~~gone~~ and `code`")).toBe("Title\nbold and it and em and gone and code");
    expect(markdownPreview("> quoted\n---\n```js\nx = 1\n```")).toBe("quoted\nx = 1");
    expect(markdownPreview("snake_case_name and 2 * 3 * 4")).toBe("snake_case_name and 2 * 3 * 4");
    expect(markdownPreview("1\\. not a list")).toBe("1. not a list");
  });

  it("shows lists and checklists with markers", () => {
    expect(markdownPreview("- one\n2. two\n- [ ] todo\n- [x] done")).toBe("• one\n• two\n☐ todo\n☑ done");
  });

  it("shows people by name", () => {
    expect(markdownPreview("**ask {{user:a_B_1}}** or {{user:gone}}, _now_", { a_B_1: "Sam _Lee_" })).toBe("ask @Sam _Lee_ or @someone, now");
  });

  it("shows links as their text, images and references as labels", () => {
    expect(markdownPreview("see [the docs](https://example.com)")).toBe("see the docs");
    expect(markdownPreview(`![chart](/api/v1/files/${ID}) <img src="/api/v1/files/${ID}" alt="pic" width="200">`)).toBe("[chart] [pic]");
    expect(markdownPreview(`![](/api/v1/files/${ID})`)).toBe("[image]");
    expect(markdownPreview(`ask {{row:${ID}}} on {{board:${ID}}}, see {{file:${ID}}}`)).toBe("ask @item on @board, see [file]");
  });

  it("flattens tables", () => {
    expect(markdownPreview("| A | B |\n| --- | --- |\n| 1 | 2 |")).toBe("A  B\n1  2");
  });
});
