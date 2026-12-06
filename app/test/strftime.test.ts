/** FORMATDATE's strftime against Python's (test/strftime.json, made with CPython on glibc). */
import { describe, expect, it } from "vitest";
import data from "./strftime.json";
import { strftime } from "../src/formula/functions";
import { DateTime, Day } from "../src/formula/values";

describe("strftime matches Python", () => {
  for (const c of data.cases) {
    const v = "date" in c && c.date ? Day.fromIso(c.date) : DateTime.parse((c as { datetime: string }).datetime);
    it(("date" in c ? c.date : (c as { datetime: string }).datetime) as string, () => {
      const got = strftime(v as Day, data.pattern).split("|");
      const want = c.out.split("|");
      const pats = data.pattern.split("|");
      expect(pats.map((p, i) => `${p}=${got[i]}`)).toEqual(pats.map((p, i) => `${p}=${want[i]}`));
    });
  }
});
