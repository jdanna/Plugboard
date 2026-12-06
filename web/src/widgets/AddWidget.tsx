import { Suspense, useEffect, useState } from "react";
import { Field, Modal, Select, Skeleton } from "../components/ui/primitives";
import { useWorkspace } from "../layout/workspace";
import { useBoard, useBoards, useNotebooks } from "../lib/hooks";
import { colorStyle } from "../lib/util";
import { WIDGET_DEFS, type WidgetDef } from "./registry";
import { isReady, newWidgetId, type Widget, type WidgetType } from "./types";

const WIDTHS = [{ value: "4", label: "Third" }, { value: "6", label: "Half" }, { value: "8", label: "Two thirds" }, { value: "12", label: "Full width" }];

/** Pick a widget type from its tiles, then what it shows. Types a layout already holds as many of as allowed can't be picked. */
export function AddWidget({ open, onOpenChange, onAdd, widgets }: {
  open: boolean; onOpenChange: (o: boolean) => void; onAdd: (w: Widget) => void; widgets: Widget[];
}) {
  const ws = useWorkspace();
  const boards = useBoards(open ? ws?.id : undefined);
  const notebooks = useNotebooks(open ? ws?.id : undefined);
  const full = (d: WidgetDef) => d.max !== undefined && widgets.filter((w) => w.type === d.type).length >= d.max;
  const [picking, setPicking] = useState(true);
  const [type, setType] = useState<WidgetType>("board_view");
  const [target, setTarget] = useState<string | undefined>();
  const [viewId, setViewId] = useState<string | undefined>();
  const [width, setWidth] = useState("6");
  const board = useBoard(type === "board_view" ? target : undefined);
  const def = WIDGET_DEFS.find((d) => d.type === type)!;
  // Types with a settings form keep the widget being set up here.
  const [draft, setDraft] = useState<Widget | null>(null);
  useEffect(() => { setViewId(board.data?.views[0]?.id); }, [board.data]);
  useEffect(() => { if (open) { setPicking(true); setType("board_view"); setTarget(undefined); setWidth("6"); } }, [open]);
  useEffect(() => {
    setTarget(undefined);
    setWidth(String(def.size.w));
    setDraft(def.blank ? { id: newWidgetId(), title: null, w: def.size.w, h: def.size.h, ...def.blank } as Widget : null);
  }, [type]);  // eslint-disable-line react-hooks/exhaustive-deps

  const ready = draft ? isReady(draft) : type === "pages" || !!target;
  const add = () => {
    const base = { id: newWidgetId(), title: null, w: Number(width), h: def.size.h };
    onAdd(draft ? { ...draft, ...base }
      : type === "board_view" ? { ...base, type, board_id: target!, view_id: viewId ?? null }
      : type === "notebook" ? { ...base, type, notebook_id: target! }
      : { ...base, type: "pages", hidden_folders: [] });
    onOpenChange(false);
  };
  const pick = (t: WidgetType) => { setType(t); setPicking(false); };
  if (picking) {
    return (
      <Modal open={open} onOpenChange={onOpenChange} title="Add widget" description="Choose what the widget shows." wide
        footer={<button className="btn ghost" onClick={() => onOpenChange(false)}>Cancel</button>}>
        <div className="widget-picker">
          {WIDGET_DEFS.map((d) => <WidgetTile key={d.type} def={d} full={full(d)} onPick={() => pick(d.type)} />)}
        </div>
      </Modal>
    );
  }
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Add widget"
      footer={<>
        <button className="btn ghost" onClick={() => onOpenChange(false)}>Cancel</button>
        <button className="btn primary" disabled={!ready} onClick={add}>Add</button>
      </>}>
      <div className="stack">
        <div className="widget-picked" style={colorStyle(def.color)}>
          <span className="widget-picked-icon">{def.icon}</span>
          <div className="grow">
            <div className="widget-picked-name">{def.label}</div>
            <div className="hint">{def.description}</div>
          </div>
          <button className="btn ghost sm" onClick={() => setPicking(true)}>Change</button>
        </div>
        {def.Setup && draft?.type === type && (
          <Suspense fallback={<Skeleton rows={3} />}>
            <def.Setup widget={draft} onChange={setDraft} />
          </Suspense>
        )}
        {type === "board_view" && (
          <Field label="Board"><Select className="widget-setup-pick" value={target} onChange={setTarget} placeholder="Choose a board"
            options={(boards.data ?? []).map((b) => ({ value: b.id, label: b.name }))} /></Field>
        )}
        {type === "board_view" && board.data && board.data.views.length > 1 && (
          <Field label="View"><Select className="widget-setup-pick" value={viewId} onChange={setViewId} options={board.data.views.map((v) => ({ value: v.id, label: v.name }))} /></Field>
        )}
        {type === "notebook" && (
          <Field label="Notebook"><Select className="widget-setup-pick" value={target} onChange={setTarget} placeholder={notebooks.data?.length ? "Choose a notebook" : "No notebooks yet"}
            options={(notebooks.data ?? []).map((n) => ({ value: n.id, label: n.name }))} /></Field>
        )}
        <Field label="Width" hint="Resize later by dragging the bottom-right corner.">
          <Select value={width} onChange={setWidth} options={WIDTHS} style={{ maxWidth: 200 }} />
        </Field>
      </div>
    </Modal>
  );
}

/** A widget type as a tile, like the Pages widget's: name, what it shows, and a sketch of it in the corner. */
function WidgetTile({ def, full, onPick }: { def: WidgetDef; full: boolean; onPick: () => void }) {
  return (
    <button type="button" className="card accent-top glow bento-tile widget-tile" style={colorStyle(def.color, "--tile")} disabled={full} onClick={onPick}>
      {def.ghost}
      <div className="name">{def.label}</div>
      <p className="muted">{def.description}</p>
      {full && <div className="foot"><span>Already on this page</span></div>}
    </button>
  );
}
