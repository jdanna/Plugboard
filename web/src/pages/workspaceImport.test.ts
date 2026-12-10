import { describe, expect, it } from "vitest";
import { MAX_PAGES, type SourcePages, choiceGroups, groupState, importBody, pagePath, resultLine, runBusy, toggled } from "./workspaceImport";

const pages: SourcePages = {
  workspace: { id: "w", name: "Sales" },
  folders: [{ id: "f1", name: "Clients", color: "blue", visibility: "workspace" }, { id: "f2", name: "Empty", color: null, visibility: "workspace" }],
  boards: [
    { id: "b1", name: "Deals", folder_id: "f1", items: 12, subitems: 3, partial: false, private: false },
    { id: "b2", name: "Notes", folder_id: null, items: 1, subitems: 0, partial: true, private: true },
  ],
  notebooks: [{ id: "n1", name: "Plan", folder_id: "f1", private: false }],
  panes: [{ id: "p1", name: "Overview", folder_id: "gone", private: false }],
};

describe("the checklist of Import → Another workspace", () => {
  it("groups the pages by folder, then the pages outside a folder, without empty folders", () => {
    const groups = choiceGroups(pages);
    expect(groups.map((g) => g.folder?.name ?? null)).toEqual(["Clients", null]);
    expect(groups[0].choices.map((c) => c.key)).toEqual(["board:b1", "notebook:n1"]);
    // A page whose folder is not listed is outside a folder.
    expect(groups[1].choices.map((c) => c.key)).toEqual(["board:b2", "pane:p1"]);
    expect(groups[0].choices[0].detail).toBe("Board · 12 items · 3 subitems");
    expect(groups[1].choices[0].detail).toBe("Board · 1 item · only the views you see");
  });

  it("finds pages by their name or their folder's name", () => {
    expect(choiceGroups(pages, "over").flatMap((g) => g.choices.map((c) => c.id))).toEqual(["p1"]);
    expect(choiceGroups(pages, "CLIENTS").flatMap((g) => g.choices.map((c) => c.id))).toEqual(["b1", "n1"]);
    expect(choiceGroups(pages, "nothing")).toEqual([]);
  });

  it("selects a folder's pages together and never more than the limit", () => {
    const [clients] = choiceGroups(pages);
    let chosen = toggled(new Set(), ["board:b1"], true);
    expect(groupState(chosen, clients)).toBe("indeterminate");
    chosen = toggled(chosen, clients.choices.map((c) => c.key), true);
    expect(groupState(chosen, clients)).toBe(true);
    expect(groupState(toggled(chosen, clients.choices.map((c) => c.key), false), clients)).toBe(false);
    const many = Array.from({ length: MAX_PAGES + 5 }, (_, i) => `board:${i}`);
    expect(toggled(new Set(), many, true).size).toBe(MAX_PAGES);
  });

  it("sends the chosen pages by kind, and leaves out pages the source no longer lists", () => {
    const body = importBody("w", pages, new Set(["board:b2", "pane:p1", "notebook:old"]), { comments: false, files: true, automations: true });
    expect(body).toEqual({ source_workspace_id: "w", board_ids: ["b2"], notebook_ids: [], pane_ids: ["p1"], include_comments: false, include_files: true, include_automations: true });
  });

  it("links each copy and says what it holds", () => {
    expect(pagePath({ kind: "board", id: "x" })).toBe("/boards/x");
    expect(pagePath({ kind: "notebook", id: "x" })).toBe("/notebooks/x");
    expect(pagePath({ kind: "pane", id: "x" })).toBe("/panes/x");
    const r = { kind: "board" as const, source_id: "b1", id: "x", name: "Deals", items: 2, subitems: 0, comments: 1, files: 0, links: 3, notes: [] };
    expect(resultLine(r)).toBe("2 items · 1 comment · 3 links");
    expect(resultLine({ ...r, kind: "notebook", files: 2 })).toBe("Notebook · 2 files");
  });

  it("is busy while the run goes, and while a failed run is removed", () => {
    const run = { id: "r", workspace_id: "w", source: { id: "s", name: "S" }, message: null, done: null, total: null, results: null, notes: [], error: null,
      started_at: "", finished_at: null };
    expect(runBusy({ ...run, status: "running", undone: false })).toBe(true);
    expect(runBusy({ ...run, status: "failed", undone: false })).toBe(true);
    expect(runBusy({ ...run, status: "failed", undone: true })).toBe(false);
    expect(runBusy({ ...run, status: "done", undone: false })).toBe(false);
    expect(runBusy(undefined)).toBe(false);
  });
});
