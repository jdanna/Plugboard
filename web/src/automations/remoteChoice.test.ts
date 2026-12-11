import { describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { choiceContext, choicesPath, choicesQuery } from "./RemoteChoice";
import { filtersValue } from "./StepSettings";
import { offeredTokens, recordTriggers } from "./TokenInput";

describe("F6: a list of choices with a context", () => {
  it("a setting without `context` keeps today's query key and address", () => {
    expect(choiceContext({}, { repo: "o/r" })).toEqual({});
    const q = choicesQuery("c1", "channels");
    expect(q.queryKey).toEqual(["remote-choices", "c1", "channels"]);
    expect(choicesQuery("c1", "channels", {}).queryKey).toEqual(["remote-choices", "c1", "channels"]);
    expect(choicesPath("c1", "channels")).toBe("/connections/c1/choices/channels");
  });

  it("the settings that `context` names form the context: in the query key and as query parameters", async () => {
    const context = choiceContext({ context: ["repo", "kind"] }, { repo: " octo/web ", kind: "bug", other: "x" });
    expect(context).toEqual({ repo: "octo/web", kind: "bug" });
    const q = choicesQuery("c1", "labels", context);
    expect(q.queryKey).toEqual(["remote-choices", "c1", "labels", { repo: "octo/web", kind: "bug" }]);
    expect(choicesPath("c1", "labels", context)).toBe("/connections/c1/choices/labels?kind=bug&repo=octo%2Fweb");
    const get = vi.spyOn(api, "get").mockResolvedValue([]);
    await q.queryFn();
    expect(get).toHaveBeenCalledWith("/connections/c1/choices/labels?kind=bug&repo=octo%2Fweb");
    get.mockRestore();
  });

  it("an empty value, a {token} and a value that is not text are left out of the context", () => {
    expect(choiceContext({ context: ["repo"] }, { repo: "" })).toEqual({});
    expect(choiceContext({ context: ["repo"] }, { repo: "{Repository}" })).toEqual({});
    expect(choiceContext({ context: ["repo", 3] }, { repo: 5 })).toEqual({});
    expect(choicesQuery("c1", "labels", choiceContext({ context: ["repo"] }, {})).queryKey).toEqual(["remote-choices", "c1", "labels"]);
  });

  it("another repository is another cache entry", () => {
    expect(choicesQuery("c1", "labels", { repo: "o/a" }).queryKey).not.toEqual(choicesQuery("c1", "labels", { repo: "o/b" }).queryKey);
  });
});

describe("F10: the record tokens in the token picker", () => {
  const tokens = [
    { token: "$row.id", label: "Row id" },
    { token: "$subitem.id", label: "Subitem", subitem: true },
    { token: "$ssh.output", label: "Output", step: "ssh.send_command" },
    { token: "$record.id", label: "Record id", record: true },
  ];
  const offered = (opts: { subitems?: boolean; earlier?: string[]; record?: boolean }) =>
    offeredTokens(tokens, { subitems: !!opts.subitems, earlier: new Set(opts.earlier ?? []), record: !!opts.record }).map((t) => t.token);

  it("offers them only when a record starts the automation", () => {
    expect(offered({})).toEqual(["$row.id"]);
    expect(offered({ record: true })).toEqual(["$row.id", "$record.id"]);
    expect(offered({ record: true, subitems: true, earlier: ["ssh.send_command"] })).toEqual(["$row.id", "$subitem.id", "$ssh.output", "$record.id"]);
  });

  it("reads the triggers that a record starts from /meta, and none from an older server", () => {
    expect([...recordTriggers({ record_triggers: ["quickbooks.record_changed", 3] })]).toEqual(["quickbooks.record_changed"]);
    expect(recordTriggers({}).size).toBe(0);
    expect(recordTriggers(undefined).size).toBe(0);
  });
});

describe("the filters of an \"Add new\" trigger", () => {
  const filters = [{ key: "repositories", multiple: true }, { key: "label", multiple: false }];
  it("keeps the filters with a value: a list for one that takes several, else one text", () => {
    expect(filtersValue(filters, { repositories: "o/a, o/b,, o/a", label: " bug " })).toEqual({ repositories: ["o/a", "o/b"], label: "bug" });
    expect(filtersValue(filters, { repositories: " ", label: "" })).toBeUndefined();
    expect(filtersValue(filters, { label: "a, b" })).toEqual({ label: "a, b" });
  });
});
