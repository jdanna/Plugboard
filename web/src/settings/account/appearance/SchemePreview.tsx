import { useMemo, type CSSProperties } from "react";
import { cx } from "../../../lib/util";
import { schemeVars } from "../../../theme/engine";
import type { Scheme } from "../../../theme/schemes";

const ROWS: { width: string; label: string }[] = [
  { width: "62%", label: "green" },
  { width: "48%", label: "amber" },
  { width: "56%", label: "red" },
];

/** A miniature Plugboard drawn with the scheme's tokens, which are set on this element only. */
export function SchemePreview({ scheme, large }: { scheme: Scheme; large?: boolean }) {
  const style = useMemo(() => schemeVars(scheme) as CSSProperties, [scheme]);
  return (
    <div className={cx("scheme-preview", large && "large")} style={style} aria-hidden>
      <div className="sp-side">
        <span className="sp-brand" />
        <span className="sp-line" />
        <span className="sp-line active" />
        <span className="sp-line short" />
      </div>
      <div className="sp-main">
        <div className="sp-top">
          <span className="sp-title" />
          <span className="sp-btn" />
        </div>
        <div className="sp-grid">
          {ROWS.map((r) => (
            <div key={r.label} className="sp-row">
              <span className="sp-text" style={{ width: r.width }} />
              <span className="sp-pill" style={{ "--c": `var(--c-${r.label})` } as CSSProperties} />
            </div>
          ))}
        </div>
        <span className="sp-muted" />
      </div>
    </div>
  );
}
