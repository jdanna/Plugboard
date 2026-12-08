import { describe, expect, it } from "vitest";
import { htmlDocument, htmlPreview, isHtmlColumn } from "./htmlText";

describe("isHtmlColumn", () => {
  it("is true only for a long text column with the option on", () => {
    expect(isHtmlColumn({ type: "long_text", config: { html: true } })).toBe(true);
    expect(isHtmlColumn({ type: "long_text", config: {} })).toBe(false);
    expect(isHtmlColumn({ type: "long_text", config: { html: "yes" } })).toBe(false);
    expect(isHtmlColumn({ type: "text", config: { html: true } })).toBe(false);
  });
});

describe("htmlPreview", () => {
  it("drops tags and keeps blocks as lines", () => {
    expect(htmlPreview("<h1>Title</h1><p>One <b>bold</b>   word</p><div>Two<br>Three</div>")).toBe("Title\nOne bold word\nTwo\nThree");
    expect(htmlPreview(null)).toBe("");
    expect(htmlPreview("plain text")).toBe("plain text");
  });

  it("marks list items and labels images", () => {
    expect(htmlPreview('<ul><li>one</li><li>two</li></ul><img src="https://example.com/a.png" alt="chart"><img src="x">')).toBe("• one\n• two\n[chart][image]");
  });

  it("leaves out scripts, styles and comments", () => {
    expect(htmlPreview("<style>p{color:red}</style><script>alert(1)</script><!-- note --><p>kept</p>")).toBe("kept");
  });

  it("decodes entities", () => {
    expect(htmlPreview("<p>a &amp; b &lt;c&gt; &quot;d&quot;&nbsp;&#39;e&#x27; &unknown;</p>")).toBe("a & b <c> \"d\" 'e' &unknown;");
  });

  it("separates table cells", () => {
    expect(htmlPreview("<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>")).toBe("a b\nc");
  });
});

describe("htmlDocument", () => {
  it("puts the content in a page with its own rules", () => {
    const doc = htmlDocument("<p>hi</p>");
    expect(doc).toContain("<body><p>hi</p></body>");
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain('<base target="_blank">');
  });

  it("takes the colors of the scheme, and only plain colors", () => {
    const dark = htmlDocument("<p>hi</p>", { dark: true, surface: "#0f0f1a", text: "#e2e8f0", link: "#65b3a1", border: "rgba(255, 255, 255, 0.14)" });
    expect(dark).toContain("color-scheme:dark");
    expect(dark).toContain("background:#0f0f1a;color:#e2e8f0");
    expect(htmlDocument("<p>hi</p>")).toContain("color-scheme:light");
    const bad = htmlDocument("x", { dark: false, surface: "red}</style><script>", text: "", link: "#000", border: "#000" });
    expect(bad).not.toContain("<script>");
    expect(bad).toContain("background:#ffffff;color:#12131c");
  });

  it("drops meta tags that act on the page", () => {
    expect(htmlDocument('<meta http-equiv="refresh" content="0;url=https://example.com"><p>hi</p>')).not.toContain("refresh");
  });
});
