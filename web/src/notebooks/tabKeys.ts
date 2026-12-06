/** Tab and Shift+Tab in the notebook editor (and Markdown textareas: lib/indent.ts). Lists nest and tables move between
 *  cells with their own extensions' keys; code indents by spaces, paragraphs by em spaces, and any other Tab does nothing:
 *  it never moves the focus. */
import { Extension, type AnyExtension, type Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { indentEdit } from "../lib/indent";

/** Markdown reads leading tabs and spaces as a code block; em spaces come back as they were. */
export const INDENT = "  ";
const LEADING = /^ {1,2}/;
const TRAILING = / {1,2}$/;

function indentCode(editor: Editor, out: boolean): boolean {
  const { $from, $to } = editor.state.selection;
  if (!$from.parent.type.spec.code || !$from.sameParent($to)) return false;
  const edit = indentEdit($from.parent.textContent, $from.parentOffset, $to.parentOffset, out);
  if (!edit) return true;
  const base = $from.start();
  const tr = editor.state.tr;
  if (edit.insert) tr.insertText(edit.insert, base + edit.from, base + edit.to);
  else tr.delete(base + edit.from, base + edit.to);
  editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, base + edit.start, base + edit.end)).scrollIntoView());
  return true;
}

/** Paragraphs outside lists and tables. A caret indents where it is; a selection indents the paragraphs it touches. */
function indentParagraphs(editor: Editor, out: boolean): boolean {
  const { state } = editor;
  const { selection: sel, tr } = state;
  if (!(sel instanceof TextSelection)) return true;
  const { $from } = sel;
  const free = (parent: string) => parent === "doc" || parent === "blockquote";
  if (sel.empty && $from.parent.type.name === "paragraph" && free($from.node(-1).type.name)) {
    const before = out && TRAILING.exec($from.parent.textBetween(0, $from.parentOffset, undefined, "￼"))?.[0].length;
    if (!out) tr.insertText(INDENT, $from.pos);
    else if (before) tr.delete($from.pos - before, $from.pos);
  }
  if (!tr.docChanged && (out || !sel.empty)) {
    state.doc.nodesBetween(sel.from, sel.to, (node, pos, parent) => {
      if (node.type.name !== "paragraph" || !parent || !free(parent.type.name)) return;
      const at = tr.mapping.map(pos + 1);
      if (!out) { if (node.content.size) tr.insertText(INDENT, at); return; }
      const lead = LEADING.exec(node.textBetween(0, node.content.size, undefined, "￼"))?.[0].length;
      if (lead) tr.delete(at, at + lead);
    });
  }
  if (tr.docChanged) editor.view.dispatch(tr.scrollIntoView());
  return true;
}

const keys = (name: string, priority: number, run: (editor: Editor, out: boolean) => boolean) => Extension.create({
  name,
  priority,
  addKeyboardShortcuts() {
    return { Tab: () => run(this.editor, false), "Shift-Tab": () => run(this.editor, true) };
  },
});

/** Code before a list would sink the item it's in; the rest after lists and tables have passed on the key. */
export const tabKeys: AnyExtension[] = [keys("codeTabKeys", 900, indentCode), keys("tabKeys", 1, indentParagraphs)];
