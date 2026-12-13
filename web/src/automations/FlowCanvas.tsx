/** The automation editor's canvas: the flow drawn top to bottom, from the trigger through its conditions to the steps, a
 *  branch forking into one column per path (Otherwise last). Nodes only show and select; the inspector beside it edits. */
import { LightningBoltIcon, MinusIcon, PlusIcon } from "@radix-ui/react-icons";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ActionMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { useFilterText } from "../board/filterText";
import { filterFields } from "../fields/types";
import { MdiIcon, ProviderIcon } from "../fields/icons";
import { useBoards, useMeta, useNotebooks } from "../lib/hooks";
import { providerOf } from "../lib/integrations";
import type { Board, Filter } from "../lib/types";
import { colorStyle, cx } from "../lib/util";
import { scheduleText } from "./schedule";
import { optionValueText } from "./valueText";
import { addrKey, depthOf, isBranch, laneAt, lanesOf, MAX_BRANCH_DEPTH, MAX_PATHS, type Addr, type BranchPath, type Step } from "./flow";

export type Selection = "trigger" | "conditions" | Addr;
export const selectionKey = (s: Selection | null) => (s === null ? "" : typeof s === "string" ? s : addrKey(s));
export type AddKind = "action" | "branch";

const PATH_COLORS = ["blue", "violet", "pink", "orange", "cyan", "lime", "amber", "red", "green", "teal"];
export const pathColor = (p: number, otherwise: boolean) => (otherwise ? "slate" : PATH_COLORS[p % PATH_COLORS.length]);
const ACTION_ICONS: Record<string, string> = {
  set_field: "pencil-outline", set_linked_field: "link-variant", move_to_group: "folder-move-outline", send_webhook: "webhook",
  add_comment: "comment-outline", create_row: "plus-box-outline", create_subitem: "file-tree-outline", delete_row: "delete-outline",
  move_to_board: "table-arrow-right", add_to_notebook: "notebook-edit-outline",
};

/** Words for nodes and summaries: what a trigger, step or condition list says, in the board's names. */
export function useDescribe(board: Board) {
  const meta = useMeta();
  const boards = useBoards(board.workspace_id);
  const notebooks = useNotebooks(board.workspace_id);
  const fields = [...filterFields(board, true), ...board.linked_boards.flatMap((b) => b.fields), ...(board.subitems_board?.fields ?? [])];
  const text = useFilterText(board, fields);
  const field = text.field;
  return {
    field,
    trigger: (t: Step) => {
      const label = meta.data?.triggers.find((x) => x.key === t.type)?.label ?? t.type;
      return { label: label.replace(/^When /, "").replace(/^./, (c) => c.toUpperCase()), detail: field(t.field_id)?.name ?? (scheduleText(t.schedule) || undefined) };
    },
    step: (s: Step) => {
      const am = meta.data?.actions.find((x) => x.key === s.type);
      const target = field(s.field_id)?.name ?? board.groups.find((g) => g.id === s.group_id)?.name ?? boards.data?.find((b) => b.id === s.board_id)?.name
        ?? notebooks.data?.find((n) => n.id === s.notebook_id)?.name;
      // The first text it writes: a column's new value, a comment's body, a webhook's address.
      const text = am?.settings.find((x) => x.type === "template" || x.type === "template_long");
      const written = text && typeof s[text.key] === "string" ? (text.key === "value" ? optionValueText(field(s.field_id), s[text.key].trim()) : s[text.key].trim()) : "";
      const detail = target && written ? `${target} ${text!.key === "value" ? "→" : "·"} ${written}` : target ?? (written || undefined);
      const provider = s.type.includes(".") ? providerOf(meta.data, s.type.split(".")[0]) : undefined;
      const icon = provider ? <ProviderIcon provider={provider} /> : <MdiIcon name={ACTION_ICONS[s.type] ?? "play-circle-outline"} />;
      return { label: am?.label ?? s.type, detail, icon };
    },
    /** "Status is Done and Owner is not empty or …"; "" when nothing applies. */
    filters: (list: Filter[] = []) => text.all(list),
  };
}
export type Describe = ReturnType<typeof useDescribe>;

export function FlowCanvas({ board, trigger, conditions, steps, selected, onSelect, onAdd, onAddPath, menuFor, issues }: {
  board: Board; trigger: Step; conditions: Filter[]; steps: Step[]; selected: Selection | null; onSelect: (s: Selection) => void;
  onAdd: (lane: Addr, index: number, kind: AddKind) => void; onAddPath: (branch: Addr) => void;
  menuFor: (at: Addr) => MenuEntry[]; issues: Set<string>;
}) {
  const describe = useDescribe(board);
  const ref = useRef<HTMLDivElement>(null);
  const lane = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const key = selectionKey(selected);
  const shape = shapeOf(steps);
  /** The zoom that shows the flow's whole width (or, `whole`, all of it), at most 100%. */
  const fit = (whole: boolean) => {
    const box = ref.current, el = lane.current;
    if (!box || !el) return 1;
    const { width, height } = el.getBoundingClientRect();
    return Math.min(1, (box.clientWidth - 64) / (width / zoom), whole ? (box.clientHeight - 92) / (height / zoom) : 1);
  };
  const zoomTo = (z: number) => setZoom(Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z)) * 20) / 20);
  // A flow wider than the canvas opens zoomed out (not past 70%) so more of its paths show; a long one scrolls down.
  useLayoutEffect(() => zoomTo(Math.max(0.7, fit(false))), []); // eslint-disable-line react-hooks/exhaustive-deps
  // Follow the building: a selected node (a step just added, say) that isn't in full view, with room for what comes after it,
  // scrolls to the middle.
  useEffect(() => {
    const box = ref.current;
    const node = box?.querySelector<HTMLElement>(`[data-node="${CSS.escape(key)}"]`);
    if (!box || !node) return;
    const b = box.getBoundingClientRect(), n = node.getBoundingClientRect();
    if (n.top < b.top || n.bottom + 72 > b.bottom || n.left < b.left || n.right > b.right) {
      node.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
    }
  }, [key, shape]);
  const t = describe.trigger(trigger);
  const cond = describe.filters(conditions);
  const triggerMeta = useMeta().data?.triggers.find((x) => x.key === trigger.type);
  const eachRow = triggerMeta?.for_each_row;
  const ctx: LaneCtx = { steps, key, onSelect, onAdd, onAddPath, menuFor, issues, describe };
  return (
    <div className="flow-canvas-wrap">
    <div className="flow-canvas" ref={ref}>
      <div className="flow-lane" ref={lane} style={{ zoom }}>
        <Node id="trigger" ctx={ctx} kind="When" icon={<LightningBoltIcon />} tone="trigger" muted={!trigger.type}
          title={trigger.type ? t.label : "Choose a trigger"} detail={trigger.type ? t.detail : "What starts the automation"} />
        <Edge />
        <Node id="conditions" ctx={ctx} kind={eachRow ? "For each item" : "Only if"} icon={<MdiIcon name="filter-variant" />} tone="filter" muted={!cond}
          title={cond || "Every item"} detail={cond ? undefined : eachRow ? "Add a filter to choose the items"
            : triggerMeta?.acts ? "Add conditions to choose which records get an item" : "Add conditions to narrow it down"} />
        <Lane lane={[]} ctx={ctx} />
      </div>
    </div>
    <div className="flow-zoom" role="group" aria-label="Zoom">
      <button className="btn ghost icon sm" onClick={() => zoomTo(zoom - 0.1)} disabled={zoom <= MIN_ZOOM} aria-label="Zoom out"><MinusIcon /></button>
      <button className="btn ghost sm flow-zoom-level" onClick={() => zoomTo(1)} title="Actual size">{Math.round(zoom * 100)}%</button>
      <button className="btn ghost icon sm" onClick={() => zoomTo(zoom + 0.1)} disabled={zoom >= MAX_ZOOM} aria-label="Zoom in"><PlusIcon /></button>
      <button className="btn ghost sm" onClick={() => zoomTo(fit(true))} title="Show the whole flow">Fit</button>
    </div>
    </div>
  );
}

const MIN_ZOOM = 0.4, MAX_ZOOM = 1.5;

/** The tree's outline (step types, paths), which changes when nodes come or go but not when settings are typed. */
const shapeOf = (steps: Step[]): string => steps.map((s) => (isBranch(s) ? `(${lanesOf(s).map(shapeOf).join("|")})` : "s")).join("");

type LaneCtx = {
  steps: Step[]; key: string; onSelect: (s: Selection) => void; onAdd: (lane: Addr, index: number, kind: AddKind) => void;
  onAddPath: (branch: Addr) => void; menuFor: (at: Addr) => MenuEntry[]; issues: Set<string>; describe: Describe;
};

function Lane({ lane, ctx }: { lane: Addr; ctx: LaneCtx }) {
  const list = laneAt(ctx.steps, lane) ?? [];
  const ends = isBranch(list[list.length - 1]);
  const canBranch = depthOf(lane) < MAX_BRANCH_DEPTH;
  return (
    <>
      {list.map((s, i) => {
        const at = [...lane, i];
        return (
          <Fragment key={i}>
            <Edge onAdd={(kind) => ctx.onAdd(lane, i, kind)} canBranch={canBranch} />
            {isBranch(s) ? <Branch at={at} step={s} ctx={ctx} /> : (() => {
              const d = ctx.describe.step(s);
              return <Node id={addrKey(at)} ctx={ctx} kind="Then" icon={d.icon} title={d.label} detail={d.detail} menu={ctx.menuFor(at)} />;
            })()}
          </Fragment>
        );
      })}
      {!ends && (
        <>
          <Edge />
          <ActionMenu items={addItems((kind) => ctx.onAdd(lane, list.length, kind), canBranch)}>
            <button className="flow-add" aria-label="Add a step"><PlusIcon /> {list.length || lane.length ? "Add step" : "Add action"}</button>
          </ActionMenu>
        </>
      )}
    </>
  );
}

function Branch({ at, step, ctx }: { at: Addr; step: Step; ctx: LaneCtx }) {
  const paths = (step.paths ?? []) as BranchPath[];
  const lanes = lanesOf(step);
  return (
    <>
      <Node id={addrKey(at)} ctx={ctx} kind="Branch" tone="branch" icon={<MdiIcon name="arrow-decision-outline" />} title="Split into paths"
        detail={`${paths.length} path${paths.length === 1 ? "" : "s"} + otherwise`} menu={ctx.menuFor(at)}
        extra={paths.length < MAX_PATHS && (
          <button className="btn ghost sm flow-node-add" aria-label="Add a path" onClick={(e) => { e.stopPropagation(); ctx.onAddPath(at); }}><PlusIcon /> Path</button>
        )} />
      <span className="flow-fork" />
      <div className="flow-paths">
        {lanes.map((_, p) => {
          const pathAt = [...at, p];
          const otherwise = p === paths.length;
          const cond = otherwise ? "" : ctx.describe.filters(paths[p].conditions);
          return (
            <div key={p} className="flow-path" style={colorStyle(pathColor(p, otherwise))}>
              <Node id={addrKey(pathAt)} ctx={ctx} tone="path" kind={otherwise ? "Otherwise" : `Path ${p + 1}`} menu={otherwise ? undefined : ctx.menuFor(pathAt)}
                icon={<span className="flow-path-badge">{otherwise ? <MdiIcon name="dots-horizontal" size={14} /> : p + 1}</span>}
                title={otherwise ? "None of the above" : paths[p].name || cond || "Always"}
                detail={otherwise ? undefined : paths[p].name ? cond || "Always" : cond ? undefined : "No conditions: matches every item"} />
              <Lane lane={pathAt} ctx={ctx} />
            </div>
          );
        })}
      </div>
    </>
  );
}

function Node({ id, ctx, kind, icon, title, detail, tone, muted, menu, extra }: {
  id: string; ctx: LaneCtx; kind: string; icon: ReactNode; title: string; detail?: string; tone?: string; muted?: boolean;
  menu?: MenuEntry[]; extra?: ReactNode;
}) {
  const select = () => ctx.onSelect(id === "trigger" || id === "conditions" ? id : id.split(".").map(Number));
  const node = (
    <div role="button" tabIndex={0} data-node={id} aria-pressed={ctx.key === id}
      className={cx("flow-node", tone && `tone-${tone}`, ctx.key === id && "selected", muted && "muted", ctx.issues.has(id) && "issue", !!extra && "has-extra")}
      onClick={select} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(); } }}>
      <div className="flow-node-head">
        <span className="flow-node-icon">{icon}</span>
        <span className="flow-node-kind">{kind}</span>
        {ctx.issues.has(id) && <span className="flow-node-issue" title="Needs settings">!</span>}
      </div>
      <div className="flow-node-title" title={title}>{title}</div>
      {detail && <div className="flow-node-detail" title={detail}>{detail}</div>}
    </div>
  );
  const shown = menu ? <WithContextMenu items={menu}>{node}</WithContextMenu> : node;
  // `extra` (a button) sits over the card's bottom edge as a sibling: a button inside a role="button" is not reachable
  // for some screen readers.
  return extra ? <div className="flow-node-box">{shown}<div className="flow-node-extra">{extra}</div></div> : shown;
}

const addItems = (add: (kind: AddKind) => void, canBranch: boolean): MenuEntry[] => [
  { label: "Action", icon: <MdiIcon name="play-circle-outline" />, onSelect: () => add("action"), hint: "do something" },
  { label: "Branch", icon: <MdiIcon name="arrow-decision-outline" />, onSelect: () => add("branch"), disabled: !canBranch,
    hint: "split by conditions", title: canBranch ? "What follows moves into its first path" : "Branches nest five deep at most" },
];

/** The line between two nodes; with `onAdd`, a + on it inserts a step there. */
function Edge({ onAdd, canBranch = true }: { onAdd?: (kind: AddKind) => void; canBranch?: boolean }) {
  return (
    <span className="flow-edge">
      {onAdd && (
        <ActionMenu items={addItems(onAdd, canBranch)}>
          <button className="flow-edge-add" aria-label="Insert a step here"><PlusIcon /></button>
        </ActionMenu>
      )}
    </span>
  );
}
