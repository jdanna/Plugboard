import { useQuery } from "@tanstack/react-query";
import { Popover } from "radix-ui";
import { useMemo, useState } from "react";
import { HoverScroll, PopoverBox } from "../components/ui/HoverScroll";
import { cx, isEnter } from "../lib/util";
import { MdiIcon, TypeIcon } from "./icons";

interface Entry { name: string; words: string }

const SHOWN = 240;
const SUGGESTED = [
  "text", "numeric", "calendar", "clock-outline", "account", "account-group", "email-outline", "phone", "link-variant", "paperclip",
  "tag-outline", "flag-outline", "star-outline", "heart-outline", "bookmark-outline", "check-circle-outline", "alert-circle-outline",
  "information-outline", "progress-check", "timer-sand", "cash", "currency-usd", "percent", "chart-line", "chart-bar", "map-marker-outline",
  "home-outline", "domain", "briefcase-outline", "rocket-launch-outline", "lightbulb-outline", "bug-outline", "wrench-outline", "cog-outline",
  "lock-outline", "eye-outline", "thumb-up-outline", "fire", "flash-outline", "web", "truck-outline", "cart-outline", "package-variant",
  "comment-outline", "format-list-checks", "priority-high", "shield-check-outline", "school-outline",
];

async function loadIndex(): Promise<Entry[]> {
  const text = (await import("virtual:mdi-index")).default;
  return text.split("\n").map((line) => {
    const [name, words = ""] = line.split("\t");
    return { name, words };
  });
}

/** Every query word must appear in the name, an alias or a tag; whole name parts rank above partial matches, and
 *  name matches above alias/tag matches. */
function search(index: Entry[], q: string): string[] {
  const words = q.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) {
    const known = new Set(index.map((e) => e.name));
    return SUGGESTED.filter((n) => known.has(n));
  }
  const exact = words.join("-");
  const hits: [number, string][] = [];
  for (const e of index) {
    const parts = e.name.split("-");
    let score = e.name === exact ? 100 : 0;
    for (const w of words) {
      if (parts.includes(w)) score += 4;
      else if (e.name.includes(w)) score += 2;
      else if (e.words.includes(w)) score += 1;
      else { score = -1; break; }
    }
    if (score >= 0) hits.push([score - parts.length * 0.1, e.name]);
  }
  return hits.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1])).map((h) => h[1]);
}

/** Button showing a column's icon; opens a search over Material Design Icons. `onChange(null)` restores the type icon. */
export function IconPicker({ type, value, onChange }: { type: string; value: string | null; onChange: (icon: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const index = useQuery({ queryKey: ["mdi-index"], queryFn: loadIndex, staleTime: Infinity, gcTime: Infinity, enabled: open });
  const results = useMemo(() => search(index.data ?? [], q), [index.data, q]);
  const pick = (icon: string | null) => { onChange(icon); setOpen(false); };

  return (
    <Popover.Root open={open} onOpenChange={(o) => { setOpen(o); if (!o) setQ(""); }}>
      <Popover.Trigger asChild>
        <button className="btn icon" title={value ? `Icon: ${value}` : "Choose an icon"} aria-label="Column icon">
          <TypeIcon type={type} icon={value} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <PopoverBox collisionPadding={8} className="popover icon-picker" sideOffset={4} align="start">
          <input className="input" autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search Material Design Icons"
            onKeyDown={(e) => { if (isEnter(e) && results[0]) { e.preventDefault(); pick(results[0]); } }} />
          <HoverScroll className="icon-grid">
            {results.slice(0, SHOWN).map((name) => (
              <button key={name} className={cx("icon-cell", name === value && "active")} title={name} aria-label={name} onClick={() => pick(name)}>
                <MdiIcon name={name} size={20} />
              </button>
            ))}
          </HoverScroll>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="hint">
              {index.isLoading ? "Loading icons…" : index.isError ? "Couldn't load icons"
                : !q.trim() ? "Suggestions" : results.length > SHOWN ? `${SHOWN} of ${results.length}, refine your search` : `${results.length} icons`}
            </span>
            <button className="btn ghost sm" disabled={!value} onClick={() => pick(null)}>Use type icon</button>
          </div>
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}
