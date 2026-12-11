/** What GitHub did not apply of a write (review finding B14). GitHub drops some values without an error: an assignee
 *  who cannot be assigned (no access to the repository), an issue type that the organization does not have. The steps
 *  compare the record read again after the write with what they asked, and the run log names what is missing. */
import type { RecordData } from "../base";
import { listField, splitList } from "./status";

const lower = (v: unknown) => String(v ?? "").trim().toLowerCase();

/** The values of `asked` that the record `after` does not show: `{ not_applied: { assignees: [...], type: "..." } }`,
 *  or {} when all show. Only the keys GitHub can drop without an error are checked. */
export function notApplied(asked: Record<string, unknown>, after: RecordData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const people = [...splitList(asked.assignees_add), ...(asked.assignees !== undefined ? splitList(asked.assignees) : [])];
  if (people.length) {
    const have = new Set(listField(after.fields, "assignees").map(lower));
    const lost = people.filter((p) => !have.has(lower(p)));
    if (lost.length) out.assignees = lost;
  }
  const type = String(asked.type ?? "").trim();
  if (type && lower(after.fields.type) !== type.toLowerCase()) out.type = type;
  return Object.keys(out).length ? { not_applied: out, not_applied_reason: "GitHub did not apply these values (no access, or not known to the repository)" } : {};
}
