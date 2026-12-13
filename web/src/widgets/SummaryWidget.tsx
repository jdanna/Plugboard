/** Summary rows: for each board, the summary row's calculations of the columns picked, side by side, and the widget's
 *  formula tiles (widgets/FormulaTiles.tsx), which the server computes. */
import { ArrowDownIcon, ArrowUpIcon, Cross2Icon, PlusIcon } from "@radix-ui/react-icons";
import { useQueries } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { BoardContext, useBoardCtxValue, useRowParam } from "../board/context";
import { FormulaInput } from "../board/FormulaInput";
import { SUMMARY_LABELS, allOps, summaryOp, summaryValue } from "../board/summary";
import type { MenuEntry } from "../components/ui/menu";
import { Field as FormField, Select, Skeleton } from "../components/ui/primitives";
import { hasValue } from "../fields/types";
import { useWorkspace } from "../layout/workspace";
import { boardQuery, useMembers, useMeta } from "../lib/hooks";
import type { Board, Field } from "../lib/types";
import { colorStyle } from "../lib/util";
import type { SourceRows } from "./chartData";
import { FormulaTileCard, useFormulaTiles, useTilePreview } from "./FormulaTiles";
import { PRESETS, columnToken, displayExpression, newTileId, presetTile, skippedNote, tileText, type PresetKey } from "./formulaTiles";
import { useFrame, useWidgetSearch, WidgetFrame } from "./frame";
import { boardsTitle, MissingHint, SourceList, sourceColumns, SummaryColumns, useSources, useSourceControls, useWidgetSettings, type SetupProps } from "./sources";
import { COUNT, readsRows, type FormulaTile, type SummaryWidget } from "./types";

/** The bottom of the lowest card, from the top of the widget body: the widget never gets shorter than its cards. */
function allCards(body: HTMLElement): number {
  const tiles = [...body.querySelectorAll<HTMLElement>(".sum-tile")].map((t) => t.getBoundingClientRect().bottom);
  return tiles.length ? Math.max(...tiles) - body.getBoundingClientRect().top + body.scrollTop : 0;
}

export function SummaryWidgetView({ widget }: { widget: SummaryWidget }) {
  const search = useWidgetSearch("Search items");
  const { data, loading, missing, error: loadError, retry } = useSources(widget.sources, search.q, (s) => readsRows(widget, s), (s) => sourceColumns(widget, s));
  const formulas = widget.formulas ?? [];
  const answers = useFormulaTiles(widget, widget.sources.map((s) => data.find((d) => d.source === s)?.board), search.q);
  const cards = formulas.map((t) => <FormulaTileCard key={t.id} tile={t} result={answers.results?.get(t.id)} failed={answers.error} />);
  // With one board, the formula tiles stand among its tiles. With several, they have a block of their own: a formula can
  // read more than one board.
  const single = widget.sources.length === 1;
  const settings = useWidgetSettings(widget, SummarySetup);
  const controls = useSourceControls(widget, data);
  const { editable, onChange } = useFrame();
  const header = widget.show_board_header ?? true;
  const menu: MenuEntry[] = [...controls.entries, settings.entry,
    editable && { kind: "check", label: "Show board header", checked: header, onChange: (v) => onChange({ show_board_header: v }, true) },
    { kind: "separator" }];
  return (
    <WidgetFrame search={search} title={boardsTitle(data.map((d) => d.board), "Summary")} menu={menu} className="summary-widget" minContent={allCards}>
      {loading ? <Skeleton rows={2} /> : (
        <div className="sum-boards">
          {data.map((d, i) => <SummaryBoard key={i} data={d} header={header} extra={single ? cards : undefined} />)}
          {!single && cards.length > 0 && (
            <div className="sum-board" style={{ flexGrow: cards.length, flexBasis: cards.length * 118 }}>
              {header && <div className="sum-board-head"><span className="truncate">Formulas</span></div>}
              <div className="sum-tiles">{cards}</div>
            </div>
          )}
          <MissingHint count={missing} error={loadError} retry={retry} />
        </div>
      )}
      {settings.dialog}
      {controls.popover}
    </WidgetFrame>
  );
}

function SummaryBoard({ data: { source, board, rows }, header, extra }: { data: SourceRows; header: boolean; extra?: ReactNode[] }) {
  const ws = useWorkspace();
  const members = useMembers(ws?.id);
  const { openRow } = useRowParam();
  const ctx = useBoardCtxValue(board, ws, members.data, openRow);
  if (!ctx) return null;
  const own = (source.fields ?? []).filter((k) => k === COUNT || board.fields.some((f) => f.id === k)).length;
  // A board with only formula tiles that stand elsewhere shows nothing of its own.
  if (!own && !extra?.length && !(source.fields ?? []).length) return null;
  const tiles = Math.max(1, own + (extra?.length ?? 0));
  return (
    <BoardContext.Provider value={ctx}>
      {/* Boards share a line, each as wide as its tiles want, and wrap only when they don't fit; tiles stretch to fill. */}
      <div className="sum-board" style={{ flexGrow: tiles, flexBasis: tiles * 118 }}>
        {header && (
          <div className="sum-board-head">
            <span className="dot" style={colorStyle(board.color)} />
            <Link to={`/boards/${board.id}`} className="truncate">{board.name}</Link>
          </div>
        )}
        <div className="sum-tiles">
          {(source.fields ?? []).map((key) => {
            if (key === COUNT) {
              return <div key={key} className="sum-tile"><span className="sum-tile-label">Items</span><span className="sum-tile-value num">{rows.length}</span></div>;
            }
            const f = board.fields.find((x) => x.id === key);
            if (!f) return null;
            const op = summaryOp(f, rows, source.ops?.[key]);
            return (
              <div key={key} className="sum-tile" title={`${SUMMARY_LABELS[op]} of ${f.name}`}>
                <span className="sum-tile-label truncate">{f.name}</span>
                <span className="sum-tile-value">{summaryValue(op, f, rows, ctx) ?? <span className="subtle">—</span>}</span>
              </div>
            );
          })}
          {extra}
        </div>
      </div>
    </BoardContext.Provider>
  );
}

export function SummarySetup({ widget, onChange }: SetupProps<SummaryWidget>) {
  return (
    <div className="stack">
      <SourceList sources={widget.sources} movable onChange={(sources) => onChange({ ...widget, sources })} blank={{ fields: [COUNT], ops: {} }}>
        {(board, source, set) => <SummaryColumns board={board} source={source} set={set} movable />}
      </SourceList>
      {widget.sources.length > 0 && <FormulaTilesSetup widget={widget} onChange={onChange} />}
    </div>
  );
}

const MAX_TILES = 12;
const DECIMALS = [{ value: "auto", label: "Auto" }, ...[0, 1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))];
const isNumber = (f: Field) => allOps(f).includes("sum");
const isDate = (f: Field) => allOps(f).includes("earliest");

/** The widget's formula tiles: a label, a formula over all items of the widget's boards, and a number format. The text
 *  names columns by name; the server stores their ids at the save. */
function FormulaTilesSetup({ widget, onChange }: SetupProps<SummaryWidget>) {
  const meta = useMeta();
  const loaded = useQueries({ queries: widget.sources.map((s) => boardQuery(s.board_id)) });
  const boards = loaded.map((q) => q.data);
  // Each board once, also when two sources read it.
  const known = boards.filter((b, i): b is Board => !!b && boards.findIndex((x) => x?.id === b.id) === i);
  const tiles = widget.formulas ?? [];
  const preview = useTilePreview(widget.sources, boards, tiles);
  const [preset, setPreset] = useState<PresetKey | null>(null);
  const set = (formulas: FormulaTile[]) => onChange({ ...widget, formulas });
  const patch = (id: string, p: Partial<FormulaTile>) => set(tiles.map((t) => (t.id === id ? { ...t, ...p } : t)));
  const move = (i: number, by: number) => {
    const next = [...tiles];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    set(next);
  };
  const add = (t: Omit<FormulaTile, "id">) => set([...tiles, { ...t, id: newTileId(tiles.map((x) => x.id)) }]);
  const columns = known.flatMap((b) => b.fields.filter((f) => hasValue(f.type)).map((f) => ({
    key: f.id, label: known.length > 1 ? `${b.name} · ${f.name}` : f.name, token: columnToken(b, f, known) })));
  const groups = [
    { title: "Totals over all items", functions: meta.data?.tile_functions ?? [] },
    { title: "For each item, or with the totals", functions: meta.data?.formula_functions ?? [] },
  ];
  return (
    <div className="stack formula-tiles">
      <span className="tag">Formula tiles</span>
      {tiles.map((t, i) => {
        const r = preview.get(t.id);
        const text = r?.ok ? tileText(r, t) : null;
        const status = !t.expression?.trim() ? null : !r ? null : r.ok ? (
          <span className="hint" style={{ color: "var(--accent)" }}>
            ✓ Now: <strong>{text ?? "—"}</strong>{r.skipped ? <span className="subtle"> · {skippedNote(r.skipped)}</span> : null}
          </span>
        ) : <span className="error-text">{r.error}</span>;
        return (
          <div key={t.id} className="source-card stack">
            <div className="source-card-head">
              <FormField label="Label">
                <input className="input" value={t.label} maxLength={100} placeholder="e.g. Earned per week" onChange={(e) => patch(t.id, { label: e.target.value })} />
              </FormField>
              <span className="row source-tools">
                {tiles.length > 1 && <>
                  <button className="btn ghost icon sm" aria-label="Move up" title="Move up" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUpIcon /></button>
                  <button className="btn ghost icon sm" aria-label="Move down" title="Move down" disabled={i === tiles.length - 1} onClick={() => move(i, 1)}><ArrowDownIcon /></button>
                </>}
                <button className="btn ghost icon sm" aria-label="Remove formula tile" title="Remove formula tile" onClick={() => set(tiles.filter((x) => x.id !== t.id))}><Cross2Icon /></button>
              </span>
            </div>
            <FormulaInput value={displayExpression(t.expression ?? "", known)} onChange={(expression) => patch(t.id, { expression })} rows={3} status={status}
              hint="A total reads every item: SUM({Column}), AVG, EARLIEST, LATEST, COUNTROWS(), SUMIF(condition, value). Put each column inside a total. Use + - * / and the other functions with the totals."
              placeholder="e.g. SUM({Earnings}) / MAX(1, DAYS(LATEST({Order date}), EARLIEST({Order date})) + 1) * 7"
              columns={columns} groups={groups} />
            <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
              <FormField label="Decimals">
                <Select value={t.decimals === null || t.decimals === undefined ? "auto" : String(t.decimals)} options={DECIMALS} style={{ width: 110 }}
                  onChange={(v) => patch(t.id, { decimals: v === "auto" ? null : Number(v) })} />
              </FormField>
              <FormField label="Prefix"><input className="input" style={{ width: 90 }} maxLength={10} value={t.prefix ?? ""} onChange={(e) => patch(t.id, { prefix: e.target.value })} /></FormField>
              <FormField label="Suffix"><input className="input" style={{ width: 90 }} maxLength={10} value={t.suffix ?? ""} onChange={(e) => patch(t.id, { suffix: e.target.value })} /></FormField>
            </div>
          </div>
        );
      })}
      {preset && <PresetForm preset={preset} boards={known} onCancel={() => setPreset(null)} onAdd={(t) => { add(t); setPreset(null); }} />}
      {tiles.length < MAX_TILES && !preset && (
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <button className="btn ghost sm" onClick={() => add({ label: "", expression: "" })}><PlusIcon /> Add a formula tile</button>
          {/* A fresh picker after each pick (an unset value would keep showing the last one). */}
          <Select key={tiles.length} value={undefined} placeholder="Add a ready-made formula" ariaLabel="Add a ready-made formula" style={{ width: 230 }}
            options={PRESETS.map((p) => ({ value: p.key, label: p.label }))} onChange={(k) => setPreset(k as PresetKey)} />
        </div>
      )}
      {widget.sources.length > 1 && tiles.length > 0 && (
        <p className="hint">A total reads one board. When two sources read the same board, a formula uses the filters of the first.</p>
      )}
    </div>
  );
}

/** The columns of a ready-made formula. The result is a normal formula tile, which the person can edit. */
function PresetForm({ preset, boards, onAdd, onCancel }: { preset: PresetKey; boards: Board[]; onAdd: (t: Omit<FormulaTile, "id">) => void; onCancel: () => void }) {
  const p = PRESETS.find((x) => x.key === preset)!;
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [equals, setEquals] = useState("");
  const options = (keep: (f: Field) => boolean) => boards.flatMap((b) => b.fields.filter((f) => hasValue(f.type) && keep(f)).map((f) => ({
    value: columnToken(b, f, boards), label: boards.length > 1 ? `${b.name} · ${f.name}` : f.name })));
  const LABELS = { number: "Number column", date: "Date column", match: "Column to match" };
  const ready = p.needs.every((n) => picked[n]) && (!p.needs.includes("match") || equals.trim());
  return (
    <div className="source-card stack">
      <span><strong>{p.label}</strong> <span className="hint">{p.hint}</span></span>
      <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        {p.needs.map((n) => (
          <FormField key={n} label={LABELS[n]}>
            <Select value={picked[n]} placeholder="Choose a column" style={{ width: 200 }} onChange={(v) => setPicked({ ...picked, [n]: v })}
              options={options(n === "number" ? isNumber : n === "date" ? isDate : () => true)} />
          </FormField>
        ))}
        {p.needs.includes("match") && (
          <FormField label="Has the value"><input className="input" style={{ width: 150 }} value={equals} placeholder="e.g. Paid" onChange={(e) => setEquals(e.target.value)} /></FormField>
        )}
      </div>
      <div className="row" style={{ gap: 8 }}>
        <button className="btn primary sm" disabled={!ready}
          onClick={() => onAdd(presetTile(preset, { number: picked.number, date: picked.date, match: picked.match, equals: equals.trim() }))}>Add</button>
        <button className="btn ghost sm" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
