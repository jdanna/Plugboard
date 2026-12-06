/** Summary rows: for each board, the summary row's calculations of the columns picked, side by side. */
import { Link } from "react-router";
import { BoardContext, useBoardCtxValue, useRowParam } from "../board/context";
import { SUMMARY_LABELS, summaryOp, summaryValue } from "../board/summary";
import type { MenuEntry } from "../components/ui/menu";
import { Skeleton } from "../components/ui/primitives";
import { useWorkspace } from "../layout/workspace";
import { useMembers } from "../lib/hooks";
import { colorStyle } from "../lib/util";
import type { SourceRows } from "./chartData";
import { useFrame, useWidgetSearch, WidgetFrame } from "./frame";
import { boardsTitle, MissingHint, SourceList, SummaryColumns, useSources, useSourceControls, useWidgetSettings, type SetupProps } from "./sources";
import { COUNT, type SummaryWidget } from "./types";

/** The bottom of the lowest card, from the top of the widget body: the widget never gets shorter than its cards. */
function allCards(body: HTMLElement): number {
  const tiles = [...body.querySelectorAll<HTMLElement>(".sum-tile")].map((t) => t.getBoundingClientRect().bottom);
  return tiles.length ? Math.max(...tiles) - body.getBoundingClientRect().top + body.scrollTop : 0;
}

export function SummaryWidgetView({ widget }: { widget: SummaryWidget }) {
  const search = useWidgetSearch("Search items");
  const { data, loading, missing } = useSources(widget.sources, search.q);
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
          {data.map((d, i) => <SummaryBoard key={i} data={d} header={header} />)}
          <MissingHint count={missing} />
        </div>
      )}
      {settings.dialog}
      {controls.popover}
    </WidgetFrame>
  );
}

function SummaryBoard({ data: { source, board, rows }, header }: { data: SourceRows; header: boolean }) {
  const ws = useWorkspace();
  const members = useMembers(ws?.id);
  const { openRow } = useRowParam();
  const ctx = useBoardCtxValue(board, ws, members.data, openRow);
  if (!ctx) return null;
  const tiles = Math.max(1, (source.fields ?? []).filter((k) => k === COUNT || board.fields.some((f) => f.id === k)).length);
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
        </div>
      </div>
    </BoardContext.Provider>
  );
}

export function SummarySetup({ widget, onChange }: SetupProps<SummaryWidget>) {
  return (
    <SourceList sources={widget.sources} onChange={(sources) => onChange({ ...widget, sources })} blank={{ fields: [COUNT], ops: {} }}>
      {(board, source, set) => <SummaryColumns board={board} source={source} set={set} />}
    </SourceList>
  );
}
