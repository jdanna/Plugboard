/** Boards in one table (correlate.ts pairs them): a line per item of the primary board with its columns, then each other
 *  board's matching items and their columns, one under another in the same cell, or (`summarize`) its columns'
 *  calculations over those items. One-to-one links read as a plain joined table; one-to-many keep the primary item once
 *  (a client with its people), never repeated per match. Checkboxes, selects and buttons work in place; other columns
 *  change in the item. */
import { PlusIcon } from "@radix-ui/react-icons";
import { useMemo, useState, type MouseEvent } from "react";
import { CellEditor } from "../board/CellEditor";
import { BoardContext, boardCtxValue, useRowParam, type BoardCtx } from "../board/context";
import { SUMMARY_LABELS, summaryOp, summaryValue, type SummaryOp } from "../board/summary";
import { useToast } from "../components/ui/toast";
import { Field as FormField, Segmented, Select, Skeleton, SwitchRow } from "../components/ui/primitives";
import { boardLookup, cellText } from "../fields/text";
import { fieldUI } from "../fields/registry";
import { hasValue, isClickable, isMultiValued } from "../fields/types";
import { viewFor } from "../fields/views";
import { useWorkspace } from "../layout/workspace";
import { useBoard, useMembers } from "../lib/hooks";
import type { Board, Field, Row } from "../lib/types";
import { copy, cx } from "../lib/util";
import { sourceColumns, type SourceRows } from "./chartData";
import { connections, correlateAll, linkOf, unmatched, type Linked } from "./correlate";
import { NewItemDialog } from "./CorrelateNew";
import { useFrame, useWidgetSearch, WidgetFrame } from "./frame";
import { boardsTitle, ColumnList, ColumnSelect, MissingHint, SourceList, sourcesFailed, SummaryColumns, useSources, useSourceControls, useWidgetSettings, type SetupProps } from "./sources";
import { COUNT, type CorrelateWidget, type Source } from "./types";

const PAGE = 100;
/** The primary board and up to three others. */
const MAX_BOARDS = 4;

/** A table line: a primary item with its matches on each other board, or (searching, with unmatched items shown) an
 *  other board's item matching none, alone in that board's columns. */
type TableLine = { row: Row | null; matches: Row[][] };

const shownFields = (d: SourceRows | undefined) => (d ? sourceColumns(d) : []);

/** A summarized board's column: a calculation over each line's matches (`field` null: how many there are). Each column's
 *  calculation is picked once, over all the board's items, so every line shows the same one. */
interface SumColumn { key: string; name: string; title: string; field: Field | null; op: SummaryOp }
function sumColumns({ source, board, rows }: SourceRows): SumColumn[] {
  return (source.fields ?? []).flatMap((key): SumColumn[] => {
    if (key === COUNT) return [{ key, name: "Items", title: "Number of matching items", field: null, op: "count" }];
    const f = board.fields.find((x) => x.id === key);
    if (!f) return [];
    const op = summaryOp(f, rows, source.ops?.[key]);
    return [{ key, name: f.name, title: `${SUMMARY_LABELS[op]} of ${f.name}`, field: f, op }];
  });
}

export function CorrelateWidgetView({ widget }: { widget: CorrelateWidget }) {
  const ws = useWorkspace();
  const members = useMembers(ws?.id);
  const { openRow } = useRowParam();
  const { onChange, editable } = useFrame();
  const search = useWidgetSearch("Search");
  const { data, loading, missing, error: loadError, retry } = useSources(widget.sources);
  const settings = useWidgetSettings(widget, CorrelateSetup);
  const controls = useSourceControls(widget, data, { sort: true });
  const primary = data[0]?.source === widget.sources[0] ? data[0] : undefined;
  const ctxs = useMemo(() => new Map(data.map((d) => [d, boardCtxValue(d.board, ws, members.data, openRow)])), [data, ws, members.data, openRow]);
  const pctx = primary && ctxs.get(primary);
  // Each other board with its link to the primary; one whose linking column was deleted since is left out.
  const others = useMemo(() => (primary ? data.slice(1).map((d) => ({ data: d, link: linkOf(primary, d) })) : []), [primary, data]);
  const linked = useMemo(() => others.filter((o): o is Linked => !!o.link), [others]);
  const broken = others.filter((o) => !o.link).map((o) => o.data.board.name);
  const joined = useMemo(() => (primary && linked.length ? correlateAll(primary, linked, members.data ?? [], !!widget.matched_only) : []),
    [primary, linked, members.data, widget.matched_only]);
  // Search keeps the lines showing the text in any column shown, any board's listed items. Unless only matches show, it also finds
  // the other boards' items no primary item matched, on lines of their own.
  const lines = useMemo((): TableLine[] => {
    const needle = search.q.toLowerCase();
    if (!needle || !primary) return joined;
    const text = (d: SourceRows, r: Row) => shownFields(d).map((f) => (f.is_primary ? r.title : cellText(f, r.values[f.id], members.data ?? [],
      boardLookup(d.board)))).join(" ").toLowerCase();
    const found = joined.filter((l) => text(primary, l.row).includes(needle)
      || l.matches.some((m, j) => !linked[j].data.source.summarize && m.some((r) => text(linked[j].data, r).includes(needle))));
    if (widget.matched_only) return found;
    return [...found, ...linked.flatMap((o, j) => (o.data.source.summarize ? [] : unmatched(joined.map((l) => l.matches[j]), o.data))
      .filter((r) => text(o.data, r).includes(needle))
      .map((r) => ({ row: null, matches: linked.map((_, k) => (k === j ? [r] : [])) })))];
  }, [joined, search.q, primary, linked, members.data, widget.matched_only]);
  const [limit, setLimit] = useState(PAGE);
  // The New item dialog, open; from a line's right-click, with the line and the board clicked over (0: the primary).
  const [creating, setCreating] = useState<{ parent?: { line: TableLine; board: number } } | null>(null);
  const canCreate = !!(pctx?.canEdit && linked.length);
  const pf = shownFields(primary), cols = linked.map((o) => shownFields(o.data));
  const sums = useMemo(() => linked.map((o) => (o.data.source.summarize ? sumColumns(o.data) : null)), [linked]);
  const width = (j: number) => sums[j]?.length ?? cols[j].length;
  // The line right-clicked, with the board whose columns were under the pointer (0: the primary's, j + 1: other board j's).
  const parentAt = (target: Element | null) => {
    const line = lines[Number(target?.closest("tr[data-line]")?.getAttribute("data-line"))];
    const board = target?.closest("td[data-board]")?.getAttribute("data-board");
    return line ? { line, board: board == null ? 0 : Number(board) + 1 } : undefined;
  };
  const matched = lines.filter((l) => l.row && l.matches.some((m) => m.length)).length;
  return (
    <WidgetFrame search={search} className="correlate-widget"
      title={primary && linked.length ? `${primary.board.name} × ${boardsTitle(linked.map((o) => o.data.board), "")}` : "Correlate"}
      hint={primary ? `${lines.length} · ${matched} matched` : undefined}
      actions={canCreate && (
        <button className="btn ghost icon sm" title="New item" aria-label="New item" onClick={() => setCreating({})}><PlusIcon /></button>
      )}
      menu={(target) => [canCreate && { label: "New item", icon: <PlusIcon />, onSelect: () => setCreating({ parent: parentAt(target) }) }, ...controls.entries, settings.entry,
        editable && { kind: "check", label: "Only items with a match", checked: !!widget.matched_only, onChange: (v) => onChange({ matched_only: v }, true) },
        { kind: "separator" }]}>
      {loading ? <Skeleton rows={Math.max(2, widget.h - 4)} /> : !primary || !others.length || !pctx ? (
        sourcesFailed(loadError) ? <MissingHint count={missing} error={loadError} retry={retry} />
          : <p className="hint">{missing ? "The boards this widget reads couldn't be loaded." : "…"}</p>
      ) : !linked.length ? (
        <p className="hint">The column linking these boards has been deleted. Choose another in the widget's settings.</p>
      ) : (
        <>
          {broken.length > 0 && (
            <p className="hint">The column linking {broken.join(" and ")} has been deleted. Choose another in the widget's settings.</p>
          )}
          <MissingHint count={missing} error={loadError} retry={retry} />
          <table className={cx("corr-table snap-table", [...pf, ...cols.flatMap((fs, j) => (sums[j] ? [] : fs))].some(fills) && "corr-stretch")}>
            <thead>
              <tr className="corr-boards">
                {pf.length > 0 && <th colSpan={pf.length}>{primary.board.name}</th>}
                {linked.map((o, j) => width(j) > 0 && <th key={j} colSpan={width(j)} className="corr-other">{o.data.board.name}</th>)}
              </tr>
              <tr>
                {pf.map((f) => <th key={f.id}>{f.name}</th>)}
                {cols.map((fs, j) => sums[j]?.map((c, i) => <th key={`${j}:${c.key}`} className={cx(i === 0 && "corr-other")} title={c.title}>{c.name}</th>)
                  ?? fs.map((f, i) => <th key={`${j}:${f.id}`} className={cx(i === 0 && "corr-other")}>{f.name}</th>))}
              </tr>
            </thead>
            <tbody>
              {lines.slice(0, limit).map(({ row, matches }, n) => (
                <tr key={row?.id ?? `other-${matches.findIndex((m) => m.length)}-${matches.flat()[0].id}`} data-line={n}>
                  {pf.map((f, i) => <td key={f.id} className={cx(prose(f) && "corr-prose", fills(f) && "corr-fill")}>{row ? <Cell ctx={pctx} field={f} rows={[row]} openRow={openRow} /> : i === 0 && <span className="subtle">—</span>}</td>)}
                  {cols.map((fs, j) => sums[j]?.map((c, i) => (
                    <td key={`${j}:${c.key}`} className={cx("corr-sum", i === 0 && "corr-other")} data-board={j}>
                      {row && <SumCell ctx={ctxs.get(linked[j].data)!} column={c} rows={matches[j]} />}
                    </td>
                  )) ?? fs.map((f, i) => (
                    <td key={`${j}:${f.id}`} className={cx(i === 0 && "corr-other", prose(f) && "corr-prose", fills(f) && "corr-fill")} data-board={j}>
                      {matches[j].length ? <Cell ctx={ctxs.get(linked[j].data)!} field={f} rows={matches[j]} openRow={openRow} />
                        : i === 0 && <span className="subtle">—</span>}
                    </td>
                  )))}
                </tr>
              ))}
            </tbody>
          </table>
          {lines.length > limit && (
            <button className="btn ghost sm widget-more" onClick={() => setLimit((n) => n + PAGE)}>Show more ({lines.length - limit} not shown)</button>
          )}
        </>
      )}
      {settings.dialog}
      {controls.popover}
      {creating && primary && pctx && linked.length > 0 && (
        <NewItemDialog primary={primary} others={linked} ctx={(d) => ctxs.get(d)!} members={members.data ?? []} parent={creating.parent}
          onClose={() => setCreating(null)} />
      )}
    </WidgetFrame>
  );
}

const ItemLink = ({ row, openRow }: { row: Row; openRow: (id: string) => void }) => (
  <button className="corr-item truncate" onClick={() => openRow(row.id)}>{row.title || "Untitled"}</button>
);

/** Edited in place here: checkboxes, selects and buttons (`FieldUI.inline`, clickable types). Lists keep to one line ("+N"). */
const inline = (f: Field) => !f.is_primary && (!!fieldUI(f.type).inline || isClickable(f.type));

/** Text and long text columns take the width the others leave before they're cut off (other columns: their widest value, capped). */
const prose = (f: Field) => !f.is_primary && !!fieldUI(f.type).prose;

/** Columns that stretch into the room the widget has spare: the item name, text, and what reads as text (references,
 *  integration records). The others keep to their widest value. */
const fills = (f: Field) => f.is_primary || prose(f) || !!fieldUI(f.type).wide;

/** One column's values for these rows, a line each (so the other board's matches line up across its columns). The item
 *  name opens the item. A click on a value not edited here copies all of it (long text shows only its first line); links and
 *  buttons in it still work, and text selected by dragging stays selected. */
function Cell({ ctx, field, rows, openRow }: { ctx: BoardCtx; field: Field; rows: Row[]; openRow: (id: string) => void }) {
  const View = viewFor(field.type);
  const copies = !field.is_primary && !inline(field);
  const toast = useToast();
  const copyValue = (e: MouseEvent<HTMLElement>, r: Row) => {
    const text = cellText(field, r.values[field.id], ctx.members, boardLookup(ctx.board));
    if (!text || !window.getSelection()?.isCollapsed || (e.target as Element).closest("a, button")) return;
    copy(text).then(() => toast.info("Copied"), () => toast.error("Couldn't copy"));
  };
  return (
    <BoardContext.Provider value={ctx}>
      {rows.map((r) => (
        <div key={r.id} className={cx("corr-line", copies && "corr-copy")} onClick={copies ? (e) => copyValue(e, r) : undefined}>
          {field.is_primary ? <ItemLink row={r} openRow={openRow} />
            : inline(field) ? <CellEditor field={field} row={r} mode={isMultiValued(field.type) ? "grid" : "panel"} />
            : <View field={field} value={r.values[field.id]} rowId={r.id} />}
        </div>
      ))}
    </BoardContext.Provider>
  );
}

/** A calculation over a line's matches; none shows a dash. */
function SumCell({ ctx, column: { field, op }, rows }: { ctx: BoardCtx; column: SumColumn; rows: Row[] }) {
  const value = !field ? <span className="num">{rows.length}</span> : rows.length ? summaryValue(op, field, rows, ctx) : null;
  return <div className="corr-line">{value ?? <span className="subtle">—</span>}</div>;
}

const MATCH = "match";

/** How another board links to the primary: connection columns either way, or matching values. */
function LinkSetup({ primary, other, source, onChange }: { primary: Board; other: Board; source: Source; onChange: (patch: Partial<Source>) => void }) {
  const { forward, backward } = connections(primary, other);
  const value = source.key && source.link ? MATCH : source.link ? `p:${source.link}` : source.key ? `o:${source.key}` : undefined;
  const firstText = (b: Board) => b.fields.find((f) => f.is_primary)?.id ?? null;
  return (
    <>
      <div className="widget-setup-link">
        <FormField label="Linked by" hint={forward.length + backward.length ? undefined : "These boards aren't connected: match items by a column's values instead."}>
          <Select value={value} placeholder="Choose how items match"
            options={[
              ...forward.map((f) => ({ value: `p:${f.id}`, label: `${f.name} (on ${primary.name})` })),
              ...backward.map((f) => ({ value: `o:${f.id}`, label: `${f.name} (on ${other.name})` })),
              { value: MATCH, label: "The same value in a column of each" },
            ]}
            onChange={(v) => onChange(v === MATCH ? { link: firstText(primary), key: firstText(other) }
              : v.startsWith("p:") ? { link: v.slice(2), key: null } : { link: null, key: v.slice(2) })} />
        </FormField>
      </div>
      {value === MATCH && (
        <div className="source-fields">
          <FormField label={`${primary.name} column`}>
            <ColumnSelect board={primary} value={source.link} filter={(f) => hasValue(f.type)} onChange={(link) => onChange({ link })} />
          </FormField>
          <FormField label={`${other.name} column`}>
            <ColumnSelect board={other} value={source.key} filter={(f) => hasValue(f.type)} onChange={(key) => onChange({ key })} />
          </FormField>
        </div>
      )}
    </>
  );
}

const SHOW = [{ value: "items", label: "Each matching item" }, { value: "summary", label: "A summary of them" }] as const;

export function CorrelateSetup({ widget, onChange }: SetupProps<CorrelateWidget>) {
  const set = (patch: Partial<CorrelateWidget>) => onChange({ ...widget, ...patch });
  const primary = useBoard(widget.sources[0]?.board_id).data;
  return (
    <div className="stack">
      <p className="hint" style={{ margin: 0 }}>
        Each item of the primary board shows once, with each other board's matching items beside it (or a summary of them): a client with its people and its invoices, say.
      </p>
      <SourceList sources={widget.sources} min={2} max={MAX_BOARDS} fixed={1} movable filters labels={["Primary board", ...Array<string>(MAX_BOARDS - 1).fill("Other board")]}
        start={(board, source) => ({ fields: source.summarize ? [COUNT] : board.fields.filter((f) => f.is_primary).map((f) => f.id) })}
        // Links name the primary's columns: another primary starts them over.
        onChange={(sources) => set({ sources: sources[0]?.board_id === widget.sources[0]?.board_id ? sources : sources.map((s) => ({ ...s, key: null, link: null })) })}>
        {(board, source, setSource, i) => (
          <>
            {i > 0 && (
              <FormField label="Show">
                <Segmented label="Show" value={source.summarize ? "summary" : "items"} options={SHOW}
                  // Each starts over with its own columns: the item name, or the number of items.
                  onChange={(v) => setSource(v === "summary" ? { summarize: true, fields: [COUNT], ops: {} }
                    : { summarize: false, fields: board.fields.filter((f) => f.is_primary).map((f) => f.id), ops: {} })} />
              </FormField>
            )}
            {source.summarize && i > 0 ? <SummaryColumns board={board} source={source} set={setSource} movable /> : (
              <ColumnList board={board} value={source.fields ?? []} filter={(f) => hasValue(f.type) || isClickable(f.type)} movable addLabel="Add a column to show"
                onChange={(fields) => setSource({ fields })} />
            )}
            {i > 0 && primary && <LinkSetup primary={primary} other={board} source={source} onChange={setSource} />}
          </>
        )}
      </SourceList>
      <SwitchRow label="Only items with a match" hint="Leave out primary items with nothing on the other boards."
        checked={!!widget.matched_only} onChange={(matched_only) => set({ matched_only })} />
    </div>
  );
}
