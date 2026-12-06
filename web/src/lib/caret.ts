/** Where the caret at `pos` sits in a textarea, relative to its padding box's top-left with scrolling applied: a hidden
 *  copy of the textarea's text and styles, measured up to `pos`. */
const COPIED = [
  "box-sizing", "width", "border-top-width", "border-right-width", "border-bottom-width", "border-left-width", "padding-top",
  "padding-right", "padding-bottom", "padding-left", "font-style", "font-variant", "font-weight", "font-stretch", "font-size",
  "line-height", "font-family", "text-align", "text-transform", "text-indent", "letter-spacing", "word-spacing", "tab-size",
];

export function caretOffset(el: HTMLTextAreaElement, pos: number): { left: number; top: number; height: number } {
  const cs = getComputedStyle(el);
  const copy = document.createElement("div");
  for (const p of COPIED) copy.style.setProperty(p, cs.getPropertyValue(p));
  Object.assign(copy.style, { position: "absolute", visibility: "hidden", top: "0", left: "-9999px", whiteSpace: "pre-wrap",
    overflowWrap: "break-word", overflow: "hidden" });
  copy.textContent = el.value.slice(0, pos);
  const mark = document.createElement("span");
  mark.textContent = el.value.slice(pos) || ".";
  copy.appendChild(mark);
  document.body.appendChild(copy);
  const height = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
  const out = { left: mark.offsetLeft - el.scrollLeft, top: mark.offsetTop - el.scrollTop, height };
  copy.remove();
  return out;
}
