/** Item keys in GitHub text (app/src/integrations/github/keys.ts): branch names, titles, bodies, closing words, item
 *  addresses, branch names for items, and key prefixes. */
import { describe, expect, it } from "vitest";
import { BRANCH_MAX, branchKeys, branchName, cleanPrefix, defaultPrefix, parseKeys, slug, splitKey, textKeys, validPrefix } from "../src/integrations/github/keys";

const P = ["WEB", "OPS"];
const ORIGIN = "https://acme.plugboard.cc";
const ROW = "0b6c2a52-4f3e-4f0a-9b51-2f6d6d2e7a10";
const ROW2 = "9a1b2c3d-0000-4000-8000-000000000001";

describe("branch names", () => {
  it("find keys in any case, at the start or after a separator", () => {
    expect(branchKeys("web-120-fix-login", P)).toEqual(["WEB-120"]);
    expect(branchKeys("feature/WEB-120", P)).toEqual(["WEB-120"]);
    expect(branchKeys("jdoe/Web-7_ops-3", P)).toEqual(["WEB-7", "OPS-3"]);
    expect(branchKeys("fix-web-120-login", P)).toEqual(["WEB-120"]);
    expect(branchKeys("web-1.2-fix", P)).toEqual(["WEB-1"]);
  });

  it("refuse keys inside other words, wrong prefixes and bad numbers", () => {
    expect(branchKeys("myweb-120", P)).toEqual([]);
    expect(branchKeys("web-120fix", P)).toEqual([]);
    expect(branchKeys("web-0120", P)).toEqual([]);
    expect(branchKeys("api-120", P)).toEqual([]);
    expect(branchKeys("web-", P)).toEqual([]);
    expect(branchKeys("w-1", ["W"])).toEqual([]);
    expect(branchKeys("web-1234567890", P)).toEqual([]);
    expect(branchKeys(null, P)).toEqual([]);
  });

  it("give each key once", () => {
    expect(branchKeys("web-1/web-1-again", P)).toEqual(["WEB-1"]);
  });
});

describe("titles and bodies", () => {
  it("find keys in capitals only", () => {
    expect(textKeys("WEB-120: fix the login", P).keys).toEqual(["WEB-120"]);
    expect(textKeys("web-120: fix the login", P).keys).toEqual([]);
    expect(textKeys("Web-120", P).keys).toEqual([]);
  });

  it("refuse keys inside other words and numbers", () => {
    expect(textKeys("XWEB-120 WEB-120a WEB_1 A-WEB-5 WEB-0120 WEB-12_3", P).keys).toEqual([]);
    expect(textKeys("(WEB-1), [OPS-2]; WEB-3. https://jira.example.com/browse/WEB-4", P).keys).toEqual(["WEB-1", "OPS-2", "WEB-3", "WEB-4"]);
    expect(textKeys("WEB-1 and API-2", P).keys).toEqual(["WEB-1"]);
  });

  it("mark keys after GitHub's closing words", () => {
    for (const word of ["close", "closes", "closed", "fix", "fixes", "fixed", "resolve", "resolves", "resolved", "Fixes:", "CLOSES", "RESOLVES:"]) {
      expect(textKeys(`${word} WEB-120`, P), word).toEqual({ keys: ["WEB-120"], closes: ["WEB-120"], rows: [] });
    }
  });

  it("need a closing word right before each key", () => {
    expect(textKeys("Fixes WEB-1, WEB-2", P)).toEqual({ keys: ["WEB-1", "WEB-2"], closes: ["WEB-1"], rows: [] });
    expect(textKeys("Fixes WEB-1, fixes WEB-2", P).closes).toEqual(["WEB-1", "WEB-2"]);
    expect(textKeys("prefixes WEB-1", P).closes).toEqual([]);
    expect(textKeys("fixesWEB-1", P).keys).toEqual([]);
    expect(textKeys("fixes the bug in WEB-1", P).closes).toEqual([]);
    expect(textKeys("fixes\nWEB-1", P).closes).toEqual([]);
    expect(textKeys("refix WEB-1", P).closes).toEqual([]);
    expect(textKeys("Fixes [WEB-1](https://example.com)", P).closes).toEqual(["WEB-1"]);
  });

  it("find item addresses of the origins given", () => {
    const text = `See ${ORIGIN}/rows/${ROW} and ${ORIGIN.toUpperCase()}/rows/${ROW2.toUpperCase()}?x=1, not https://evil.example/rows/${ROW}x`;
    expect(textKeys(text, P, [ORIGIN + "/"]).rows).toEqual([ROW, ROW2]);
    expect(textKeys(`${ORIGIN}/rows/${ROW}`, P).rows).toEqual([]);
    expect(textKeys(`${ORIGIN}/rows/${ROW}abc`, P, [ORIGIN]).rows).toEqual([]);
    expect(textKeys(`${ORIGIN}/rows/not-a-row`, P, [ORIGIN]).rows).toEqual([]);
  });

  it("mark addresses after a closing word, also in a Markdown link", () => {
    expect(textKeys(`Closes ${ORIGIN}/rows/${ROW}`, P, [ORIGIN])).toEqual({ keys: [], closes: [ROW], rows: [ROW] });
    expect(textKeys(`Resolves [the item](${ORIGIN}/rows/${ROW})`, P, [ORIGIN]).closes).toEqual([ROW]);
    expect(textKeys(`Fixes [WEB-5](${ORIGIN}/rows/${ROW})`, P, [ORIGIN])).toEqual({ keys: ["WEB-5"], closes: ["WEB-5", ROW], rows: [ROW] });
  });
});

describe("a pull request", () => {
  it("reads the branch, the title and the body, in that order, without repeats", () => {
    const scan = parseKeys({ branch: "web-120-fix-login", title: "WEB-120 and OPS-9: fix", body: `Fixes WEB-121\nfixes OPS-9\nAlso WEB-120.\n${ORIGIN}/rows/${ROW}` },
      { prefixes: P, origins: [ORIGIN] });
    expect(scan).toEqual({ keys: ["WEB-120", "OPS-9", "WEB-121"], closes: ["WEB-121", "OPS-9"], rows: [ROW] });
  });

  it("never closes from a branch name", () => {
    expect(parseKeys({ branch: "fix/web-120", title: null, body: null }, { prefixes: P })).toEqual({ keys: ["WEB-120"], closes: [], rows: [] });
  });

  it("takes prefixes in any case and ignores invalid ones", () => {
    expect(parseKeys({ title: "WEB-1 X-2 TOOLONGPREFIX-3" }, { prefixes: ["web", "x", "TOOLONGPREFIX"] }).keys).toEqual(["WEB-1"]);
  });
});

describe("branch names for items", () => {
  it("join the key and the item's name", () => {
    expect(branchName("WEB", 120, "Fix the login")).toBe("web-120-fix-the-login");
    expect(branchName("WEB", 120, "Crème brûlée: ça marche!")).toBe("web-120-creme-brulee-ca-marche");
    expect(branchName("WEB", 120, "  ")).toBe("web-120");
    expect(branchName("WEB", 120, "日本語")).toBe("web-120");
    expect(slug("--A  b__c--")).toBe("a-b-c");
  });

  it("stay within the limit and cut at a word", () => {
    const name = branchName("WEB", 120, "a very long item name that goes on and on and on past the limit of the branch");
    expect(name.length).toBeLessThanOrEqual(BRANCH_MAX);
    expect(name).toBe("web-120-a-very-long-item-name-that-goes-on-and-on-and-on");
    const word = branchName("OPS", 1, "x".repeat(100));
    expect(word).toBe("ops-1-" + "x".repeat(BRANCH_MAX - 6));
  });
});

describe("prefixes", () => {
  it("are 2 to 10 capital letters", () => {
    expect(["WE", "WEB", "ABCDEFGHIJ"].every(validPrefix)).toBe(true);
    expect(["W", "web", "ABCDEFGHIJK", "WEB1", "WÉB", "", null].some(validPrefix)).toBe(false);
    expect(cleanPrefix(" web ")).toBe("WEB");
    expect(cleanPrefix("w")).toBeNull();
    expect(splitKey("WEB-120")).toEqual({ prefix: "WEB", number: 120 });
    expect(splitKey("web-120")).toBeNull();
  });

  it("come from the workspace's name, never a taken one", () => {
    expect(defaultPrefix("Website")).toBe("WEB");
    expect(defaultPrefix("Web Team")).toBe("WT");
    expect(defaultPrefix("Platform & Ops")).toBe("PO");
    expect(defaultPrefix("Équipe")).toBe("EQU");
    expect(defaultPrefix("Website", ["web"])).toBe("WEBS");
    expect(defaultPrefix("Go")).toBe("GO");
    expect(defaultPrefix("X")).toBe("PB");
    expect(defaultPrefix("123")).toBe("PB");
    expect(defaultPrefix("Go", ["GO"])).toBe("GOA");
    expect(defaultPrefix("X", ["PB", "PBA"])).toBe("PBB");
  });
});
