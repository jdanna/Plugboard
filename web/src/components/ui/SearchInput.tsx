import { MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { useEffect, useRef, type Ref } from "react";
import { cx } from "../../lib/util";
import { nativeContextMenu } from "./menu";

/** ⌘S / Ctrl+S jumps to the returned ref's search box instead of saving the page; not from inside a dialog or while a modal
 *  is open. For a page's one main search (a board's toolbar, a pane's header). */
export function useSearchShortcut() {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "s") return;
      if ((e.target as Element | null)?.closest?.("[role=dialog]") || document.querySelector("[role=dialog][aria-modal=true]")) return;
      e.preventDefault();
      ref.current?.focus();
      ref.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return ref;
}

/** The search box with a magnifier, as on board toolbars. */
export function SearchInput({ value, onChange, placeholder = "Search", title, className, autoFocus, ref }: {
  value: string; onChange: (v: string) => void; placeholder?: string; title?: string; className?: string; autoFocus?: boolean;
  ref?: Ref<HTMLInputElement>;
}) {
  return (
    <div className={cx("row search", className)} style={{ position: "relative" }}>
      <MagnifyingGlassIcon style={{ position: "absolute", left: 10, color: "var(--subtle)" }} />
      <input ref={ref} className="input" style={{ paddingLeft: 30, minHeight: 32, height: 32 }} placeholder={placeholder} title={title}
        value={value} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} {...nativeContextMenu} />
    </div>
  );
}
