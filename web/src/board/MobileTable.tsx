/** The table view on a phone: a vertical tree like the item panel's subitems (SubitemTree), so nothing scrolls sideways.
 *  Groups fold; each item is a heading whose fields fold out under it, and its subitems open beneath as their own tree.
 *  Rows arrive filtered, searched and sorted as the table would show them. */
import { ChevronRightIcon, ListBulletIcon, PlusIcon } from "@radix-ui/react-icons";
import { useMemo, useState } from "react";
import { nativeContextMenu } from "../components/ui/menu";
import { Spinner } from "../components/ui/primitives";
import { canGroupBy } from "../fields/groups";
import { useCreateRow } from "../lib/hooks";
import type { Board, Field, Group, Row, TableConfig } from "../lib/types";
import { colorStyle, cx, isEnter } from "../lib/util";
import { CellEditProvider } from "./CellEditor";
import { findField, useBoardCtx } from "./context";
import { orderedFields, storedCollapsed, useStableFn } from "./gridShared";
import { ItemNode, SubitemTree } from "./SubitemTree";
import { isSearching, noMatchText, searchedGroups } from "./searchGroups";
import { valueGrouping } from "./valueGroups";

/** Items a group lists before "Show more". */
const PAGE = 50;

interface Section { group: Group | null; rows: Row[]; value?: boolean }

export function MobileTable({ board, rows, hidden, manualOrder = true, visibleGroupIds = null, layout, collapsedGroups, onCollapsedGroupsChange, search }: {
  board: Board; rows: Row[]; hidden?: string[]; manualOrder?: boolean; visibleGroupIds?: string[] | null; layout?: TableConfig;
  collapsedGroups?: string[]; onCollapsedGroupsChange?: (ids: string[]) => void;
  /** The search text that the rows already match: while it is set, a group without a matching item hides (as in BoardGrid). */
  search?: string;
}) {
  const ctx = useBoardCtx();
  const fields = useMemo(() => orderedFields(board, hidden), [board, hidden]);
  const flat = !!layout?.flat;
  const groupField = !flat && layout?.group_by ? board.fields.find((f) => f.id === layout.group_by && canGroupBy(f, (id) => findField(ctx, id))) : undefined;
  // The same sections as the table: value groups, one flat list, or the board's groups (the filters' visible ones).
  const all = useMemo((): Section[] => {
    if (groupField) {
      const g = valueGrouping(groupField, rows, ctx.members, (id) => findField(ctx, id));
      return g.groups.map((group) => ({ group, rows: g.rows.get(group.id)!, value: true }));
    }
    const all: (Group | null)[] = flat || board.kind === "subitems" || !board.groups.length ? [null] : board.groups;
    const by = new Map<string | null, Row[]>(all.map((g) => [g?.id ?? null, []]));
    for (const r of rows) by.get(all[0] === null ? null : by.has(r.group_id) ? r.group_id : all[0]!.id)!.push(r);
    if (manualOrder) for (const list of by.values()) list.sort((a, b) => a.position - b.position || a.number - b.number);
    return all.filter((g) => !g || !visibleGroupIds || visibleGroupIds.includes(g.id)).map((group) => ({ group, rows: by.get(group?.id ?? null)! }));
  }, [groupField, rows, ctx, flat, board, manualOrder, visibleGroupIds]);
  // During a search, only the sections with a matching item show (searchGroups.ts).
  const sections = useMemo(() => {
    const by = new Map(all.map((s) => [s.group?.id ?? null, s]));
    return searchedGroups(all.map((s) => s.group), (id) => by.get(id)?.rows.length ?? 0, search).map((g) => by.get(g?.id ?? null)!);
  }, [all, search]);

  // Groups fold as the view remembers (or this browser, as the table does); items start folded to their names.
  const [localFolded, setLocalFolded] = useState(() => new Set(board.groups.filter((g) => storedCollapsed(g.id)).map((g) => g.id)));
  const foldedGroups = collapsedGroups ? new Set(collapsedGroups) : localFolded;
  const foldGroup = (id: string) => {
    const next = new Set(foldedGroups);
    if (!next.delete(id)) next.add(id);
    if (onCollapsedGroupsChange) onCollapsedGroupsChange([...next]);
    else setLocalFolded(next);
  };
  const [openRows, setOpenRows] = useState<Set<string>>(() => new Set());
  const [openSubs, setOpenSubs] = useState<Set<string>>(() => new Set());
  const flip = (set: (f: (s: Set<string>) => Set<string>) => void) => (id: string) => set((s) => {
    const n = new Set(s);
    if (!n.delete(id)) n.add(id);
    return n;
  });
  const toggleRow = useStableFn(flip(setOpenRows));
  const toggleSubs = flip(setOpenSubs);
  const nests = board.kind === "board";

  return (
    <CellEditProvider>
      <div className="mobile-table">
        {sections.map(({ group, rows: list, value }) => (
          <MobileGroup key={group?.id ?? "all"} board={board} group={group} rows={list} fields={fields} byValue={!!value}
            folded={!!group && foldedGroups.has(group.id)} onFold={() => group && foldGroup(group.id)}
            renderRow={(r) => (
              <ItemNode key={r.id} row={r} fields={fields} folded={!openRows.has(r.id)} onToggle={toggleRow}
                extra={nests && (r.subitem_count || ctx.canEdit) ? (
                  <button className="row-count" data-open={openSubs.has(r.id)} onClick={() => toggleSubs(r.id)}
                    aria-label={`${openSubs.has(r.id) ? "Hide" : "Show"} subitems of ${r.title}`} title="Subitems">
                    <ListBulletIcon width={12} height={12} />{r.subitem_count || <PlusIcon width={11} height={11} />}
                  </button>
                ) : null}>
                {/* Below the fields too, so they open without going back up to the heading. */}
                {nests && openRows.has(r.id) && (r.subitem_count || ctx.canEdit) ? (
                  <button className="btn ghost sm mobile-subitems-toggle" onClick={() => toggleSubs(r.id)} aria-expanded={openSubs.has(r.id)}>
                    <ChevronRightIcon className={cx("mobile-group-chevron", openSubs.has(r.id) && "open")} />
                    {openSubs.has(r.id) ? "Hide subitems" : r.subitem_count ? `Show subitems (${r.subitem_count})` : "Add subitems"}
                  </button>
                ) : null}
                {openSubs.has(r.id) && <div className="mobile-subitems"><SubitemTree row={r} parentBoard={board} /></div>}
              </ItemNode>
            )} />
        ))}
        {isSearching(search) && !sections.length && <div className="empty" role="status">{noMatchText(search!)}</div>}
      </div>
    </CellEditProvider>
  );
}

function MobileGroup({ board, group, rows, fields, byValue, folded, onFold, renderRow }: {
  board: Board; group: Group | null; rows: Row[]; fields: Field[]; byValue: boolean; folded: boolean; onFold: () => void;
  renderRow: (r: Row) => React.ReactNode;
}) {
  const ctx = useBoardCtx();
  const [limit, setLimit] = useState(PAGE);
  return (
    <section className="mobile-group" style={colorStyle(group?.color)}>
      {group && (
        <button className="mobile-group-head" onClick={onFold} aria-expanded={!folded}>
          <ChevronRightIcon className={cx("mobile-group-chevron", !folded && "open")} />
          <span className="mobile-group-name truncate">{group.name}</span>
          <span className="tag">{rows.length}</span>
        </button>
      )}
      {!folded && (
        <div className="sub-tree mobile-group-rows">
          {rows.slice(0, limit).map(renderRow)}
          {rows.length > limit && (
            <button className="btn ghost sm" onClick={() => setLimit((n) => n + PAGE)}>Show more ({rows.length - limit} not shown)</button>
          )}
          {!rows.length && <div className="hint mobile-empty">No items</div>}
          {ctx.canEdit && !byValue && !ctx.full && <AddItem board={board} groupId={group?.id ?? null} primary={fields[0]} />}
        </div>
      )}
    </section>
  );
}

function AddItem({ board, groupId, primary }: { board: Board; groupId: string | null; primary: Field }) {
  const [value, setValue] = useState("");
  const create = useCreateRow(board.id);
  const submit = () => {
    const title = value.trim();
    if (!title) return;
    setValue("");
    // A refused create gives the typed name back, unless something new was typed meanwhile.
    create.mutate({ values: { [primary.id]: title }, group_id: groupId }, { onError: () => setValue((v) => v || title) });
  };
  return (
    <label className="sub-tree-add">
      {create.isPending ? <Spinner /> : <PlusIcon />}
      <input value={value} placeholder="Add item" onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => isEnter(e) && submit()}
        onBlur={submit} aria-label="New item name" {...nativeContextMenu} />
    </label>
  );
}
