/** The dependency menu of a Gantt bar: the keyboard's way to add and remove what a drag of the dot and a click on an
 *  arrow do. Pure: the chart passes its checks and writes. */
import type { MenuEntry } from "../components/ui/menu";
import type { GanttItem } from "./ganttLayout";

/** The most items "Waits for" lists: a menu is not a search. */
export const DEPENDENCY_CHOICES = 50;

export function dependencyEntries(item: GanttItem, items: Iterable<GanttItem>, byRow: Map<string, GanttItem>, opts: {
  canLink: (before: GanttItem, after: GanttItem) => boolean;
  add: (before: GanttItem, after: GanttItem) => void;
  remove: (before: GanttItem, after: GanttItem) => void;
}): MenuEntry[] {
  const choices = [...items].filter((b) => opts.canLink(b, item)).sort((a, b) => a.title.localeCompare(b.title)).slice(0, DEPENDENCY_CHOICES);
  const current = item.after.flatMap((id) => (byRow.has(id) ? [byRow.get(id)!] : []));
  return [
    { kind: "sub", label: "Add dependency", disabled: !choices.length,
      items: choices.map((b): MenuEntry => ({ label: b.title || "Untitled", onSelect: () => opts.add(b, item) })) },
    { kind: "sub", label: "Remove dependency", disabled: !current.length || !item.canEdit,
      items: current.map((b): MenuEntry => ({ label: b.title || "Untitled", onSelect: () => opts.remove(b, item) })) },
  ];
}
