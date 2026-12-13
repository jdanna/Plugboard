import { Popover } from "radix-ui";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type TextareaHTMLAttributes } from "react";
import { PopoverBox } from "../components/ui/HoverScroll";
import { caretOffset } from "../lib/caret";
import { mentionQuery } from "../lib/mentions";
import { isEnter } from "../lib/util";

export interface TextChoice { key: string; icon: ReactNode; title: string; hint: string }

/** A textarea that offers `choices` while `@query` is typed before the caret (`onQuery`, null when it isn't). Picking one
 *  writes what `onPick` returns, and a space, in its place. */
export function PickTextarea<T extends TextChoice>({ value, onChange, choices, onQuery, onPick, onKeyDown, ...rest }: {
  value: string; onChange: (v: string) => void; choices: T[]; onQuery: (q: string | null) => void; onPick: (choice: T) => string;
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [at, setAt] = useState({ left: 0, top: 0 });
  const q = mentionQuery(value, caret);
  const query = q ? q.query : null;
  useEffect(() => onQuery(query), [query]); // eslint-disable-line react-hooks/exhaustive-deps
  const open = !!q && choices.length > 0 && dismissed !== q.start;

  useLayoutEffect(() => {
    if (!open || !ref.current || !q) return;
    const c = caretOffset(ref.current, q.start);
    setAt({ left: c.left, top: c.top + c.height });
  }, [open, q?.start, value]); // eslint-disable-line react-hooks/exhaustive-deps

  const track = () => setCaret(ref.current?.selectionStart ?? 0);
  const pick = (choice: T) => {
    if (!q) return;
    const text = `${onPick(choice)} `;
    const pos = q.start + text.length;
    onChange(value.slice(0, q.start) + text + value.slice(caret));
    setCaret(pos);
    setDismissed(q.start);  // what was picked still reads as a query that finds it
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(pos, pos); });
  };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open) {
      const i = Math.min(active, choices.length - 1);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((i + (e.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length);
        return;
      }
      if ((isEnter(e) && !e.metaKey && !e.ctrlKey) || (e.key === "Tab" && !e.shiftKey)) {
        e.preventDefault();
        e.stopPropagation();  // a popover around wraps the focus on Tab, prevented or not
        pick(choices[i]);
        return;
      }
    }
    onKeyDown?.(e);
  };

  return (
    <Popover.Root open={open} onOpenChange={(o) => !o && q && setDismissed(q.start)}>
      <div className="mention-input">
        <textarea {...rest} ref={ref} value={value} onKeyDown={keys} onKeyUp={track} onClick={track} onSelect={track}
          onChange={(e) => { onChange(e.target.value); setCaret(e.target.selectionStart); setActive(0); setDismissed(null); }}
          aria-expanded={open} aria-autocomplete="list" />
        <Popover.Anchor className="mention-anchor" style={{ left: at.left, top: at.top }} />
      </div>
      <Popover.Portal>
        <PopoverBox className="menu mention-picker" side="bottom" align="start" sideOffset={4} collisionPadding={8}
          onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => e.target === ref.current && e.preventDefault()}>
          {choices.map((c, i) => (
            <div key={c.key} className="menu-item" role="option" aria-selected={i === Math.min(active, choices.length - 1)}
              data-highlighted={i === Math.min(active, choices.length - 1) ? "" : undefined}
              onMouseEnter={() => setActive(i)} onMouseDown={(e) => { e.preventDefault(); pick(c); }}>
              {c.icon}
              <span className="truncate">{c.title}</span>
              <span className="shortcut truncate">{c.hint}</span>
            </div>
          ))}
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}
