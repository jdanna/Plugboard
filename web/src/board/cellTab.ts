/** Tab and Shift+Tab between the editable cells of a table row or of a list of fields (the item panel, the New item
 *  dialog, a subitem tree). The cell that Tab reaches opens its editor at once: a text box with its text selected, a
 *  picker's list with its search box, a date's popover. So typing and the arrow keys work in it without Enter first.
 *
 *  An editor marks the element that edits it with `data-cell-edit`: "open" (a click opens it: text, pickers, dates) or
 *  "focus" (it edits where it is: a checkbox, stars, a timer, a button; and files, which upload into a popover).
 *  Long text opens its quick editor, a text area where Tab goes on to the next field rather than indent.
 *  A cell without the mark (read-only, computed) is skipped. */

const EDIT = "[data-cell-edit]";
/** The event that Tab sends into a cell's open popover before the focus leaves it. A picker's list hears it and
 *  gives back, in `detail.run`, the commit of what the keys chose in it (fields/editors.tsx `SearchList`), as a text
 *  box commits on blur. Tab runs it after the focus moved on. The list must not wait for a second event: the focus
 *  can take the list out of the page at once (the next cell's popover parts mount in a `flushSync`, which also
 *  closes this popover), and a list that is gone hears nothing. The table's and the list's Tab handlers run in the
 *  capture phase and stop the key, so the popover never sees the keydown. */
export const TAB_COMMIT = "cell-tab-commit";
export interface TabCommit { run?: () => void }
const FOCUSABLE_IN = 'input:not([type="hidden"]), textarea, button, [tabindex="0"], [role="checkbox"]';

/** The cell (`.cell`) of an event's target. A cell's popover is in a portal: its trigger names it (`aria-controls`). */
export function ownerCell(target: HTMLElement): HTMLElement | null {
  const pop = target.closest<HTMLElement>('.pop-frame[role="dialog"]');
  if (pop) {
    if (!pop.id) return null;
    const trigger = document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(pop.id)}"]`);
    return trigger?.closest<HTMLElement>(".cell") ?? null;
  }
  return target.closest<HTMLElement>(".cell");
}

export const editableCell = (cell: Element): boolean => !!cell.querySelector(EDIT);

/** Focus a cell's editor and open it when its kind opens. False when the cell has no editor that takes the focus. */
export function activateCell(cell: HTMLElement): boolean {
  const el = cell.querySelector<HTMLElement>(EDIT);
  if (!el) return false;
  const focusable = el.matches(FOCUSABLE_IN) ? el : el.querySelector<HTMLElement>(FOCUSABLE_IN) ?? el;
  focusable.focus({ preventScroll: true });
  if (!cell.contains(document.activeElement)) return false;
  cell.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  // The focus can mount the trigger again (a cell's popover parts mount on first focus, LazyPopover): find it again.
  if (el.dataset.cellEdit === "open") cell.querySelector<HTMLElement>(EDIT)?.click();
  return true;
}

/** Activate the first cell of `cells` that takes the focus. */
export function activateFirst(cells: HTMLElement[]): boolean {
  return cells.some((c) => activateCell(c));
}

/** The editable cells of a table row (`.grid-row.body`), in order. `from`: the cell that Tab leaves. It stays in the
 *  list: a text box that is open has replaced its cell's `data-cell-edit` element, and without the cell the place in
 *  the row is not known (Tab then went to the row's first cell, Shift+Tab to the row above). */
export function rowCells(row: Element, from?: Element): HTMLElement[] {
  return Array.from(row.querySelectorAll<HTMLElement>(":scope > .cell")).filter((c) => c === from || editableCell(c));
}

/** The editable cells of a `.prop-list`, in order (not those of a list inside it). `from`: as for `rowCells`. */
export function listCells(list: Element, from?: Element): HTMLElement[] {
  return Array.from(list.children)
    .filter((el) => el.classList.contains("prop-value"))
    .map((v) => v.querySelector<HTMLElement>(".cell"))
    .filter((c): c is HTMLElement => !!c && (c === from || editableCell(c)));
}

const modified = (e: React.KeyboardEvent) => e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented || e.nativeEvent.isComposing;

/** Move to the cell `next` gives, from the cell of a Tab keydown: `next(cell, step)` returns the cells to try in order, or
 *  an element to focus as it is (the add row's input). With nothing to go to, the browser's Tab goes on from the cell's
 *  trigger, so an open popover closes and the focus does not go into it. True when the key was handled. */
function tabFrom(e: React.KeyboardEvent, scopeOf: (cell: HTMLElement) => Element | null,
  next: (cell: HTMLElement, scope: Element, step: 1 | -1) => (HTMLElement | null)[]): boolean {
  if (e.key !== "Tab" || modified(e)) return false;
  const target = e.target as HTMLElement;
  // Tab indents in a text area, but for long text's quick editor, which opens on Tab and so must let Tab go on.
  if (target.closest("textarea:not(.long-text-quick), [contenteditable]")) return false;
  const cell = ownerCell(target);
  const scope = cell && scopeOf(cell);
  if (!cell || !scope) return false;
  const step = e.shiftKey ? -1 : 1;
  // The list says now what Tab commits, while it is in the page. The commit itself comes after the focus moved on:
  // the popover then closes as it does on any Tab, because the focus left it. A commit first closed it another way,
  // and the next cell's popover then opened without the focus.
  const asked: TabCommit = {};
  if (!cell.contains(target)) target.dispatchEvent(new CustomEvent<TabCommit>(TAB_COMMIT, { bubbles: true, detail: asked }));
  const commit = () => asked.run?.();
  for (const to of next(cell, scope, step)) {
    if (!to) continue;
    const done = to.classList.contains("cell") ? activateCell(to) : (to.focus(), document.activeElement === to);
    if (done) {
      e.preventDefault();
      e.stopPropagation();
      commit();
      return true;
    }
  }
  // Nothing to go to: from a popover, let the browser's Tab go on from the cell's trigger.
  if (!cell.contains(target)) {
    const trigger = cell.querySelector<HTMLElement>(EDIT);
    trigger?.focus();
    e.stopPropagation();
    commit();
  }
  return false;
}

/** Tab in a `.prop-list`: the next or previous field. Put it on the list's `onKeyDownCapture`: an open popover's focus
 *  loop (Radix) would otherwise take Tab first. */
export function propListTab(e: React.KeyboardEvent) {
  tabFrom(e, (cell) => {
    const list = cell.closest(".prop-list");
    return list === e.currentTarget ? list : null;
  }, (cell, list, step) => {
    const cells = listCells(list, cell);
    const at = cells.indexOf(cell);
    return step > 0 ? cells.slice(at + 1) : cells.slice(0, Math.max(at, 0)).reverse();
  });
}

/** The rows of a table, in order: a top-level table's rows go on across its groups; a subitem table's are its own. */
export function tableRows(row: HTMLElement): HTMLElement[] {
  const wrap = row.closest(".subitems-wrap");
  const scope = wrap ?? row.closest(".group-list") ?? row.closest(".grid-frame");
  if (!scope) return [row];
  return Array.from(scope.querySelectorAll<HTMLElement>(".grid-row.body")).filter((r) => r.closest(".subitems-wrap") === wrap);
}

/** The rows of the same table and group (`.grid-frame`). */
function frameRows(row: HTMLElement): HTMLElement[] {
  const frame = row.closest(".grid-frame");
  if (!frame) return [row];
  return Array.from(frame.querySelectorAll<HTMLElement>(".grid-row.body")).filter((r) => r.closest(".grid-frame") === frame);
}

/** The "+ Add item" input under a table: the one of the row's group (or subitem table), not one inside it. */
function addInput(row: HTMLElement): HTMLInputElement | null {
  const section = row.closest("section.group");
  if (!section) return null;
  const inputs = Array.from(section.querySelectorAll<HTMLInputElement>(".add-row input:not(:disabled)")).filter((i) => i.closest("section.group") === section);
  return inputs[inputs.length - 1] ?? null;
}

/** Tab in a table: the next or previous cell of the row; past the row's end, the next row's first cell, and past the
 *  group's last row, its "+ Add item" input; before the row's start, the previous row's last cell. True when handled.
 *  Put it on the table's `onKeyDownCapture`, as `propListTab`. */
export function gridTab(e: React.KeyboardEvent): boolean {
  return tabFrom(e, (cell) => cell.closest<HTMLElement>(".grid-row.body"), (cell, row, step) => {
    const cells = rowCells(row, cell);
    const at = cells.indexOf(cell);
    const here = step > 0 ? cells.slice(at + 1) : cells.slice(0, Math.max(at, 0)).reverse();
    const rows = frameRows(row as HTMLElement);
    const other = rows[rows.indexOf(row as HTMLElement) + step];
    if (other) {
      const there = rowCells(other);
      return [...here, ...(step > 0 ? there : there.reverse())];
    }
    return step > 0 ? [...here, addInput(row as HTMLElement)] : here;
  });
}

/** After the add row made an item: open the editor of its first cell after the name, once its row is in the page. A
 *  row the board's filters hide never comes: it stops trying after about a second. */
export function editNewRow(rowId: string, near: Element | null) {
  let tries = 60;
  const find = () => {
    const sel = `.grid-row.body[data-row-id="${CSS.escape(rowId)}"]`;
    const row = (near?.isConnected ? near.querySelector<HTMLElement>(sel) : null) ?? document.querySelector<HTMLElement>(sel);
    if (row) {
      const cells = rowCells(row);
      if (!activateFirst(cells.filter((c) => !c.classList.contains("primary")))) activateFirst(cells);
      return;
    }
    if (--tries > 0) requestAnimationFrame(find);
  };
  requestAnimationFrame(find);
}
