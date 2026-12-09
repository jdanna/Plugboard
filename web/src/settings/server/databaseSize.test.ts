import { describe, expect, it } from "vitest";
import {
  breakdownText, formatPercent, formatSize, itemsText, milestoneMarks, progressText, refreshBlocked, reportTotal, share, sortBoards,
  sortCategories, usageBar, type DbSizeBoard, type DbSizeReport,
} from "./databaseSize";

const board = (name: string, total: number, extra: Partial<DbSizeBoard> = {}): DbSizeBoard => ({
  id: name, name, workspace_id: "w", workspace_name: "Sales", trashed: false, rows: 0, subitems: 0,
  items: total, history: 0, comments: 0, other: 0, total, ...extra,
});

describe("database size words and numbers", () => {
  it("writes sizes in decimal units with one decimal", () => {
    expect(formatSize(0)).toBe("0 B");
    expect(formatSize(999)).toBe("999 B");
    expect(formatSize(1_500)).toBe("1.5 KB");
    expect(formatSize(12_000_000)).toBe("12.0 MB");
    expect(formatSize(7_540_000_000)).toBe("7.5 GB");
    expect(formatSize(10_000_000_000)).toBe("10.0 GB");
    expect(formatSize(-5)).toBe("0 B");
  });

  it("writes percents: one decimal under 10, whole above, and a mark for a tiny share", () => {
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(0.0000001)).toBe("<0.1%");
    expect(formatPercent(0.0042)).toBe("0.4%");
    expect(formatPercent(0.756)).toBe("75%");
    expect(formatPercent(1)).toBe("100%");
  });

  it("counts items and subitems in words", () => {
    expect(itemsText({ rows: 0, subitems: 0 })).toBe("No items");
    expect(itemsText({ rows: 1, subitems: 0 })).toBe("1 item");
    expect(itemsText({ rows: 1200, subitems: 1 })).toBe("1,200 items · 1 subitem");
    expect(itemsText({ rows: 0, subitems: 3 })).toBe("3 subitems");
  });

  it("lists only a board's parts that hold something", () => {
    expect(breakdownText(board("A", 1_700, { items: 1_200, history: 0, comments: 500, other: 0 }))).toBe("Items 1.2 KB · Comments 500 B");
  });

  it("describes the progress of a scan", () => {
    expect(progressText(null)).toBe("Measuring…");
    expect(progressText({ started_at: "", tables_done: 12, tables_total: 48, rows_scanned: 30_000 })).toBe("Measuring… 25%");
    expect(progressText({ started_at: "", tables_done: 48, tables_total: 48, rows_scanned: 30_000 })).toBe("Measuring… 99%");
    expect(progressText({ started_at: "", tables_done: 0, tables_total: 0, rows_scanned: 0 })).toBe("Measuring…");
  });
});

describe("the usage bar", () => {
  it("splits the bar into used and free, and colors it from 75 % and 90 %", () => {
    expect(usageBar(2_500_000_000, 10_000_000_000)).toEqual({ used: 25, free: 75, state: "" });
    expect(usageBar(7_500_000_000, 10_000_000_000).state).toBe("warn");
    expect(usageBar(9_000_000_000, 10_000_000_000).state).toBe("full");
    expect(usageBar(12_000_000_000, 10_000_000_000)).toEqual({ used: 100, free: 0, state: "full" });
    expect(usageBar(5, 0)).toEqual({ used: 0, free: 100, state: "" });
  });

  it("places the milestone marks in order", () => {
    expect(milestoneMarks([0.9, 0.5, 0.95, 0.75])).toEqual([
      { at: 50, label: "50%" }, { at: 75, label: "75%" }, { at: 90, label: "90%" }, { at: 95, label: "95%" }]);
    expect(milestoneMarks([0, 1, 0.5])).toEqual([{ at: 50, label: "50%" }]);
  });

  it("gives a share from 0 to 1", () => {
    expect(share(25, 100)).toBe(0.25);
    expect(share(200, 100)).toBe(1);
    expect(share(5, 0)).toBe(0);
  });
});

describe("the list", () => {
  it("sorts boards largest first, then by name", () => {
    expect(sortBoards([board("b", 10), board("a", 10), board("c", 99)]).map((b) => b.name)).toEqual(["c", "a", "b"]);
  });

  it("sorts the parts of the organization largest first and leaves out the empty ones", () => {
    expect(sortCategories([{ key: "jobs", label: "Jobs", bytes: 0 }, { key: "audit_log", label: "Audit", bytes: 5 }, { key: "other", label: "Other", bytes: 9 }])
      .map((c) => c.key)).toEqual(["other", "audit_log"]);
  });

  it("adds the parts of a report up to its size", () => {
    const r: DbSizeReport = {
      started_at: "", computed_at: "", size_bytes: 1_000, limit_bytes: 10_000_000_000, rows_scanned: 10,
      boards: [board("a", 300), board("b", 200)], categories: [{ key: "other", label: "Other", bytes: 100 }],
      remainder_bytes: 400, remainder_label: "Indexes and reusable space",
    };
    expect(reportTotal(r)).toBe(r.size_bytes);
  });
});

describe("Refresh", () => {
  const now = Date.parse("2026-06-01T12:00:00Z");
  it("is off during a scan and within 10 minutes of the last one, and says why", () => {
    expect(refreshBlocked({ scanning: true, next_scan_at: null }, now)).toBe("Measuring now.");
    expect(refreshBlocked({ scanning: false, next_scan_at: "2026-06-01T12:07:30Z" }, now)).toBe("You can refresh again in 8 minutes.");
    expect(refreshBlocked({ scanning: false, next_scan_at: "2026-06-01T12:00:20Z" }, now)).toBe("You can refresh again in 1 minute.");
  });

  it("works when no time is given or the time has passed", () => {
    expect(refreshBlocked({ scanning: false, next_scan_at: null }, now)).toBeNull();
    expect(refreshBlocked({ scanning: false, next_scan_at: "2026-06-01T11:59:00Z" }, now)).toBeNull();
  });
});
