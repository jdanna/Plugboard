import { describe, expect, it } from "vitest";
import { numberDraft, parseNumber, separators } from "./numbers";

const value = (text: string, locale: string, symbols = {}) => {
  const r = parseNumber(text, symbols, locale);
  return r.ok ? r.value : "error";
};

describe("separators", () => {
  it("reads them from Intl", () => {
    expect(separators("en-US")).toEqual({ decimal: ".", group: "," });
    expect(separators("de-DE")).toEqual({ decimal: ",", group: "." });
    expect(separators("fr-FR").decimal).toBe(",");
    expect(separators("fr-FR").group).toBe(" ");
  });
});

describe("parseNumber", () => {
  it("reads empty text as a cleared cell", () => {
    expect(value("", "en-US")).toBe(null);
    expect(value("   ", "de-DE")).toBe(null);
  });

  it("en-US", () => {
    expect(value("1.5", "en-US")).toBe(1.5);
    expect(value("1,5", "en-US")).toBe(1.5); // a group needs three digits: the comma is the decimal
    expect(value("1,234", "en-US")).toBe(1234);
    expect(value("1,234,567", "en-US")).toBe(1234567);
    expect(value("1,234.5", "en-US")).toBe(1234.5);
    expect(value("1.234,5", "en-US")).toBe(1234.5);
    expect(value("1.234", "en-US")).toBe(1.234);
    expect(value("-42", "en-US")).toBe(-42);
    expect(value(".5", "en-US")).toBe(0.5);
    expect(value("1e3", "en-US")).toBe(1000);
  });

  it("de-DE", () => {
    expect(value("1,5", "de-DE")).toBe(1.5);
    expect(value("1.5", "de-DE")).toBe(1.5); // a group needs three digits: the dot is the decimal
    expect(value("1.234", "de-DE")).toBe(1234);
    expect(value("1,234", "de-DE")).toBe(1.234);
    expect(value("1.234,5", "de-DE")).toBe(1234.5);
    expect(value("1,234.5", "de-DE")).toBe(1234.5);
    expect(value("1.234.567,89", "de-DE")).toBe(1234567.89);
    expect(value("1234,5", "de-DE")).toBe(1234.5);
  });

  it("fr-FR, whose group separator is a narrow no-break space", () => {
    expect(value("1 234,5", "fr-FR")).toBe(1234.5);
    expect(value("1 234,5", "fr-FR")).toBe(1234.5);
    expect(value("1 234,5", "fr-FR")).toBe(1234.5);
    expect(value("1,5", "fr-FR")).toBe(1.5);
    expect(value("1.5", "fr-FR")).toBe(1.5);
    expect(value("1,234", "fr-FR")).toBe(1.234);
    expect(value("1,234.5", "fr-FR")).toBe(1234.5);
    expect(value("1.234,5", "fr-FR")).toBe(1234.5);
  });

  it("other grouping styles", () => {
    expect(value("1'234.5", "de-CH")).toBe(1234.5);
    expect(value("12,34,567", "en-IN")).toBe(1234567);
    expect(value("−5", "sv-SE")).toBe(-5);
  });

  it("removes the column's symbols, currency and percent signs as the server does", () => {
    expect(value("$1,234.50", "en-US")).toBe(1234.5);
    expect(value("1.234,50 €", "de-DE")).toBe(1234.5);
    expect(value("15%", "de-DE")).toBe(15);
    expect(value("12,5 kg", "de-DE", { suffix: "kg" })).toBe(12.5);
    expect(value("CHF 3.5", "de-CH", { prefix: "CHF" })).toBe(3.5);
    expect(value("-$5", "en-US")).toBe(-5);
  });

  it("refuses text that is not a number", () => {
    expect(value("abc", "en-US")).toBe("error");
    expect(value("1.2.3,4,5", "de-DE")).toBe("error");
    expect(value("1,2,3", "en-US")).toBe("error");
    expect(value("1.234,5.6", "de-DE")).toBe("error");
    expect(value("$", "en-US")).toBe("error");
    expect(value("12abc", "en-US")).toBe("error");
    const r = parseNumber("abc", {}, "en-US");
    expect(r.ok ? "" : r.error).toContain("abc");
  });
});

describe("numberDraft", () => {
  it("writes the locale's decimal separator and no groups, and reads back the same number", () => {
    expect(numberDraft(1234.5, "en-US")).toBe("1234.5");
    expect(numberDraft(1234.5, "de-DE")).toBe("1234,5");
    expect(numberDraft(null, "de-DE")).toBe("");
    for (const locale of ["en-US", "de-DE", "fr-FR", "de-CH", "sv-SE", "en-IN"]) {
      for (const n of [0, 1.234, 1234, 1234.5, -0.1, 0.30000000000000004, 1e-9, 123456789.125, 1e21]) {
        expect(value(numberDraft(n, locale), locale)).toBe(n);
      }
    }
  });
});
