/** A correlate widget's "New item": the boards' columns side by side (draft.tsx's form), each with a checkbox saying
 *  whether to create an item there, up to three side by side (more wrap); a removed board's "+ <board>" brings it back. Checked
 *  boards' items are linked to the primary's (createLinked in correlate.ts); without the primary, each is made alone. The
 *  primary board is checked to start with. Opened from a line's right-click (`parent`: the line and the board clicked
 *  over), that board alone is checked, and what's made links to the line's items on the others: another board's item to
 *  the line's primary item (unless the primary is checked too, which makes a new one as usual), and a primary item, on
 *  a line of another board's unmatched item, to that item. A connection the new item makes to one of those shows on its
 *  form, filled in. A connection picked on one form fills in the other boards' forms: each board's one column to the
 *  same board takes it (`sharedPicks`), unless a value was given there. It leaves their checkboxes as they are. Each form
 *  shows its board's link columns (`linkColumns`) among the widget's columns, in the board's column order; one that
 *  createLinked sets reads as a note, not an editor. */
import { Cross2Icon, PlusIcon } from "@radix-ui/react-icons";
import { useCallback, useRef, useState } from "react";
import type { BoardCtx } from "../board/context";
import { Checkbox, Modal } from "../components/ui/primitives";
import { boardLookup, cellText } from "../fields/text";
import { isEmptyValue, linksBoards } from "../fields/types";
import { api } from "../lib/api";
import { useApiAction } from "../lib/hooks";
import type { Field, Row } from "../lib/types";
import { cx, MOD_KEY } from "../lib/util";
import { sourceColumns, type SourceRows } from "./chartData";
import { createLinked, linkColumns, linkedColumns, linkField, sharedPicks, type Linked, type Picks } from "./correlate";
import { DraftForm, draftFields, draftValues, type Draft } from "./draft";

export function NewItemDialog({ primary, others, ctx, members, parent, onClose }: {
  primary: SourceRows; others: Linked[]; ctx: (d: SourceRows) => BoardCtx; members: BoardCtx["members"];
  parent?: { line: { row: Row | null; matches: Row[][] }; board: number }; onClose: () => void;
}) {
  const run = useApiAction();
  const data = [primary, ...others.map((o) => o.data)], links = others.map((o) => o.link);
  const start = parent?.board ?? 0;
  // Per board (0: the primary): its form showing, checked, what's typed, and whether the board's other columns show.
  const [shown, setShown] = useState(() => data.map(() => true));
  const [checked, setChecked] = useState(() => data.map((_, i) => i === start));
  const [drafts, setDrafts] = useState<Draft[]>(() => data.map(() => ({})));
  const [more, setMore] = useState(() => data.map(() => false));
  // The connection picked last to each board, on any form: the other forms' column to that board follows it.
  const [picks, setPicks] = useState<Picks>({});
  const [busy, setBusy] = useState(false);
  const on = data.map((_, i) => shown[i] && checked[i]);
  const count = on.filter(Boolean).length;
  // The line's primary item stands in for a new one while the primary isn't checked; a new primary item, on a line
  // without one, links to the line's item on the boards not checked.
  const there = !on[0] ? parent?.line.row ?? null : null;
  const olds = on[0] && parent && !parent.line.row ? parent.line.matches.map((m, j) => (on[j + 1] ? null : m[0] ?? null)) : [];
  const oldAt = olds.findIndex(Boolean);
  const target = there ? { row: there, board: primary.board.name } : oldAt >= 0 ? { row: olds[oldAt]!, board: data[oldAt + 1].board.name } : null;
  const targetName = target && `${target.row.title || "the item"} on ${target.board}`;
  const linking = (on[0] && count > 1) || (!!target && count > 0);
  const at = <T,>(list: T[], i: number, v: T) => list.map((x, j) => (j === i ? v : x));
  // A new item's connections to the line's items, filled in on its form (and changeable there): another board's to the
  // line's primary item, the primary's to the line's item on each board not checked. Through the link's column where the
  // new item holds it, else that column's two-way inverse.
  const linkTo = (r: Row) => ({ raw: [r.id], shown: [{ id: r.id, title: r.title }] });
  const filled: Draft[] = data.map((_, i) => {
    const l = links[i - 1];
    if (l) { const f = there && linkField(l, false); return f ? { [f]: linkTo(there!) } : {}; }
    return Object.fromEntries(links.flatMap((l, j) => { const f = olds[j] && linkField(l, true); return f ? [[f, linkTo(olds[j]!)]] : []; }));
  });
  const shared = sharedPicks(data.map((d) => d.board), drafts, picks, (v) => isEmptyValue(v.raw));
  const draftOf = (i: number): Draft => ({ ...shared[i], ...filled[i], ...drafts[i] });
  // A form's change, kept as a pick when it sets a connection.
  const setDraft = (i: number) => (update: (d: Draft) => Draft) => {
    const next = update(draftOf(i));
    const set = data[i].board.fields.filter((f) => linksBoards(f.type) && next[f.id] !== draftOf(i)[f.id]);
    if (set.length) setPicks((all) => ({ ...all, ...Object.fromEntries(set.map((f) => [f.config.target_board_id, { board: i, field: f.id }])) }));
    setDrafts((all) => at(all, i, update(all[i])));
  };

  // Each board's form, in the board's column order: the widget's columns, its link columns and the other filled-in
  // connections (the line's, and those of picks on other forms); with "Show N more" the board's others. A link column
  // that createLinked sets shows a note (`notes`) and isn't written from the form (`writes`).
  const formOf = (i: number) => {
    const board = data[i].board, set = linkedColumns(links, i, on);
    const showing = new Set([...linkColumns(links, data.map((d) => d.board), i), ...sourceColumns(data[i]).map((f) => f.id)]);
    const first = board.fields.filter((f) => showing.has(f.id) || filled[i][f.id] || shared[i][f.id]);
    const { fields, hidden } = draftFields(board, first, more[i]);
    // On another board, its link to the primary; on the primary, a forward link to the board it points at.
    const madeFor = (id: string) => (i ? 0 : links.findIndex((l) => l.kind === "forward" && l.field.id === id) + 1);
    const notes = Object.fromEntries(set.map((id) => [id, `The new ${data[madeFor(id)].board.name} item`]));
    return { fields, hidden, notes, writes: fields.filter((f) => !set.includes(f.id)) };
  };

  const create = async () => {
    const make = (i: number, values: Record<string, unknown>) =>
      api.post<Row>(`/boards/${data[i].board.id}/rows`, { values, group_id: data[i].board.groups[0]?.id ?? null });
    const keyText = (f: Field, row: Row | null) => cellText(f, row ? row.values[f.id] : drafts[0][f.id]?.shown, members,
      boardLookup(data.find((d) => d.board.id === f.board_id)?.board ?? primary.board));
    const update = (row: Row, values: Record<string, unknown>) => api.patch<Row>(`/rows/${row.id}`, { values });
    setBusy(true);
    const done = await run(async () => {
      await createLinked(links, make, data.map((_, i) => (on[i] ? draftValues(draftOf(i), formOf(i).writes) : null)), keyText,
        parent && { primary: there, others: olds, update });
      return true;
    }, { failed: count > 1 ? "Couldn't create the items" : "Couldn't create the item",
      ok: target && count === 1 ? `Created an item linked to ${targetName}`
        : linking ? `Created ${count} linked items` : count > 1 ? `Created ${count} items` : "Item created",
      invalidate: data.map((d) => ["rows", d.board.id]) });
    setBusy(false);
    if (done) onClose();
  };

  const side = (i: number) => {
    const { fields, hidden, notes } = formOf(i);
    return (
      <section key={i} className={cx("pair-side", !checked[i] && "off")}>
        <div className="row pair-head">
          <label className="row check-row pair-check">
            <Checkbox checked={checked[i]} onChange={(v) => setChecked(at(checked, i, !!v))} /> Create in {data[i].board.name}
          </label>
          {i > 1 && (
            <button className="btn ghost icon sm" aria-label={`Remove ${data[i].board.name}`} title="Remove" onClick={() => setShown(at(shown, i, false))}>
              <Cross2Icon />
            </button>
          )}
        </div>
        <DraftForm board={data[i].board} ctx={ctx(data[i])} fields={fields} hidden={hidden} notes={notes} more={more[i]} setMore={(v) => setMore(at(more, i, v))}
          draft={draftOf(i)} setDraft={setDraft(i)} off={!checked[i]} />
      </section>
    );
  };

  const addable = data.flatMap((_, i) => (shown[i] ? [] : [i]));
  const cols = Math.min(3, data.length - addable.length);
  // Ctrl+Enter (⌘+Enter) creates too. The Modal calls it after the focused editor has saved: the ref holds the latest render's.
  const createLatest = useRef<() => Promise<void> | undefined>(create);
  createLatest.current = () => (busy || !count ? undefined : create());
  const onSubmitKey = useCallback(() => { void createLatest.current(); }, []);
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title="New item" wide className={cx(cols > 2 && "pair-dialog-3")} onSubmitKey={onSubmitKey}
      description={target ? (!count ? `Check a board to create an item linked to ${targetName}.`
        : count === 1 ? `Creates an item linked to ${targetName}.`
        : there ? `Creates ${count} items, each linked to ${targetName}.`
        : `Creates ${count} items, each linked to the ${primary.board.name} item, and that to ${targetName}.`)
        : linking ? `Creates ${count} items, each linked to the ${primary.board.name} item.` : "Check more than one board to create linked items."}
      footer={<>
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy || !count} onClick={create} title={`Create (${MOD_KEY}+Enter)`}>{count > 1 ? `Create ${count}` : "Create"}</button>
      </>}>
      <div className={cx("pair-sides", `cols-${cols}`)}>{data.map((_, i) => shown[i] && side(i))}</div>
      {addable.length > 0 && (
        <div className="row pair-add">
          {addable.map((i) => (
            <button key={i} className="btn ghost sm" onClick={() => { setShown(at(shown, i, true)); setChecked(at(checked, i, true)); }}>
              <PlusIcon /> {data[i].board.name}
            </button>
          ))}
        </div>
      )}
    </Modal>
  );
}
