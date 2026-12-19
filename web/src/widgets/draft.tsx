/** Filling in an item before it exists, for widgets' "New item": the item panel's field editors over a draft instead of a
 *  row, nothing written until the dialog's Create. The widget's columns show first ("Show N more columns" adds the board's
 *  others); only what's showing is written, so hiding the extra columns again leaves out what was typed there. */
import { useCallback, useRef, useState } from "react";
import { activateFirst, listCells, propListTab } from "../board/cellTab";
import { BOARD_FULL_HINT, BoardContext, type BoardCtx } from "../board/context";
import { orderedPresets } from "../board/gridShared";
import { PropRow } from "../board/PropList";
import { Modal, Select } from "../components/ui/primitives";
import { fieldUI } from "../fields/registry";
import { acceptsUploads, isEditableType, isEmptyValue } from "../fields/types";
import { useCreateRow } from "../lib/hooks";
import type { Board, Field, Row } from "../lib/types";
import { cx, MOD_KEY } from "../lib/util";

/** What an editor gave (`raw`, what's written) and what it shows (`shown`: connections show titles, write ids). */
export type Draft = Record<string, { raw: unknown; shown: unknown }>;

/** Columns people can type into before the item exists (files upload into an item, so they wait for one). */
export const fillable = (f: Field) => isEditableType(f.type) && fieldUI(f.type).editable && !acceptsUploads(f.type);

/** The form's columns: the item name, then `first` (what the widget shows), then with `more` the board's others. */
export function draftFields(board: Board, first: Field[], more: boolean, keep: (f: Field) => boolean = () => true): { fields: Field[]; hidden: Field[] } {
  const ok = (f: Field) => fillable(f) && keep(f);
  const named = board.fields.find((f) => f.is_primary);
  const lead = [...new Set([...(named ? [named] : []), ...first])].filter(ok);
  const hidden = board.fields.filter((f) => ok(f) && !lead.includes(f));
  return { fields: more ? [...lead, ...hidden] : lead, hidden };
}

/** A stand-in row holding what the draft shows, for the field editors (which read and edit a row). */
export const draftRow = (boardId: string, draft: Draft) =>
  ({ id: "", title: "", board_id: boardId, group_id: null, values: Object.fromEntries(Object.entries(draft).map(([k, v]) => [k, v.shown])) }) as unknown as Row;

/** The values to create the item with: what was given in the columns showing. */
export const draftValues = (draft: Draft, fields: Field[]) =>
  Object.fromEntries(fields.filter((f) => draft[f.id] && !isEmptyValue(draft[f.id].raw)).map((f) => [f.id, draft[f.id].raw]));

/** `notes`: columns that show a text in place of their editor, by column id (a value set on Create, not typed here). */
export function DraftForm({ board, ctx, fields, hidden, notes = {}, more, setMore, draft, setDraft, off }: {
  board: Board; ctx: BoardCtx; fields: Field[]; hidden: Field[]; notes?: Record<string, string>; more: boolean; setMore: (v: boolean) => void;
  draft: Draft; setDraft: (update: (d: Draft) => Draft) => void; off?: boolean;
}) {
  const fake = draftRow(board.id, draft);
  return (
    <>
      <div inert={off} className="prop-list compact" onKeyDownCapture={propListTab}>
        <BoardContext.Provider value={ctx}>
          {fields.map((f) => {
            const { Editor, panelCenter } = fieldUI(f.type);
            return (
              <PropRow key={f.id} name={f.name} type={f.type} icon={f.icon}>
                <div className={cx("cell", panelCenter && !notes[f.id] && "center")} style={{ width: "100%" }}>
                  {notes[f.id] ? <span className="hint">{notes[f.id]}</span> : (
                    <Editor field={f} row={fake} mode="panel" value={draft[f.id]?.shown ?? null}
                      onChange={async (raw, shown) => setDraft((d) => ({ ...d, [f.id]: { raw, shown: shown ?? raw } }))} />
                  )}
                </div>
              </PropRow>
            );
          })}
        </BoardContext.Provider>
      </div>
      {hidden.length > 0 && !off && (
        <button className="pair-more" onClick={() => setMore(!more)}>
          {more ? "Hide other columns" : `Show ${hidden.length} more ${hidden.length === 1 ? "column" : "columns"}`}
        </button>
      )}
    </>
  );
}

const BLANK = "$blank";

/** One board's "New item" (the board page, its widgets and tiles): the item is created in `groupId` when Create is pressed,
 *  never before. `initial` fills in values to start from (a Kanban column's). A preset picked at the top (the board's, as the
 *  add row's + menu lists them) is applied by the server, with its subitems: what's filled in here goes on top of its values,
 *  and an empty name takes the preset's. */
export function NewItemDialog({ ctx, first, groupId, initial = {}, onClose }: {
  ctx: BoardCtx; first: Field[]; groupId: string | null; initial?: Draft; onClose: () => void;
}) {
  const board = ctx.board;
  const create = useCreateRow(board.id);
  const [draft, setDraft] = useState<Draft>(initial);
  const [more, setMore] = useState(false);
  const [presetId, setPresetId] = useState(BLANK);
  const presets = orderedPresets(board);
  const preset = presets.find((p) => p.id === presetId);
  const { fields, hidden } = draftFields(board, first, more);
  const blocked = create.isPending || ctx.full;
  const submit = () => create.mutate({ values: draftValues(draft, fields), group_id: groupId, preset_id: preset?.id }, { onSuccess: onClose });
  // Ctrl+Enter (⌘+Enter) creates the item too. The Modal calls it after the focused editor has saved, so it reads the
  // latest render's draft through the ref.
  const submitLatest = useRef(submit);
  submitLatest.current = () => { if (!blocked) submit(); };
  const onSubmitKey = useCallback(() => submitLatest.current(), []);
  // The dialog opens with the name's editor open: type the name, then Tab opens each next field's editor (cellTab.ts).
  // A ref callback: the dialog's portal mounts one render after the dialog.
  const opened = useRef(false);
  const form = useCallback((el: HTMLDivElement | null) => {
    const list = el?.querySelector(".prop-list");
    if (!list || opened.current) return;
    opened.current = true;
    activateFirst(listCells(list));
  }, []);
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={`New item in ${board.name}`} onSubmitKey={onSubmitKey}
      aside={presets.length > 0 && (
        <Select value={preset ? preset.id : BLANK} onChange={setPresetId} ariaLabel="Preset"
          options={[{ value: BLANK, label: "Blank item" }, ...presets.map((p) => ({ value: p.id, label: p.name }))]} />
      )}
      footer={<>
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={blocked} title={ctx.full ? BOARD_FULL_HINT : `Create (${MOD_KEY}+Enter)`} onClick={submit}>Create</button>
      </>}>
      <div className="pair-side" ref={form}>
        <DraftForm board={board} ctx={ctx} fields={fields} hidden={hidden} more={more} setMore={setMore} draft={draft} setDraft={setDraft} />
      </div>
    </Modal>
  );
}
