/** Example values for a column, as the API and inbound hooks accept them (see receive_hook in routes/integrations.py). */
import type { Board, Field, User } from "../lib/types";

/** A plausible value for a column. */
export function sampleValue(f: Field, board: Board, members: User[]): unknown {
  const labels: string[] = (f.config.options ?? []).map((o: { label: string }) => o.label);
  const today = new Date().toISOString().slice(0, 10);
  switch (f.type) {
    case "long_text": return "Longer notes";
    case "number": return 42;
    case "rating": return 3;
    case "time_tracking": return "1h 30m";
    case "checkbox": return true;
    case "date": return f.config.include_time ? `${today}T09:00:00Z` : today;
    case "single_select": return labels[0] ?? "Option";
    case "multi_select": return labels.length ? labels.slice(0, 2) : ["Tag"];
    case "people": return members[0]?.email ?? "someone@example.com";
    case "email": return "someone@example.com";
    case "phone": return "+1 555 0100";
    case "url": return "https://example.com";
    case "connection": {
      const target = board.linked_boards.find((b) => b.id === f.config.target_board_id);
      return `Title of a row in ${target?.name ?? "the connected board"}`;
    }
    default: return f.is_primary ? "New item" : "Example text";
  }
}

const SHORT: Record<string, (f: Field) => unknown> = {
  text: () => "Hello",
  single_select: (f) => f.config.options?.[0]?.label ?? "…",
  number: () => 1,
  date: () => "2026-01-31",
};

/** Up to three simple values (text, a select, a number, a date) for a short API example. */
export const shortSampleValues = (fields: Field[]) =>
  Object.fromEntries(fields.filter((f) => f.type in SHORT).slice(0, 3).map((f) => [f.name, SHORT[f.type](f)]));
