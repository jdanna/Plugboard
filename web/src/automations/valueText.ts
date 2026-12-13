/** A "Set column value" step's value in words. The backend reads an option column's value as an option id or a label
 *  (a multi select splits it at commas), so a step saved through the API can hold "opt_13128425": show its label. */
import type { Field } from "../lib/types";

export function optionValueText(field: Field | undefined, text: string): string {
  const options: { id: string; label: string }[] | undefined = field?.config?.options;
  if (!Array.isArray(options) || !text) return text;
  const label = (s: string) => options.find((o) => o.id === s.trim())?.label;
  const whole = label(text);
  if (whole !== undefined) return whole;
  const parts = text.split(",");
  // Rejoin only when a part changed, so a label with a comma keeps its spelling.
  return parts.some((p) => label(p) !== undefined) ? parts.map((p) => label(p) ?? p.trim()).join(", ") : text;
}
