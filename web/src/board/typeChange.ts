/** A change of a column's type that deletes values asks first (FieldDialog's Save). The server counts what the change
 *  would lose (`POST /fields/{id}/type-check`, with the type and config that the PATCH sends): values deleted, and values
 *  kept only in part. With neither, nothing is asked. */
import { api } from "../lib/api";
import type { components } from "../lib/api-types";

export type TypeChangeLoss = components["schemas"]["TypeChangeLoss"];

interface Question { title: string; description: string; confirm: string; danger: boolean }

const values = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "value" : "values"}`;

/** The danger dialog's text for a change that deletes values or keeps some only in part. */
export function typeLossQuestion(name: string, from: string, to: string, loss: TypeChangeLoss): Question {
  const parts: string[] = [];
  if (loss.lost) {
    const trash = loss.lost_in_trash ? ` (${loss.lost_in_trash.toLocaleString("en-US")} of them on items in the trash)` : "";
    const all = loss.lost === loss.values;
    parts.push(`${all ? `All ${values(loss.lost)}` : `${values(loss.lost)} of ${loss.values.toLocaleString("en-US")}`}${trash} cannot be kept in a ${to} column and will be deleted.`);
  }
  if (loss.changed) parts.push(`${values(loss.changed)} ${loss.changed === 1 ? "loses" : "lose"} part of ${loss.changed === 1 ? "its" : "their"} content.`);
  parts.push("This can't be undone.");
  return {
    title: `Change “${name}” from ${from} to ${to}?`,
    description: parts.join(" "),
    confirm: loss.lost ? `Delete ${values(loss.lost)} and change` : "Change type",
    danger: true,
  };
}

/** True when the change may go on: it loses nothing and keeps every value whole, or the person confirmed. */
export async function confirmTypeChange(opts: {
  field: { id: string; name: string; type: string };
  type: string;
  config: Record<string, unknown>;
  label: (typeKey: string) => string;
  confirm: (q: Question) => Promise<boolean>;
}): Promise<boolean> {
  const { field, type, config, label, confirm } = opts;
  const loss = await api.post<TypeChangeLoss>(`/fields/${field.id}/type-check`, { type, config });
  if (!loss.lost && !loss.changed) return true;
  return confirm(typeLossQuestion(field.name, label(field.type), label(type), loss));
}
