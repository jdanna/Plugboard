/** Keys that act on what the pointer is over (Space maximizes a widget, ←/→ close and open a board group or an item's
 *  subitems). They give way to anything else that uses the key: typing, a focused cell (arrows move between cells) or
 *  checkbox, a text selection, an open menu or modal dialog, a modifier. With `over` (what the key is for), a cell or
 *  checkbox focused outside it doesn't keep the key: it's left focused from an earlier click, and the pointer has moved on. */
export function hoverKeyFree(e: KeyboardEvent, over?: Element): boolean {
  if (e.defaultPrevented || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
  const focus = document.activeElement;
  if (focus?.closest("input:not([type=checkbox], [type=radio]), textarea, select, [contenteditable=true]")) return false;
  const holder = focus?.closest("input, .cell");
  if (holder && (!over || over.contains(holder))) return false;
  const sel = document.getSelection();
  if (sel && !sel.isCollapsed) return false;
  return !document.querySelector("[role=menu], [role=listbox], [role=dialog][aria-modal=true]");
}

/** The innermost element matching `selector` that the pointer is over. */
export function hovered<T extends Element = HTMLElement>(selector: string): T | null {
  const all = document.querySelectorAll<T>(`${selector}:hover`);
  return all.length ? all[all.length - 1] : null;
}
