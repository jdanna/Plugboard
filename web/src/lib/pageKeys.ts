/** Page Up/Down scroll whatever is under the mouse (a kanban column, the board, a panel), not the focused element's
 *  scroller: browsers aim the keys at the focused cell's `.grid-scroll`, which only scrolls sideways, so nothing moved. */
export function installPageKeys(): () => void {
  let pointer: { x: number; y: number } | null = null;
  const onMove = (e: PointerEvent) => { pointer = { x: e.clientX, y: e.clientY }; };
  const onKey = (e: KeyboardEvent) => {
    if ((e.key !== "PageDown" && e.key !== "PageUp") || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const t = e.target as HTMLElement | null;
    if (t?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable=false])")) return;
    const down = e.key === "PageDown";
    let el: Element | null = (pointer && document.elementFromPoint(pointer.x, pointer.y)) || (document.activeElement as Element | null);
    for (; el && el !== document.documentElement; el = el.parentElement) {
      if (!(el instanceof HTMLElement) || el.scrollHeight <= el.clientHeight + 1) continue;
      const { overflowY } = getComputedStyle(el);
      if (overflowY !== "auto" && overflowY !== "scroll" && overflowY !== "overlay") continue;
      const room = down ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop;
      if (room < 1) continue;
      e.preventDefault();
      el.scrollBy({ top: (down ? 1 : -1) * Math.max(40, el.clientHeight - 48) });
      return;
    }
  };
  window.addEventListener("pointermove", onMove, { passive: true });
  window.addEventListener("keydown", onKey);
  return () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("keydown", onKey);
  };
}
