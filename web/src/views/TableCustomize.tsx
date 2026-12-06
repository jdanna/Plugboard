import { MixerVerticalIcon } from "@radix-ui/react-icons";
import { Popover } from "radix-ui";
import { DEFAULT_MAX_ROWS } from "../board/gridShared";
import { boardLookup, valueGroupFields } from "../board/valueGroups";
import { PopoverBox } from "../components/ui/HoverScroll";
import { groupsReadOnly } from "../fields/groups";
import { Select, SwitchRow } from "../components/ui/primitives";
import { TypeIcon } from "../fields/icons";
import type { Board, TableConfig, ViewConfig } from "../lib/types";
import { cx } from "../lib/util";

const BOARD_GROUPS = "__groups";

/** Toolbar control for a table view: group rows by a column's values or show them in one list, and row shading. */
export function TableCustomize({ board, config, setConfig }: { board: Board; config: ViewConfig; setConfig: (c: ViewConfig) => void }) {
  const t = config.table ?? {};
  const set = (patch: Partial<TableConfig>) => setConfig({ ...config, table: { ...t, ...patch } });
  const fields = valueGroupFields(board);
  const groupBy = fields.some((f) => f.id === t.group_by) ? t.group_by! : BOARD_GROUPS;
  const grouped = fields.find((f) => f.id === groupBy);
  const active = groupBy !== BOARD_GROUPS || !!t.flat || !!t.striped;
  // The flattened list's fixed height, kept under the board's id with the groups' (turning flatten off keeps it for next time).
  const { [board.id]: flatRows, ...otherHeights } = config.heights ?? {};
  // Window height instead sizes it to the window; turning on either turns off the other.
  const setFlatRows = (v: boolean) => setConfig({
    ...config, heights: v ? { ...otherHeights, [board.id]: DEFAULT_MAX_ROWS } : otherHeights, table: { ...t, fill: v ? undefined : t.fill },
  });
  const setFill = (v: boolean) => setConfig({ ...config, heights: v ? otherHeights : config.heights, table: { ...t, fill: v || undefined } });
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button className={cx("btn sm", active && "active")}><MixerVerticalIcon /> Customize</button>
      </Popover.Trigger>
      <Popover.Portal>
        <PopoverBox collisionPadding={8} className="popover wide" sideOffset={6} align="start">
          <div className="stack" style={{ gap: 12 }}>
            <div>
              <div className="tag" style={{ marginBottom: 6 }}>Group by</div>
              <Select value={groupBy} disabled={!!t.flat} style={{ width: "100%" }}
                onChange={(id) => set({ group_by: id === BOARD_GROUPS ? undefined : id })}
                options={[
                  { value: BOARD_GROUPS, label: "Board groups" },
                  ...fields.map((f) => ({ value: f.id, label: <span className="row" style={{ gap: 6 }}><TypeIcon type={f.type} icon={f.icon} /> {f.name}</span> })),
                ]} />
              <p className="hint" style={{ marginTop: 6 }}>
                {t.flat ? "Off while groups are flattened." : groupBy === BOARD_GROUPS
                  ? "Or group by a select, people, checkbox or rating column, or a status a Reference or integration column shows; the board's groups stay as they are."
                  : grouped && groupsReadOnly(grouped, boardLookup(board))
                    ? "Only this view changes. Its values come from linked items, so dragging an item to another group changes nothing."
                    : "Only this view changes. Dragging an item to another group changes its value."}
              </p>
            </div>
            <SwitchRow label="Flatten groups" hint="Show every item in one list." checked={!!t.flat} onChange={(v) => set({ flat: v || undefined })} />
            {t.flat && (
              <>
                <SwitchRow label="Fixed height" hint="Scroll the list within a set height; drag its bottom edge to resize." checked={!!flatRows} onChange={setFlatRows} />
                <SwitchRow label="Window height" hint="Scroll the list within the height of the window." checked={!!t.fill && !flatRows} onChange={setFill} />
              </>
            )}
            <SwitchRow label="Alternate row shading" hint="Shade every other row." checked={!!t.striped} onChange={(v) => set({ striped: v || undefined })} />
          </div>
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}
