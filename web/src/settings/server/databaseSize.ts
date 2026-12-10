/** Pure helpers of the Database size page (Database.tsx): sizes in decimal units (the limit is 10 GB, decimal), the
 *  usage bar, the milestone marks, and the order of the list. The backend is app/src/services/dbSize.ts. */
import type { components } from "../../lib/api-types";

type S = components["schemas"];
export type DbSizeStatus = S["DbSizeStatus"];
export type DbSizeReport = S["DbSizeReport"];
export type DbSizeBoard = S["DbSizeBoard"];
export type DbSizeCategory = S["DbSizeCategory"];

export const STATUS_KEY = ["instance", "database"] as const;

/** Bytes in decimal units with one decimal: "512 B", "3.4 KB", "12.0 MB", "7.5 GB". */
export function formatSize(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v < 1_000) return `${v} B`;
  if (v < 1_000_000) return `${(v / 1_000).toFixed(1)} KB`;
  if (v < 1_000_000_000) return `${(v / 1_000_000).toFixed(1)} MB`;
  return `${(v / 1_000_000_000).toFixed(1)} GB`;
}

/** A fraction as a percent: one decimal under 10 %, whole above; "<0.1%" for a small share that is not zero. */
export function formatPercent(fraction: number): string {
  const p = Math.max(0, fraction) * 100;
  if (p === 0) return "0%";
  if (p < 0.1) return "<0.1%";
  if (p < 10) return `${p.toFixed(1)}%`;
  return `${Math.floor(p)}%`;
}

/** The share of `part` in `whole`, from 0 to 1. */
export function share(part: number, whole: number): number {
  return whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 0;
}

/** The usage bar: the used and free widths (percent of the limit, which add up to 100) and its color state. */
export function usageBar(size: number, limit: number): { used: number; free: number; state: "" | "warn" | "full" } {
  const used = share(size, limit) * 100;
  return { used, free: 100 - used, state: used >= 90 ? "full" : used >= 75 ? "warn" : "" };
}

/** The milestone marks on the bar: where each one is (percent of the bar) and its label. */
export function milestoneMarks(milestones: readonly number[]): { at: number; label: string }[] {
  return [...milestones].filter((m) => m > 0 && m < 1).sort((a, b) => a - b).map((m) => ({ at: m * 100, label: `${Math.round(m * 100)}%` }));
}

/** Boards largest first, then by name. */
export function sortBoards(boards: readonly DbSizeBoard[]): DbSizeBoard[] {
  return [...boards].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

/** The parts of the organization outside its boards, largest first, without the empty ones. */
export function sortCategories(categories: readonly DbSizeCategory[]): DbSizeCategory[] {
  return categories.filter((c) => c.bytes > 0).sort((a, b) => b.bytes - a.bytes);
}

/** The sum of every part of the report: equal to its `size_bytes`. */
export function reportTotal(r: DbSizeReport): number {
  return r.boards.reduce((a, b) => a + b.total, 0) + r.categories.reduce((a, c) => a + c.bytes, 0) + r.remainder_bytes;
}

/** "Items 1.2 MB · History 300.0 KB": a board's parts that are not empty. */
export function breakdownText(b: DbSizeBoard): string {
  const parts: [string, number][] = [["Items", b.items], ["History", b.history], ["Comments", b.comments], ["Other", b.other]];
  return parts.filter(([, n]) => n > 0).map(([label, n]) => `${label} ${formatSize(n)}`).join(" · ");
}

/** "12 items · 4 subitems", or "No items". */
export function itemsText(b: Pick<DbSizeBoard, "rows" | "subitems">): string {
  const words = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
  const parts = [b.rows ? words(b.rows, "item", "items") : "", b.subitems ? words(b.subitems, "subitem", "subitems") : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : "No items";
}

/** Why Refresh is off, or null when it works: a scan runs, or the last one started less than 10 minutes ago. */
/** One database of an organization whose workspaces have their own databases (`DbSizeStatus.databases`). */
export type DbSizePart = DbSizeStatus & { name: string };

/** The databases of a status, the fullest first. Empty for an organization with one database. */
export function databasesOf(s: DbSizeStatus & { databases?: DbSizePart[] }): DbSizePart[] {
  const list = s.databases ?? [];
  return list.length > 1 ? [...list].sort((a, b) => b.size_bytes - a.size_bytes) : [];
}

export function refreshBlocked(s: Pick<DbSizeStatus, "scanning" | "next_scan_at">, now = Date.now()): string | null {
  if (s.scanning) return "Measuring now.";
  if (!s.next_scan_at) return null;
  const ms = Date.parse(s.next_scan_at) - now;
  if (!(ms > 0)) return null;
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return `You can refresh again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

/** "Measuring… 25%": the share of the tables that the scan has read. */
export function progressText(p: DbSizeStatus["progress"]): string {
  if (!p || !(p.tables_total > 0)) return "Measuring…";
  return `Measuring… ${Math.min(99, Math.floor((p.tables_done / p.tables_total) * 100))}%`;
}
