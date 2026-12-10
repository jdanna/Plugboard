/** Groups during a search. The server decides which items match (`q` of the row query, which also finds an item through
 *  its subitems); the views get only those items. While a search text is set, a group without a matching item hides, so
 *  one found item does not get lost among many empty groups. Without a search, every group shows as before. Filters do
 *  not hide groups this way: only a filter on the group itself does (Toolbar `visibleGroups`). Pure. */

/** Whether `search` is a search text that narrows the items. */
export const isSearching = (search: string | null | undefined): boolean => !!search?.trim();

/** The groups to show: all of `groups` without a search; during a search, only those with at least one item.
 *  `count` gives the number of items a group shows (`null`: the one list of a table without groups). */
export function searchedGroups<G extends { id: string } | null>(groups: G[], count: (id: string | null) => number, search: string | null | undefined): G[] {
  if (!isSearching(search)) return groups;
  const shown = groups.filter((g) => count(g?.id ?? null) > 0);
  // Without a change, the same list: memoized sections and effects then see no change.
  return shown.length === groups.length ? groups : shown;
}

/** The text a view shows when a search matches no item of the board. */
export const noMatchText = (search: string): string => `No items match “${search.trim()}”.`;

/** Why a view does not let people reorder its groups now, or null when it does. During a search some groups hide, and a
 *  move next to a shown group would also pass groups that people cannot see. */
export const groupReorderBlocked = (search: string | null | undefined): string | null =>
  isSearching(search) ? "Clear the search to reorder groups" : null;
