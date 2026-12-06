/** Merge to board (the board's ⋯ menu): copy a whole board, or its filtered items and their subitems, into another
 *  board. The server decides which items the filters pick and where each column's values go (`/boards/{id}/merge` with
 *  `preview`), and says which destination columns could take each column's values, so the dialog shows its plan and
 *  offers only those rather than working any of it out again. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Field as FormField, Modal, Segmented, Select, Spinner } from "../components/ui/primitives";
import { TypeIcon } from "../fields/icons";
import { api, errorMessage } from "../lib/api";
import { refetchBoardLists, useApiAction, useBoard, useBoards, useDebounced } from "../lib/hooks";
import type { Filter, MergeResult } from "../lib/types";
import { cx, timeZone } from "../lib/util";
import { activeFilters, FilterEditor } from "./Toolbar";
import { closeMergeToBoard, useMergeRequest, type MergeRequest } from "./mergeRequest";

/** "map" is "merge" with the columns placed by hand where the person chose (`mapping`); the server knows only the modes. */
type Mode = "merge" | "existing" | "map";
type Planned = MergeResult["columns"][number];
/** Where a column's values go when placed by hand: a destination column's id, a new column like it, or nowhere. */
type Placement = string;
const NEW = "new", DROP = "drop";

const MODES: { value: Mode; label: string; hint: string }[] = [
  { value: "merge", label: "Fill & add", hint: "Columns with the same name (ignoring case) are filled; the others are added to the board." },
  { value: "existing", label: "Existing only", hint: "Only columns with the same name are filled. Values in columns the board doesn't have are left out." },
  { value: "map", label: "Map columns", hint: "Choose where each column's values go: a column of the board, a new one, or nowhere." },
];

const ACTION: Record<Planned["action"], string> = { primary: "", match: "", map: "", add: "new", drop: "left out" };

/** Where the plan puts a column, as a placement. */
const placed = (c: Planned): Placement => (c.action === "add" ? NEW : c.action === "drop" || !c.target_id ? DROP : c.target_id);

const quoted = (names: string[]) => names.map((n) => `“${n}”`).join(", ");
const count = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

export function MergeDialog() {
  const request = useMergeRequest();
  if (!request) return null;
  return <MergeDialogInner key={request.boardId} request={request} />;
}

function MergeDialogInner({ request }: { request: MergeRequest }) {
  const qc = useQueryClient();
  const run = useApiAction();
  const [destId, setDestId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("merge");
  // Only the columns placed by hand; the others follow the plan. Kept across modes, cleared with the destination.
  const [mapping, setMapping] = useState<Record<string, Placement>>({});
  const [filters, setFilters] = useState<Filter[]>([]);
  const [busy, setBusy] = useState(false);
  const onClose = () => closeMergeToBoard();
  const source = useBoard(request.boardId);
  const dest = useBoard(destId ?? undefined);
  const boards = useBoards(source.data?.workspace_id);
  const body = {
    board_id: destId, columns: mode === "map" ? "merge" as const : mode, tz: timeZone(), filters: activeFilters(filters),
    mapping: mode === "map" ? Object.entries(mapping).map(([source_field_id, target]) => ({ source_field_id, target })) : [],
  };
  // Filters and mappings change with each keystroke and pick: the preview follows once they settle.
  const settled = useDebounced(body, 300);
  const pending = JSON.stringify(settled) !== JSON.stringify(body);
  const plan = useQuery({
    queryKey: ["merge-preview", request.boardId, JSON.stringify(settled)],
    queryFn: () => api.post<MergeResult>(`/boards/${request.boardId}/merge`, { ...settled, preview: true }),
    enabled: !!settled.board_id, gcTime: 0, retry: false,
    // The last plan for the same board stays while the next loads, so the column list doesn't jump.
    placeholderData: (prev, prevQuery) => (prevQuery && JSON.parse(String(prevQuery.queryKey[2])).board_id === settled.board_id ? prev : undefined),
  });
  const choose = (id: string | null) => { setDestId(id); setMapping({}); };
  const merge = async () => {
    if (!destId) return;
    setBusy(true);
    const name = dest.data?.name ?? "the board";
    const res = await run(() => api.post<MergeResult>(`/boards/${request.boardId}/merge`, body), {
      failed: "Couldn't merge into that board",
      ok: (r) => `Copied ${count(r.count, "item")} to ${name}${r.problem_count ? ` (${count(r.problem_count, "value")} left out)` : ""}`,
      invalidate: [["board", destId]],
    });
    setBusy(false);
    for (const b of [destId, dest.data?.subitems_board?.id]) if (b) refetchBoardLists(qc, b);
    if (res) onClose();
  };
  const options = (boards.data ?? []).filter((b) => b.kind === "board" && b.id !== request.boardId);
  const data = settled.board_id === destId ? plan.data : undefined;  // never another board's plan
  const own = data?.columns.filter((c) => !c.subitems) ?? [];
  const subs = data?.columns.filter((c) => c.subitems) ?? [];
  // A destination column takes one column's values: the others' picks leave it out.
  const filledBy = new Map(own.filter((c) => (c.action === "match" || c.action === "map") && c.target_id).map((c) => [c.target_id!, c.source_id]));
  const ready = !!data && !pending && !plan.isFetching && !plan.isPlaceholderData && data.count > 0;
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} wide title={`Merge “${request.name}” into another board`}
      description="Its items and their subitems are copied over; the board and its items stay as they are."
      footer={<>
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!ready || busy} onClick={merge}>{busy ? <Spinner /> : "Merge"}</button>
      </>}>
      <div className="stack">
        <FormField label="Board">
          <Select value={destId} onChange={choose} ariaLabel="Destination board"
            placeholder={options.length ? "Choose a board" : "No other boards"}
            options={options.map((b) => ({ value: b.id, label: b.name }))} />
        </FormField>
        {source.data && <FilterEditor board={source.data} filters={filters} onChange={setFilters} title="Only merge items that match" />}
        <div className="field" role="group" aria-label="Columns">
          <span>Columns</span>
          <Segmented label="Columns" value={mode} onChange={setMode} options={MODES} />
          <span className="hint">{MODES.find((m) => m.value === mode)?.hint}</span>
        </div>
        {destId && (plan.error && !pending ? (
          <div className="error-text">
            {errorMessage(plan.error)}
            {mode === "map" && Object.keys(mapping).length > 0 && (
              <> <button className="btn ghost sm" onClick={() => setMapping({})}>Start the mapping over</button></>
            )}
          </div>
        ) : !data ? <Spinner /> : (
          <>
            <p className="hint" aria-live="polite">
              {count(data.count, "item")} will be copied{data.subitems ? `, with ${count(data.subitems, "subitem")}` : ""}.
              {data.groups.length > 0 && <> {data.groups.length === 1 ? "Group" : "Groups"} {quoted(data.groups)} will be created.</>}
            </p>
            <div className="move-plan" aria-label="Where the columns go">
              {own.map((c) => (
                <div key={c.source_id} className={cx("move-plan-row", c.action === "drop" && "dropped")}>
                  <span className="move-plan-name"><TypeIcon type={c.type} /> {c.name}</span>
                  <span className="subtle">→</span>
                  {mode === "map" && c.action !== "primary" ? (
                    <Select value={mapping[c.source_id] ?? placed(c)} ariaLabel={`Where ${c.name} goes`} style={{ minWidth: 160 }}
                      onChange={(v) => setMapping((m) => ({ ...m, [c.source_id]: v }))}
                      options={[
                        ...c.choices.map((t) => {
                          const by = filledBy.get(t.id);
                          return { value: t.id, disabled: !!by && by !== c.source_id, label: (
                            <span className="row" style={{ gap: 6 }}>
                              <TypeIcon type={t.type} /> {t.name}{t.converts && <span className="move-plan-tag">converted</span>}
                            </span>
                          ) };
                        }),
                        { value: NEW, label: "New column" },
                        { value: DROP, label: <span className="subtle">Leave out</span> },
                      ]} />
                  ) : <Target column={c} />}
                </div>
              ))}
              {subs.length > 0 && <>
                <div className="tag" style={{ marginTop: 8 }}>Subitems</div>
                {subs.map((c) => (
                  <div key={c.source_id} className={cx("move-plan-row", c.action === "drop" && "dropped")}>
                    <span className="move-plan-name"><TypeIcon type={c.type} /> {c.name}</span>
                    <span className="subtle">→</span>
                    <Target column={c} />
                  </div>
                ))}
              </>}
            </div>
          </>
        ))}
      </div>
    </Modal>
  );
}

function Target({ column: c }: { column: Planned }) {
  return (
    <span className="move-plan-target">
      {c.target ?? "—"}
      {(ACTION[c.action] || c.converts) && <span className="move-plan-tag">{ACTION[c.action] || "converted"}</span>}
    </span>
  );
}
