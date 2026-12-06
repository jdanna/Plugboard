/** Ghosts: faint, abstract drawings of what a tile stands for, in its lower right corner (drawn like the color scheme
 *  previews). Page tiles (PagesWidget) show what each kind of page holds; the Add widget picker shows each widget type.
 *  Each varies with its seed and always looks the same for it. */
import type { CSSProperties } from "react";

export const GHOST_PILLS = ["green", "amber", "red", "blue", "violet", "teal", "orange"];

const tint = (name: string) => ({ "--c": `var(--c-${name})` }) as CSSProperties;
/** One of the pill colors, picked by a seeded sequence. */
const anyTint = (next: (n: number) => number) => tint(GHOST_PILLS[next(GHOST_PILLS.length)]);

/** A seeded sequence, so each page's ghost always looks the same. */
export function seeded(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return (n: number) => {
    h = (Math.imul(h, 1103515245) + 12345) | 0;
    return (h >>> 8) % n;
  };
}

/** A faint, abstract table behind a board tile (drawn like the color scheme previews); its rows vary with the board. */
export function GhostTable({ seed }: { seed: string }) {
  const next = seeded(seed);
  const rows = Array.from({ length: 4 }, () => ({ text: 38 + next(40), pill: anyTint(next), num: 12 + next(16) }));
  return (
    <div className="ghost-table" aria-hidden>
      <div className="gt-head"><span /><span /><span /></div>
      {rows.map((r, i) => (
        <div key={i} className="gt-row">
          <span className="gt-text" style={{ width: `${r.text}%` }} />
          <span className="gt-pill" style={r.pill} />
          <span className="gt-num" style={{ width: `${r.num}%` }} />
        </div>
      ))}
    </div>
  );
}

/** A notebook tile's counterpart of GhostTable: a heading, lines of text and a reference chip, varying with the notebook. */
export function GhostPage({ seed }: { seed: string }) {
  const next = seeded(seed);
  const lines = Array.from({ length: 4 }, () => 55 + next(40));
  const chipAt = next(4);
  const heading = 30 + next(25);
  return (
    <div className="ghost-page" aria-hidden>
      <span className="gp-heading" style={{ width: `${heading}%` }} />
      {lines.map((w, i) => (
        <div key={i} className="gp-line">
          <span className="gp-text" style={{ width: `${i === chipAt ? w - 30 : w}%` }} />
          {i === chipAt && <span className="gp-chip" style={anyTint(next)} />}
        </div>
      ))}
    </div>
  );
}

/** A pane tile's ghost: a little dashboard of widget cards on a 6-column grid, each with a hint of what it shows (bars,
 *  table lines, Kanban cards or a big number). The arrangement varies with the pane. */
export function GhostDash({ seed }: { seed: string }) {
  const next = seeded(seed);
  // Two rows of cards whose widths fill the 6 columns: 2+4, 3+3, 4+2 or 2+2+2, chosen per row.
  const SPLITS = [[2, 4], [3, 3], [4, 2], [2, 2, 2]];
  const rows = [SPLITS[next(SPLITS.length)], SPLITS[next(3)]];
  const KINDS = ["bars", "lines", "cards", "number"] as const;
  let k = next(KINDS.length);
  return (
    <div className="ghost-dash" aria-hidden>
      {rows.flatMap((spans, r) => spans.map((w, i) => {
        const kind = KINDS[k++ % KINDS.length];
        return (
          <div key={`${r}-${i}`} className={`gd-card gd-${kind}`} style={{ gridColumn: `span ${w}`, ...anyTint(next) }}>
            {kind === "bars" && Array.from({ length: w + 2 }, (_, j) => <span key={j} style={{ height: `${30 + next(65)}%` }} />)}
            {kind === "lines" && Array.from({ length: 3 }, (_, j) => <span key={j} style={{ width: `${45 + next(50)}%` }} />)}
            {kind === "cards" && Array.from({ length: Math.min(w, 3) }, (_, j) => <span key={j} />)}
            {kind === "number" && <><span className="gd-num" /><span className="gd-label" /></>}
          </div>
        );
      }))}
    </div>
  );
}

/** The Pages widget: a little grid of page tiles, each with its color across the top and a name. */
export function GhostTiles({ seed }: { seed: string }) {
  const next = seeded(seed);
  return (
    <div className="ghost-card ghost-tiles" aria-hidden>
      {Array.from({ length: 6 }, (_, i) => (
        <span key={i} className="gx-tile" style={anyTint(next)}><i style={{ width: `${45 + next(40)}%` }} /></span>
      ))}
    </div>
  );
}

/** A summary: figures over their labels, one with a bar of how its values split. */
export function GhostStats({ seed }: { seed: string }) {
  const next = seeded(seed);
  return (
    <div className="ghost-card ghost-stats" aria-hidden>
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="gx-stat">
          <span className="gd-num" style={{ width: `${30 + next(40)}%` }} />
          {i === 1 ? (
            <span className="gx-split">{[0, 1, 2].map((j) => <i key={j} style={{ flex: 1 + next(4), ...anyTint(next) }} />)}</span>
          ) : <span className="gd-label" style={{ width: `${50 + next(40)}%` }} />}
        </div>
      ))}
    </div>
  );
}

/** A chart: pairs of bars (two series) over grid lines. */
export function GhostChart({ seed }: { seed: string }) {
  const next = seeded(seed);
  return (
    <div className="ghost-card ghost-chart" aria-hidden>
      {Array.from({ length: 6 }, (_, i) => (
        <span key={i} className="gx-pair">
          <i style={{ height: `${30 + next(65)}%`, ...tint("blue") }} />
          <i style={{ height: `${20 + next(60)}%`, ...tint("teal") }} />
        </span>
      ))}
    </div>
  );
}

/** A calendar: weeks of days, some with an item, and one item spanning a few days. */
export function GhostCalendar({ seed }: { seed: string }) {
  const next = seeded(seed);
  const span = { row: 2 + next(2), col: 1 + next(3), len: 3 };
  return (
    <div className="ghost-card ghost-calendar" aria-hidden>
      {Array.from({ length: 28 }, (_, i) => {
        const row = Math.floor(i / 7) + 1, col = (i % 7) + 1;
        const spanned = row === span.row && col >= span.col && col < span.col + span.len;
        const item = !spanned && next(3) === 0;
        return (
          <span key={i} className="gx-day" style={{ gridRow: row, gridColumn: col }}>
            {item && <i style={anyTint(next)} />}
          </span>
        );
      })}
      <span className="gx-range" style={{ gridRow: span.row, gridColumn: `${span.col} / span ${span.len}`, ...tint("violet") }} />
    </div>
  );
}

/** Correlate: two boards' items side by side, linked across. */
export function GhostCorrelate({ seed }: { seed: string }) {
  const next = seeded(seed);
  const rows = (n: number) => Array.from({ length: n }, (_, i) => <span key={i} className="gx-item"><i style={{ width: `${40 + next(50)}%` }} /></span>);
  const links = [[0, next(2)], [1, next(3)], [2, 2 + next(2)], [3, 3]];
  return (
    <div className="ghost-card ghost-correlate" aria-hidden>
      <div className="gx-side" style={tint("blue")}>{rows(4)}</div>
      <svg viewBox="0 0 24 88" preserveAspectRatio="none">
        {links.map(([a, b], i) => <path key={i} d={`M0 ${11 + a * 22} C12 ${11 + a * 22} 12 ${11 + b * 22} 24 ${11 + b * 22}`} />)}
      </svg>
      <div className="gx-side" style={tint("amber")}>{rows(4)}</div>
    </div>
  );
}

/** Gantt: bars stepping down and across. */
export function GhostGantt({ seed }: { seed: string }) {
  const next = seeded(seed);
  return (
    <div className="ghost-card ghost-gantt" aria-hidden>
      {[0, 1, 2, 3, 4].map((i) => <i key={i} style={{ ...anyTint(next), marginLeft: `${i * 13 + next(6)}%`, width: `${26 + next(22)}%` }} />)}
    </div>
  );
}

/** Combine: boards stacked behind one table whose rows come from each of them. */
export function GhostCombine({ seed }: { seed: string }) {
  const next = seeded(seed);
  const from = ["blue", "violet"];
  return (
    <div className="ghost-combine" aria-hidden>
      <span className="gx-sheet" /><span className="gx-sheet" />
      <div className="ghost-table">
        <div className="gt-head"><span /><span /><span /></div>
        {from.flatMap((c) => [0, 1].map((j) => (
          <div key={`${c}${j}`} className="gt-row gx-from" style={tint(c)}>
            <span className="gt-text" style={{ width: `${38 + next(40)}%` }} />
            <span className="gt-num" style={{ width: `${12 + next(16)}%` }} />
          </div>
        )))}
      </div>
    </div>
  );
}
