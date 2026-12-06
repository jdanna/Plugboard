import { describe, expect, it } from "vitest";
import shared from "../../../shared-cases/mentions.json";
import { encodeMentions, mentionedIds, mentionQuery, personKey, renderMentions, splitMentions } from "./mentions";

describe("mention tokens (shared with services/mentions.py)", () => {
  for (const c of shared.cases) {
    it(JSON.stringify(c.body).slice(0, 40), () => {
      expect(mentionedIds(c.body)).toEqual(c.ids);
      expect(renderMentions(c.body, shared.names)).toEqual(c.text);
    });
  }
});

describe("splitMentions", () => {
  it("keeps text and mentions in order", () => {
    expect(splitMentions("hi {{user:a}}, and {{user:b}}")).toEqual([{ text: "hi " }, { userId: "a" }, { text: ", and " }, { userId: "b" }]);
    expect(splitMentions("")).toEqual([]);
  });
});

describe("mentionQuery", () => {
  it("finds the @word before the caret", () => {
    expect(mentionQuery("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionQuery("hey @sa", 7)).toEqual({ start: 4, query: "sa" });
    expect(mentionQuery("hey @sam l", 10)).toEqual({ start: 4, query: "sam l" });
    expect(mentionQuery("line\n@pr", 8)).toEqual({ start: 5, query: "pr" });
  });
  it("ignores emails, a space after @ and other lines", () => {
    expect(mentionQuery("mail me@x", 9)).toBeNull();
    expect(mentionQuery("@ sam", 5)).toBeNull();
    expect(mentionQuery("@sam\nnext", 9)).toBeNull();
    expect(mentionQuery("@sam", 0)).toBeNull();
  });
});

describe("encodeMentions", () => {
  const sam = { id: "u1", name: "Sam" };
  const samLee = { id: "u2", name: "Sam Lee" };
  it("encodes picked names, longest first", () => {
    expect(encodeMentions("@Sam Lee and @Sam!", [sam, samLee])).toBe("{{user:u2}} and {{user:u1}}!");
  });
  it("leaves other text alone", () => {
    expect(encodeMentions("@Samantha, @Priya", [sam])).toBe("@Samantha, @Priya");
    expect(encodeMentions("a+b (c) @A.B", [{ id: "x", name: "A.B" }])).toBe("a+b (c) {{user:x}}");
  });
});

describe("personKey (shared with automations/tokens.py person_key)", () => {
  for (const [name, key] of shared.person_keys) it(JSON.stringify(name), () => expect(personKey(name)).toEqual(key));
});
