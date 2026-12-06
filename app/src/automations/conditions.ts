/** Automation conditions (automations/conditions.py). */
import type { Row } from "../models";
import { GROUP_TOKEN, activeClauses, dayOperand, groupMatches, metaField } from "../services/filters";
import type { DataGraph } from "../services/graph";

export type Condition = Record<string, any>;

/** Python's repr() of a condition's value, for the reason a run was skipped. */
function repr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "string") return `'${v}'`;
  if (Array.isArray(v)) return `[${v.map(repr).join(", ")}]`;
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** Conditions are a filter list: runs of AND-ed conditions joined by "or", half-built ones ignored, as views' filters
 *  (`filters.activeClauses`). Returns [ok, reason]; the reason names what failed in the last clause tried. */
export function checkConditions(graph: DataGraph, row: Row, conditions: Condition[] | null | undefined): [boolean, string] {
  const clauses = activeClauses(conditions ?? []);
  let reason = "";
  for (const c of clauses) {
    const [ok, why] = clause(graph, row, c);
    if (ok) return [true, ""];
    reason = why;
  }
  return [!clauses.length, reason];
}

function clause(graph: DataGraph, row: Row, conditions: Condition[]): [boolean, string] {
  for (const cond of conditions) {
    const op: string = cond.op || "eq";
    if (cond.field_id === GROUP_TOKEN) {
      if (!groupMatches(row, op, cond.value)) return [false, "Condition not met: group"];
      continue;
    }
    const f = metaField(row.board_id, String(cond.field_id || "")) ?? graph.field(cond.field_id);
    if (!f || f.board_id !== row.board_id) return [false, "Condition column no longer exists"];
    const ok = graph.ftype(f).matches(graph.value(row, f), op, dayOperand(f, op, cond.value, graph.tz), graph);
    if (!ok) return [false, `Condition not met: ${f.name} ${op} ${repr(cond.value)}`];
  }
  return [true, ""];
}
