/** "Empty trash" (`DELETE /workspaces/{id}/trash`, workspace admins): from the Trash dialog and from Settings →
 *  Organization → Database size. A danger confirmation comes first. */
import { useConfirm } from "../components/ui/confirm";
import { api } from "../lib/api";
import { useApiAction } from "../lib/hooks";
import type { components } from "../lib/api-types";

export type EmptiedTrash = components["schemas"]["EmptiedTrash"];

const words = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** What went, in words: "Deleted 2 boards, 1 notebook and 14 items and subitems for good." */
export function emptiedText(out: EmptiedTrash): string {
  const parts = [
    out.boards ? words(out.boards, "board", "boards") : "",
    out.notebooks ? words(out.notebooks, "notebook", "notebooks") : "",
    out.panes ? words(out.panes, "pane", "panes") : "",
    // The count holds the subitems that were trashed with their items too.
    out.items ? words(out.items, "item or subitem", "items and subitems") : "",
  ].filter(Boolean);
  if (!parts.length) return out.more ? "Nothing was deleted yet. Try again." : "The trash was already empty.";
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `Deleted ${list} for good.${out.more ? " The trash still holds more: empty it again." : ""}`;
}

/** Calls that one empty makes at most. One call deletes at most 50 boards or 10,000 items (the server's limit). */
export const MAX_CALLS = 200;

/** Empty the trash, one bounded call after the other while the server answers `more`. The counts add up. */
export async function emptyAll(workspaceId: string): Promise<EmptiedTrash> {
  const sum: EmptiedTrash = { boards: 0, notebooks: 0, panes: 0, items: 0, more: false };
  for (let i = 0; i < MAX_CALLS; i++) {
    const out = await api.del<EmptiedTrash>(`/workspaces/${workspaceId}/trash`);
    sum.boards += out.boards;
    sum.notebooks += out.notebooks;
    sum.panes += out.panes;
    sum.items += out.items;
    sum.more = out.more;
    if (!out.more) break;
  }
  return sum;
}

/** The query keys that change when a trash is emptied. */
export const emptiedKeys = (workspaceId: string) => [["trash", workspaceId], ["instance", "database"]];

/** Asks first, then empties the workspace's trash. Resolves to the counts, or undefined when the person cancels or the
 *  request fails (the failure has its toast). */
export function useEmptyTrash() {
  const confirm = useConfirm();
  const run = useApiAction();
  return async (workspace: { id: string; name: string }): Promise<EmptiedTrash | undefined> => {
    if (!(await confirm({
      title: `Empty the trash of “${workspace.name}”?`, danger: true, confirm: "Empty trash",
      description: "Every board, notebook, pane and item in this trash is deleted for good. It can't be undone. Private pages of other members stay in the trash.",
    }))) return undefined;
    return run(() => emptyAll(workspace.id), { failed: "Couldn't empty the trash", ok: emptiedText, invalidate: emptiedKeys(workspace.id) });
  };
}
