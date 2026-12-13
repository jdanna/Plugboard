import { describe, expect, it } from "vitest";
import type { Field } from "../lib/types";
import { optionValueText } from "./valueText";

const options = [{ id: "opt_13128425", label: "High" }, { id: "opt_aa00bb11", label: "Low" }];
const select = { id: "f1", name: "Priority", type: "single_select", config: { options } } as unknown as Field;
const multi = { id: "f2", name: "Tags", type: "multi_select", config: { options } } as unknown as Field;
const text = { id: "f3", name: "Notes", type: "text", config: {} } as unknown as Field;

describe("optionValueText", () => {
  it("shows an option id as its label", () => {
    expect(optionValueText(select, "opt_13128425")).toBe("High");
    expect(optionValueText(multi, "opt_13128425,opt_aa00bb11")).toBe("High, Low");
    expect(optionValueText(multi, "opt_13128425, Medium")).toBe("High, Medium");
  });
  it("keeps labels, tokens and other columns as written", () => {
    expect(optionValueText(select, "High")).toBe("High");
    expect(optionValueText(select, "Red,blue")).toBe("Red,blue");
    expect(optionValueText(select, "{Status}")).toBe("{Status}");
    expect(optionValueText(text, "opt_13128425")).toBe("opt_13128425");
    expect(optionValueText(undefined, "opt_13128425")).toBe("opt_13128425");
  });
});
