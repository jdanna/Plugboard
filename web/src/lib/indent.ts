/** The Tab key in text editors: Tab indents and Shift+Tab outdents instead of moving the focus. Escape, then Tab, still
 *  moves it, so the keyboard can always leave. The rich editor's part is notebooks/tabKeys.ts. */
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

const UNIT = "  ";
const LIST_LINE = /^\s*([-*+]|\d+[.)])\s/;

/** Replace `from`–`to` with `insert`, then select `start`–`end`. */
export interface IndentEdit { from: number; to: number; insert: string; start: number; end: number }

/** What Tab (or Shift+Tab, `out`) does to plain text with `start`–`end` selected: a caret takes spaces where it is, a
 *  selection moves its lines. `lists`: in a Markdown list item, a caret moves the line too. Null: nothing to change. */
export function indentEdit(text: string, start: number, end: number, out: boolean, lists = false): IndentEdit | null {
  const from = text.lastIndexOf("\n", start - 1) + 1;
  // A selection ending at the start of a line doesn't reach into it.
  const last = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const eol = text.indexOf("\n", last);
  const to = eol < 0 ? text.length : eol;
  if (!out && start === end && !(lists && LIST_LINE.test(text.slice(from, to)))) {
    return { from: start, to: start, insert: UNIT, start: start + UNIT.length, end: start + UNIT.length };
  }
  const single = !text.slice(from, to).includes("\n");
  let at = from, newStart = start, newEnd = end;
  const lines = text.slice(from, to).split("\n").map((line) => {
    const cut = out ? (/^(\t| {1,2})/.exec(line)?.[0].length ?? 0) : 0;
    const add = out || (!line && !single) ? "" : UNIT;
    const shift = (pos: number) => (out ? -Math.min(cut, Math.max(0, pos - at)) : pos >= at ? add.length : 0);
    newStart += shift(start);
    if (at <= last) newEnd += shift(end);
    at += line.length + 1;
    return add + line.slice(cut);
  });
  const insert = lines.join("\n");
  return insert === text.slice(from, to) ? null : { from, to, insert, start: newStart, end: newEnd };
}

// The editor Escape was just pressed in: its next Tab moves the focus.
const leaving = new WeakSet<EventTarget>();

/** Whether this key is a Tab that should move the focus. Give it every key pressed in the editor. */
export function tabLeaves(e: KeyboardEvent, editor: EventTarget): boolean {
  if (e.key === "Shift") return false;
  const leaves = e.key === "Tab" && leaving.has(editor);
  if (e.key === "Escape") leaving.add(editor);
  else leaving.delete(editor);
  return leaves;
}

/** A Markdown textarea's `onKeyDown`. Edits through the browser, so undo takes them back. */
export function textareaTabKeys(e: ReactKeyboardEvent<HTMLTextAreaElement>) {
  const t = e.currentTarget;
  if (t.readOnly || tabLeaves(e.nativeEvent, t)) return;
  if (e.key !== "Tab" || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return;
  e.preventDefault();
  e.stopPropagation(); // Dialogs and popovers wrap the focus on Tab, prevented or not.
  const edit = indentEdit(t.value, t.selectionStart, t.selectionEnd, e.shiftKey, true);
  if (!edit) return;
  t.setSelectionRange(edit.from, edit.to);
  const done = edit.insert ? document.execCommand("insertText", false, edit.insert) : document.execCommand("delete");
  if (!done) {
    t.setRangeText(edit.insert, edit.from, edit.to);
    t.dispatchEvent(new Event("input", { bubbles: true }));
  }
  t.setSelectionRange(edit.start, edit.end);
}
