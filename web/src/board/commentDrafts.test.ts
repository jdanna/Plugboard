import { describe, expect, it } from "vitest";
import { commentDraft, keepCommentDraft } from "./commentDrafts";

describe("comment drafts", () => {
  it("keep an unsent comment per item until it is sent", () => {
    keepCommentDraft("r1", { body: "Half a thought", picked: [] });
    keepCommentDraft("r2", { body: "Other", picked: [] });
    expect(commentDraft("r1").body).toBe("Half a thought");
    expect(commentDraft("r2").body).toBe("Other");
    keepCommentDraft("r1", { body: "", picked: [] });
    expect(commentDraft("r1")).toEqual({ body: "", picked: [] });
  });

  it("keep at most 50, the oldest going first", () => {
    for (let i = 0; i < 60; i++) keepCommentDraft(`n${i}`, { body: `d${i}`, picked: [] });
    expect(commentDraft("n0").body).toBe("");
    expect(commentDraft("n59").body).toBe("d59");
  });
});
