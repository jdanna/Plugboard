import { CheckIcon, ChevronDownIcon, DividerHorizontalIcon } from "@radix-ui/react-icons";
import { Checkbox as RCheckbox, Dialog, Select as RSelect, Switch as RSwitch, Tooltip as RTooltip } from "radix-ui";
import type { ReactNode } from "react";
import { colorStyle, cx, hashColor, initials } from "../../lib/util";
import { HoverScroll } from "./HoverScroll";

const stop = (e: React.SyntheticEvent) => e.stopPropagation();

const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

/** Opening a dialog focuses its first control: the body's, not the title line's `aside` (a picker beside the title). */
function focusPastAside(e: Event) {
  const first = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(TABBABLE)].find((el) => !el.closest(".dialog-aside"));
  if (!first) return;
  e.preventDefault();
  first.focus();
}

/** A press outside a dialog closes it only on the dialog's own overlay. Radix counts a press on any node outside the
 *  React tree as outside: a browser extension's menu or a layer that it left on the page (seen in Firefox after a long
 *  session) closed the New item dialog when a dropdown in it was clicked. Escape and the overlay still close it. */
function overlayOnly(e: { detail: { originalEvent: PointerEvent }; preventDefault: () => void }) {
  const target = e.detail.originalEvent.target;
  if (!(target instanceof Element && target.classList.contains("overlay"))) e.preventDefault();
}

const keep = (e: Event | { preventDefault: () => void }) => e.preventDefault();

export function Modal({
  open, onOpenChange, title, aside, description, children, wide, footer, className, onSubmitKey, keepOpen,
}: {
  open: boolean; onOpenChange: (o: boolean) => void; title: ReactNode; description?: ReactNode; children?: ReactNode; wide?: boolean; footer?: ReactNode;
  className?: string;
  /** Controls at the right end of the title's line. */
  aside?: ReactNode;
  /** Ctrl+Enter (⌘+Enter on a Mac) anywhere in the dialog, its popovers too, unless something in it used the key. The
   *  focused field is blurred first, so an editor that saves on blur has saved; the call comes after that render. */
  onSubmitKey?: () => void;
  /** Only the dialog's own buttons close it: a press outside and Escape do nothing. For a dialog that shows a secret
   *  once (a new API key, a webhook's signing secret), where a slip would lose it. */
  keepOpen?: boolean;
}) {
  const submitKey = (e: React.KeyboardEvent) => {
    if (!onSubmitKey || e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.defaultPrevented || e.repeat
      || e.nativeEvent.isComposing) return;
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.();
    window.setTimeout(onSubmitKey);
  };
  const heading = <Dialog.Title className="dialog-title">{title}</Dialog.Title>;
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        {/* React events bubble out of portals to whatever rendered the dialog; a right-click in here mustn't open that
            element's context menu (the sidebar's, a page's or a widget's). */}
        <Dialog.Overlay className="overlay" onContextMenu={stop} />
        <Dialog.Content className={cx("dialog", wide && "wide", className)} aria-describedby={undefined} onContextMenu={stop}
          onOpenAutoFocus={aside ? focusPastAside : undefined} onPointerDownOutside={keepOpen ? keep : overlayOnly}
          onInteractOutside={keepOpen ? keep : undefined} onEscapeKeyDown={keepOpen ? keep : undefined} onKeyDown={onSubmitKey ? submitKey : undefined}>
          {aside ? <div className="dialog-head">{heading}<div className="dialog-aside">{aside}</div></div> : heading}
          {description ? <Dialog.Description className="dialog-desc">{description}</Dialog.Description> : <div style={{ height: 14 }} />}
          {children}
          {footer && <div className="dialog-footer">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface Option { value: string; label: ReactNode; disabled?: boolean }

export function Select({
  value, onChange, options, placeholder = "Select…", className, style, ariaLabel, disabled,
}: {
  value: string | null | undefined; onChange: (v: string) => void; options: Option[]; placeholder?: string; className?: string;
  style?: React.CSSProperties; ariaLabel?: string; disabled?: boolean;
}) {
  return (
    <RSelect.Root value={value ?? undefined} onValueChange={onChange} disabled={disabled}>
      <RSelect.Trigger className={cx("select-trigger", className)} style={style} aria-label={ariaLabel}>
        <RSelect.Value placeholder={<span className="subtle">{placeholder}</span>} />
        <RSelect.Icon><ChevronDownIcon /></RSelect.Icon>
      </RSelect.Trigger>
      <RSelect.Portal>
        <RSelect.Content collisionPadding={8} className="select-content" position="popper" sideOffset={5}>
          {/* HoverScroll's arrows, not Radix's: Radix's take room as they come and go, so the list jumped 22px at each
              end. The box around the viewport scrolls; the viewport keeps its whole height. */}
          <HoverScroll className="select-list">
            <RSelect.Viewport>
              {options.map((o) => (
                <RSelect.Item key={o.value} value={o.value} className="select-item" disabled={o.disabled}>
                  <RSelect.ItemIndicator className="select-item-indicator"><CheckIcon /></RSelect.ItemIndicator>
                  <RSelect.ItemText>{o.label}</RSelect.ItemText>
                </RSelect.Item>
              ))}
            </RSelect.Viewport>
          </HoverScroll>
        </RSelect.Content>
      </RSelect.Portal>
    </RSelect.Root>
  );
}

/** One of a few choices as joined buttons, a radio group (`inline`: a span, inside text or a toolbar). */
export function Segmented<T extends string>({ value, onChange, options, label, inline }: {
  value: T | undefined; onChange: (v: T) => void; options: readonly { value: T; label: ReactNode }[]; label: string; inline?: boolean;
}) {
  const Tag = inline ? "span" : "div";
  return (
    <Tag className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} className={cx("segment", value === o.value && "active")}
          onClick={() => o.value !== value && onChange(o.value)}>{o.label}</button>
      ))}
    </Tag>
  );
}

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <RSwitch.Root className="switch" checked={checked} onCheckedChange={onChange} aria-label={label}>
      <RSwitch.Thumb className="switch-thumb" />
    </RSwitch.Root>
  );
}

export function SwitchRow({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <div className="switch-row">
      <div>
        <div style={{ fontWeight: 600 }}>{label}</div>
        {hint && <div className="hint">{hint}</div>}
      </div>
      <Switch checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

/** `"indeterminate"` shows a dash (some children checked); clicking it reports `true`. */
export function Checkbox({ checked, onChange, label, disabled }: {
  checked: boolean | "indeterminate"; onChange: (v: boolean) => void; label?: string; disabled?: boolean;
}) {
  return (
    <RCheckbox.Root className="checkbox" checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(v === true)} aria-label={label}>
      {/* Shown by CSS while checked (ui.css), not Radix's Indicator, which reads the page's computed styles as it mounts: a
          table mounts hundreds of these while scrolling. */}
      <span aria-hidden>{checked === "indeterminate" ? <DividerHorizontalIcon width={17} height={17} /> : <CheckIcon width={18} height={18} />}</span>
    </RCheckbox.Root>
  );
}

export function Tip({ content, children }: { content: ReactNode; children: ReactNode }) {
  if (!content) return <>{children}</>;
  return (
    <RTooltip.Root delayDuration={350}>
      <RTooltip.Trigger asChild>{children}</RTooltip.Trigger>
      <RTooltip.Portal>
        <RTooltip.Content collisionPadding={8} className="tooltip" sideOffset={6}>{content}</RTooltip.Content>
      </RTooltip.Portal>
    </RTooltip.Root>
  );
}

export function Avatar({ name, image, size, seed }: { name?: string | null; image?: string | null; size?: "lg" | "xl"; seed?: string }) {
  return (
    <span className={cx("avatar", size)} style={colorStyle(hashColor(seed || name || "?"))} title={name ?? undefined}>
      {image ? <img src={image} alt="" /> : initials(name)}
    </span>
  );
}

/** A workspace's uploaded picture, or its initial. */
export function WorkspaceIcon({ name, image, size = 26 }: { name?: string | null; image?: string | null; size?: number }) {
  return (
    <span className="ws-initial" style={{ width: size, height: size, fontSize: Math.round(size / 2), borderRadius: Math.max(7, Math.round(size * 0.24)) }}>
      {image ? <img src={image} alt="" /> : name?.[0]?.toUpperCase() ?? "?"}
    </span>
  );
}

export function Pill({ color, children, solid }: { color?: string | null; children: ReactNode; solid?: boolean }) {
  return <span className={cx("pill", solid && "solid")} style={colorStyle(color)}>{children}</span>;
}

export function Spinner() {
  return <span className="spinner" role="status" aria-label="Loading" />;
}

/** An upload under way: a ring filling with the share of its bytes sent (`progress`, 0 to 1) and the percentage, then, once
 *  all are sent and the server is still at work (storing them, sending them on to Dropbox), a spinner. */
export function UploadMeter({ progress }: { progress: number | null }) {
  if (progress === null || progress >= 1) {
    return <span className="upload-meter" role="status"><Spinner /> {progress === null ? "Uploading…" : "Finishing…"}</span>;
  }
  const pct = Math.round(progress * 100);
  const r = 7, around = 2 * Math.PI * r;
  return (
    <span className="upload-meter" role="progressbar" aria-label="Uploading" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle className="upload-meter-track" cx="9" cy="9" r={r} />
        <circle className="upload-meter-done" cx="9" cy="9" r={r} strokeDasharray={around} strokeDashoffset={around * (1 - progress)} />
      </svg>
      Uploading {pct}%
    </span>
  );
}

export function Field({ label, hint, children, error }: { label: string; hint?: ReactNode; children: ReactNode; error?: string | null }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {error ? <span className="error-text">{error}</span> : hint ? <span className="hint">{hint}</span> : null}
    </label>
  );
}

/** A page title's placeholder: the `h1` of PageTitle with a bar in it, so it is exactly as tall as the title that replaces it. */
export function TitleSkeleton({ className = "board-title" }: { className?: string }) {
  return <h1 className={className} aria-hidden="true"><span className="sk-bar sk-title" /></h1>;
}

/** Placeholder bars shown while content loads. */
export function Skeleton({ rows = 6, header = false }: { rows?: number; header?: boolean }) {
  return (
    <div className="skeleton" aria-busy="true" aria-label="Loading">
      {header && <div className="sk-bar" style={{ width: 280, height: 30, marginBottom: 22 }} />}
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="sk-row">
          <div className="sk-bar" style={{ width: `${30 + ((i * 37) % 25)}%` }} />
          <div className="sk-bar" style={{ width: "14%" }} />
          <div className="sk-bar" style={{ width: "18%" }} />
        </div>
      ))}
    </div>
  );
}
