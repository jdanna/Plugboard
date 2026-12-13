import { CaretSortIcon, Cross2Icon, EyeNoneIcon, MixerHorizontalIcon, MixerVerticalIcon, PlusIcon } from "@radix-ui/react-icons";
import { Popover } from "radix-ui";
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { HoverScroll, PopoverBox } from "../components/ui/HoverScroll";
import { nativeContextMenu } from "../components/ui/menu";
import { Checkbox, Select } from "../components/ui/primitives";
import { SearchInput, useSearchShortcut } from "../components/ui/SearchInput";
import { filterOperators, holdsDates, relativeDay, relativeOperand } from "../fields/dates";
import { TypeIcon } from "../fields/icons";
import { filterFields, filterInput, hasValue } from "../fields/types";
import { useDebounced, useMeta } from "../lib/hooks";
import type { Board, Filter, ViewConfig } from "../lib/types";
import { cx, modShortcut } from "../lib/util";
import { BOARD_FULL_HINT } from "./context";

const NO_VALUE_OPS = ["empty", "not_empty"];
export const GROUP = "$group";
const GROUP_OPS = [{ key: "eq", label: "is" }, { key: "neq", label: "is not" }];

const isComplete = (f: Filter) =>
  NO_VALUE_OPS.includes(f.op) || (f.value !== undefined && f.value !== null && f.value !== "" && !(Array.isArray(f.value) && !f.value.length));

/** Split filters into OR-ed clauses of AND-ed filters (mirrors the backend's filter_clauses). */
function clauses(filters: Filter[]): Filter[][] {
  const out: Filter[][] = [[]];
  filters.forEach((f, i) => {
    if (i > 0 && f.join === "or") out.push([]);
    out[out.length - 1].push(f);
  });
  return out;
}

/** Filters still being filled in (no value yet) don't apply. They're dropped per clause, so a
 *  half-built OR branch is ignored rather than merged into its neighbor. */
export function activeFilters(filters: Filter[] = []): Filter[] {
  return clauses(filters)
    .map((c) => c.filter(isComplete))
    .filter((c) => c.length)
    .flatMap((c, ci) => c.map((f, i) => ({ ...f, join: i === 0 && ci > 0 ? "or" as const : "and" as const })));
}

/** The board's search box. It keeps what's typed to itself and reports it once typing pauses (250 ms), so a keystroke
 *  re-renders the box alone, not the board page; a value set from outside replaces the text. Keyed by board, so text
 *  typed just before opening another board isn't then reported to it. */
function BoardSearch({ value, onChange, inputRef }: { value: string; onChange: (q: string) => void; inputRef: Ref<HTMLInputElement> }) {
  const [text, setText] = useState(value);
  const reported = useRef(value);
  const settled = useDebounced(text, 250);
  useEffect(() => {
    if (value !== reported.current) setText((reported.current = value));
  }, [value]);
  useEffect(() => {
    if (settled !== reported.current) onChange((reported.current = settled));
  }, [settled]); // eslint-disable-line react-hooks/exhaustive-deps
  return <SearchInput ref={inputRef} title={`Search (${modShortcut("S")})`} value={text} onChange={setText} />;
}

/** Whether filter list `b` differs from `a` only in values typed into text boxes (FilterEditor's plain input): row queries
 *  then wait for typing to pause (`useSettled`), as search does, instead of asking at each keystroke. */
export function onlyTyped(board: Board | undefined, a: Filter[], b: Filter[]): boolean {
  if (!board || a.length !== b.length) return false;
  const known = filterFields(board, true);
  return b.some((f, i) => f.value !== a[i].value) && b.every((f, i) => {
    const o = a[i];
    if (f.field_id !== o.field_id || f.op !== o.op || (f.join ?? "and") !== (o.join ?? "and")) return false;
    if (f.value === o.value) return true;
    const field = known.find((x) => x.id === f.field_id);
    return f.field_id !== GROUP && !!field && typeof f.value === "string" && typeof o.value === "string"
      && filterInput(field.type) !== "options" && filterInput(field.type) !== "checkbox" && !holdsDates(field);
  });
}

/** Which groups a view's filters leave visible (null = all). */
export function visibleGroups(board: Board, filters: Filter[] = []): string[] | null {
  const groupClauses = clauses(activeFilters(filters)).map((c) => c.filter((f) => f.field_id === GROUP && f.value));
  if (!groupClauses.some((c) => c.length) || groupClauses.some((c) => !c.length)) return null;
  return board.groups
    .filter((g) => groupClauses.some((c) => c.every((f) => (f.op === "neq" ? g.id !== f.value : g.id === f.value))))
    .map((g) => g.id);
}

export function Toolbar({ board, config, setConfig, search, setSearch, canEdit, onAdd, full, hideColumns = true, extra, compact = false }: {
  board: Board; config: ViewConfig; setConfig: (c: ViewConfig) => void; search: string; setSearch: (s: string) => void; canEdit: boolean; onAdd: () => void;
  /** The board can't take more items: New item is off. */
  full?: boolean;
  /** Show the "Hide columns" control (table-like views). */
  hideColumns?: boolean;
  /** View-type specific controls, after the shared ones. */
  extra?: ReactNode;
  /** Phones: Filter, Sort, Hide and the view's controls go in one Options popover. */
  compact?: boolean;
}) {
  const filters = config.filters ?? [];
  const sort = config.sort ?? [];
  const hidden = config.hidden ?? [];
  const searchRef = useSearchShortcut();
  const controls = (
    <>
      <FilterPopover board={board} filters={filters} onChange={(f) => setConfig({ ...config, filters: f })} />
      <SortPopover board={board} sort={sort} onChange={(s) => setConfig({ ...config, sort: s })} />
      {hideColumns && <Popover.Root>
        <Popover.Trigger asChild>
          <button className={cx("btn sm", hidden.length > 0 && "active")}><EyeNoneIcon /> Hide{hidden.length ? ` · ${hidden.length}` : ""}</button>
        </Popover.Trigger>
        <Popover.Portal>
          <PopoverBox collisionPadding={8} className="popover" sideOffset={6} align="start">
            <div className="tag" style={{ marginBottom: 6 }}>Visible columns</div>
            <HoverScroll className="option-list" style={{ marginTop: 0 }}>
              {board.fields.filter((f) => !f.is_primary).map((f) => (
                <label key={f.id} className="option-btn" style={{ cursor: "pointer" }}>
                  <Checkbox checked={!hidden.includes(f.id)} onChange={(v) => setConfig({ ...config, hidden: v ? hidden.filter((x) => x !== f.id) : [...hidden, f.id] })} />
                  <TypeIcon type={f.type} icon={f.icon} /> {f.name}
                </label>
              ))}
            </HoverScroll>
          </PopoverBox>
        </Popover.Portal>
      </Popover.Root>}
      {extra}
    </>
  );
  const active = activeFilters(filters).length + sort.length + (hideColumns ? hidden.length : 0);
  return (
    <div className={cx("toolbar", compact && "compact")}>
      {canEdit && <button className="btn primary sm" onClick={onAdd} disabled={full} title={full ? BOARD_FULL_HINT : undefined}><PlusIcon /> New item</button>}
      {compact ? (
        <Popover.Root>
          <Popover.Trigger asChild>
            <button className={cx("btn sm", active > 0 && "active")}><MixerVerticalIcon /> Options{active ? ` · ${active}` : ""}</button>
          </Popover.Trigger>
          <Popover.Portal>
            <PopoverBox collisionPadding={8} className="popover toolbar-options" sideOffset={6} align="start">{controls}</PopoverBox>
          </Popover.Portal>
        </Popover.Root>
      ) : null}
      <BoardSearch key={board.id} inputRef={searchRef} value={search} onChange={setSearch} />
      {!compact && controls}
    </div>
  );
}

function FilterPopover({ board, filters, onChange }: { board: Board; filters: Filter[]; onChange: (f: Filter[]) => void }) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button className={cx("btn sm", activeFilters(filters).length > 0 && "active")}><MixerHorizontalIcon /> Filter{activeFilters(filters).length ? ` · ${activeFilters(filters).length}` : ""}</button>
      </Popover.Trigger>
      <Popover.Portal>
        <PopoverBox collisionPadding={8} className="popover wide filters" sideOffset={6} align="start">
          <FilterEditor board={board} filters={filters} onChange={onChange} />
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** A filter list for a board's rows: the toolbar's Filter popover, widgets' (in their menus), and automations' conditions
 *  and branch paths. `groupLabel` names the board's groups (a combine widget's are its boards); `title` heads the list
 *  (null: none) and `noun` names an entry. */
export function FilterEditor({ board, filters, onChange, groupLabel = "Group", title = "Show items that match", noun = "filter" }: {
  board: Board; filters: Filter[]; onChange: (f: Filter[]) => void; groupLabel?: string; title?: ReactNode; noun?: string;
}) {
  const meta = useMeta();
  const ops = (fid: string) => {
    if (fid === GROUP) return GROUP_OPS;
    const f = known.find((x) => x.id === fid);
    return filterOperators(f, meta.data?.field_types.find((t) => t.key === f?.type)?.operators ?? []);
  };
  const known = filterFields(board, true);
  const filterable = filterFields(board);
  const add = (join: "and" | "or") => {
    const f = filterable[0];
    onChange([...filters, { field_id: f.id, op: ops(f.id)[0]?.key ?? "eq", value: "", join }]);
  };
  const columnOptions = [
    ...(board.kind === "board" && board.groups.length > 1 ? [{ value: GROUP, label: groupLabel }] : []),
    ...filterable.map((f) => ({ value: f.id, label: f.name })),
  ];
  // A filter on a column deleted since matches nothing (as the server applies it): it shows, so it can be removed.
  const gone = filters.filter((x) => x.field_id !== GROUP && !known.some((f) => f.id === x.field_id)).map((x) => x.field_id);
  const options = (fid: string) => (gone.includes(fid) ? [...columnOptions, { value: fid, label: "Deleted column", disabled: true }] : columnOptions);
  return (
    <>
      {title && <div className="tag" style={{ marginBottom: 8 }}>{title}</div>}
      <div className="stack" style={{ gap: 8 }}>
        {filters.map((flt, i) => {
          const field = known.find((f) => f.id === flt.field_id);
          const set = (patch: Partial<Filter>) => onChange(filters.map((x, j) => (j === i ? { ...x, ...patch } : x)));
          return (
            <div key={i} className={cx("row filter-row", i > 0 && flt.join === "or" && "or-start")} style={{ flexWrap: "wrap" }}>
              {i === 0 ? <span className="filter-join hint">Where</span> : (
                <Select value={flt.join ?? "and"} onChange={(v) => set({ join: v as "and" | "or" })}
                  options={[{ value: "and", label: "and" }, { value: "or", label: "or" }]} className="filter-join" ariaLabel="Combine with previous filter" />
              )}
              <Select value={flt.field_id} onChange={(v) => set({ field_id: v, op: ops(v)[0]?.key ?? "eq", value: v === GROUP ? board.groups[0]?.id : "" })}
                options={options(flt.field_id)} style={{ width: 160 }} ariaLabel="Column" />
              <Select value={flt.op} onChange={(v) => set({ op: v })} options={ops(flt.field_id).map((o) => ({ value: o.key, label: o.label }))} style={{ width: 150 }} ariaLabel="Condition" />
              {!NO_VALUE_OPS.includes(flt.op) && (
                flt.field_id === GROUP ? (
                  <Select value={flt.value} onChange={(v) => set({ value: v })} options={board.groups.map((g) => ({ value: g.id, label: g.name }))} style={{ width: 150 }} ariaLabel="Value" />
                ) : field && filterInput(field.type) === "options" ? (
                  <Select value={flt.value} onChange={(v) => set({ value: v })} options={(field.config.options ?? []).map((o: any) => ({ value: o.id, label: o.label }))} style={{ width: 150 }} ariaLabel="Value" />
                ) : field && filterInput(field.type) === "checkbox" ? (
                  <Select value={String(flt.value ?? "true")} onChange={(v) => set({ value: v === "true" })} options={[{ value: "true", label: "Checked" }, { value: "false", label: "Unchecked" }]} style={{ width: 150 }} ariaLabel="Value" />
                ) : field && holdsDates(field) ? (
                  <DayInput value={flt.value} onChange={(v) => set({ value: v })} />
                ) : (
                  <input className="input" style={{ width: 150, flex: 1 }} {...nativeContextMenu} value={flt.value ?? ""} onChange={(e) => set({ value: e.target.value })}
                    placeholder="Value" aria-label="Value" />
                )
              )}
              <button className="btn ghost icon sm" onClick={() => onChange(filters.filter((_, j) => j !== i))} aria-label={`Remove ${noun}`}><Cross2Icon /></button>
            </div>
          );
        })}
        <div className="row">
          {filters.length === 0 ? (
            <button className="btn sm" onClick={() => add("and")}><PlusIcon /> Add {noun}</button>
          ) : (
            <>
              <button className="btn sm" onClick={() => add("and")} title="Narrow down: items must also match this"><PlusIcon /> And</button>
              <button className="btn sm" onClick={() => add("or")} title="Widen: items matching this are shown too"><PlusIcon /> Or</button>
            </>
          )}
          {filters.length > 0 && <button className="btn ghost sm" onClick={() => onChange([])}>Clear</button>}
        </div>
      </div>
    </>
  );
}

const DAY_MODES = [{ value: "date", label: "exact date" }, { value: "today", label: "today" }, { value: "ago", label: "days ago" },
  { value: "ahead", label: "days from now" }];

/** A date filter's value: a day, or one counted from today (`relativeDay`), which the server reads where the viewer is. */
function DayInput({ value, onChange }: { value: unknown; onChange: (v: string) => void }) {
  const offset = relativeDay(value);
  const mode = offset === null ? "date" : offset === 0 ? "today" : offset < 0 ? "ago" : "ahead";
  const days = Math.abs(offset ?? 0) || 1;
  const setMode = (m: string) => onChange(m === "date" ? "" : m === "today" ? "today" : relativeOperand(m === "ago" ? -days : days));
  return (
    // As wide as its parts need (the row wraps it onto a line of its own when they don't fit), never squeezed so they spill out.
    <span className="row" style={{ gap: 6, flex: 1, minWidth: mode === "date" ? 276 : mode === "today" ? 130 : 206 }}>
      {(mode === "ago" || mode === "ahead") && (
        <input className="input" type="number" min={1} max={9999} style={{ width: 70 }} value={days} aria-label="Days"
          onChange={(e) => onChange(relativeOperand(Math.min(9999, Math.max(1, Math.trunc(Number(e.target.value)) || 1)) * (mode === "ago" ? -1 : 1)))} />
      )}
      <Select value={mode} onChange={setMode} options={DAY_MODES} style={{ width: 130 }} ariaLabel="Which day" />
      {mode === "date" && (
        <input className="input" style={{ width: 150, minWidth: 140, flex: 1 }} {...nativeContextMenu} type="date" value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)} />
      )}
    </span>
  );
}

function SortPopover({ board, sort, onChange }: { board: Board; sort: NonNullable<ViewConfig["sort"]>; onChange: (s: NonNullable<ViewConfig["sort"]>) => void }) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button className={cx("btn sm", sort.length > 0 && "active")}><CaretSortIcon /> Sort{sort.length ? ` · ${sort.length}` : ""}</button>
      </Popover.Trigger>
      <Popover.Portal>
        <PopoverBox collisionPadding={8} className="popover wide" sideOffset={6} align="start">
          <SortEditor board={board} sort={sort} onChange={onChange} />
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** A sort list for a board's rows: the toolbar's Sort popover, and widgets'. `hint` says what the order affects. `meta`: items'
 *  own times and authors (ROW_META) are offered too, as filters offer them; not for a combined board, whose columns are its own. */
export function SortEditor({ board, sort, onChange, hint = "Sorting overrides manual drag order.", meta = true }: {
  board: Board; sort: NonNullable<ViewConfig["sort"]>; onChange: (s: NonNullable<ViewConfig["sort"]>) => void; hint?: string; meta?: boolean;
}) {
  const sortable = meta ? filterFields(board) : board.fields.filter((f) => hasValue(f.type));
  // A saved sort on an item's own time stays readable once a column of that type shows it too.
  const known = meta ? filterFields(board, true) : sortable;
  const options = (fid: string) => [...sortable, ...known.filter((f) => f.id === fid && !sortable.some((x) => x.id === fid))].map((f) => ({ value: f.id, label: f.name }));
  return (
    <div className="stack" style={{ gap: 8 }}>
      {sort.map((s, i) => (
        <div key={i} className="row">
          <Select value={s.field_id} onChange={(v) => onChange(sort.map((x, j) => (j === i ? { ...x, field_id: v } : x)))}
            options={options(s.field_id)} style={{ flex: 1 }} ariaLabel="Column" />
          <Select value={s.dir} onChange={(v) => onChange(sort.map((x, j) => (j === i ? { ...x, dir: v as "asc" | "desc" } : x)))}
            options={[{ value: "asc", label: "Ascending" }, { value: "desc", label: "Descending" }]} style={{ width: 140 }} ariaLabel="Direction" />
          <button className="btn ghost icon sm" onClick={() => onChange(sort.filter((_, j) => j !== i))} aria-label="Remove sort"><Cross2Icon /></button>
        </div>
      ))}
      <div className="row">
        <button className="btn sm" onClick={() => onChange([...sort, { field_id: sortable[0].id, dir: "asc" }])}><PlusIcon /> Add sort</button>
        {sort.length > 0 && <button className="btn ghost sm" onClick={() => onChange([])}>Clear</button>}
      </div>
      <p className="hint">{hint}</p>
    </div>
  );
}
