/** Content types of files (src/services/fileKinds.ts `cleanType`, src/services/files.ts `fileHeaders`): a parameter never
 *  makes an SVG inline, and an upload keeps only the media type and its charset. */
import { describe, expect, it } from "vitest";
import { baseType, cleanType } from "../src/services/fileKinds";
import { fileHeaders, safeName } from "../src/services/files";

const disposition = (type: string, download = false) => fileHeaders("a.svg", type, { download })["Content-Disposition"].split(";")[0];

describe("the content type of a file", () => {
  it("never serves an SVG inline, with or without parameters", () => {
    expect(disposition("image/svg+xml")).toBe("attachment");
    expect(disposition("image/svg+xml; charset=utf-8")).toBe("attachment");
    expect(disposition("image/svg+xml;x=1")).toBe("attachment");
    expect(disposition("IMAGE/SVG+XML")).toBe("attachment");
    expect(disposition(" image/svg+xml ; a=b")).toBe("attachment");
  });

  it("still serves the safe types inline", () => {
    expect(disposition("image/png")).toBe("inline");
    expect(disposition("Image/PNG")).toBe("inline");
    expect(disposition("text/plain; charset=utf-8")).toBe("inline");
    expect(disposition("image/png", true)).toBe("attachment");
    expect(disposition("text/html")).toBe("attachment");
  });

  it("keeps only the media type and its charset at upload", () => {
    expect(cleanType("image/svg+xml;x=1")).toBe("image/svg+xml");
    expect(cleanType("Text/Plain; Charset=UTF-8; x=y")).toBe("text/plain; charset=utf-8");
    expect(cleanType('text/csv; charset="iso-8859-1"')).toBe("text/csv; charset=iso-8859-1");
    expect(cleanType("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(cleanType("image/svg+xml<script>")).toBeNull();
    expect(cleanType("nonsense")).toBeNull();
    expect(cleanType("")).toBeNull();
    expect(cleanType(null)).toBeNull();
    expect(baseType("image/svg+xml; charset=utf-8")).toBe("image/svg+xml");
  });
});

describe("the stored name of a file", () => {
  it("replaces a name of dots only, which a URL would drop", () => {
    expect(safeName("..")).toBe("file");
    expect(safeName(".")).toBe("file");
    expect(safeName("a/b/...")).toBe("file");
    expect(safeName("")).toBe("file");
    expect(safeName("..notes.txt")).toBe("..notes.txt");
    expect(safeName(".env")).toBe(".env");
  });
});
