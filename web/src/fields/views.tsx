/** Read-only renderers for every column type. Used in cells, the row panel and Reference columns. */
import { fileHref, openFile } from "../lib/files";
import { ExternalLinkIcon } from "@radix-ui/react-icons";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Avatar, Pill, Tip } from "../components/ui/primitives";
import { BoardContext, findField, useBoardCtx } from "../board/context";
import { useMeta } from "../lib/hooks";
import { entityOf, statusColor } from "../lib/integrations";
import type { Field, FileRef, RecordValue } from "../lib/types";
import { colorStyle, cx, formatBytes, formatDate, formatNumber, webHref } from "../lib/util";
import { dateVariants, isPast } from "./dates";
import { formatClock, formatDuration, timerOf, totalSeconds, useNow } from "./durations";
import { textWidth } from "./measure";
import { isEmptyValue as isEmpty, isMultiValued, numberFormatFor, referenceElement } from "./types";
import { htmlPreview, isHtmlColumn } from "./htmlText";
import { cellText } from "./text";
import { markdownPreview, memberNames } from "./markdownText";

/** `rowId`: the row holding the value, where the caller knows it (files open quicker with it, and on public links only so). */
export interface ViewProps { field: Field; value: any; rowId?: string }

/** The most characters and lines of a value that its tooltip shows. */
const TIP_CHARS = 1000;
const TIP_DELAY_MS = 350;
/** The window's width (ui.css `.text-tip-pop`) and the room it needs under the text. */
const TIP_WIDTH = 360;
const TIP_ROOM = 200;
export const TIP_LINES = 5;

/** Whether the element, or a box near it that cuts text off, shows less than it holds. */
function cutOff(el: HTMLElement, deep?: boolean): boolean {
  const cut = (x: Element) => x.scrollWidth > x.clientWidth + 1 || x.scrollHeight > x.clientHeight + 1;
  for (let x: HTMLElement | null = el, n = 0; x && n < 3; x = x.parentElement, n++) if (cut(x)) return true;
  // A chip or a list of chips: one of its parts can be the box that cuts the text.
  return !!deep && [...el.querySelectorAll("*")].some(cut);
}

/** Inside a `TextTip` of several values: the values' own tooltips are off, the outer one shows them all. */
const InTip = createContext(false);

/** The first lines of a long text for its tooltip, and whether the tooltip says more than the one line of a cell. */
export function tipLines(lines: string[]): { text: string; more: boolean } {
  const shown = lines.slice(0, TIP_LINES).join("\n");
  return { text: lines.length > TIP_LINES ? `${shown}\n…` : shown, more: lines.length > 1 };
}

/** Text with a tooltip that shows its content in a small window, when the place cuts the text off (`always`: also when
 *  it does not, for a long text that has more lines). Hundreds of cells render at once, so each stays one plain element:
 *  the check of the size runs on hover, and the window is a portal beside the element, not a Radix root around it (a
 *  new parent would make the element again under the pointer, and WebKit then sends it no leave event). */
export function TextTip({ text, always, className, style, group, children }: {
  text: string; always?: boolean; className?: string; style?: CSSProperties; children: ReactNode;
  /** The element is a chip or a list of chips with a layout of its own (no `text-tip` class); its parts' tooltips are off. */
  group?: boolean;
}) {
  const inner = useContext(InTip);
  const [at, setAt] = useState<CSSProperties | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hide = () => { clearTimeout(timer.current); timer.current = undefined; setAt(null); };
  useEffect(() => () => clearTimeout(timer.current), []);
  // A scroll or a press anywhere closes it: the element can move away or leave the page without a leave event.
  useEffect(() => {
    if (!at) return;
    window.addEventListener("scroll", hide, true);
    window.addEventListener("pointerdown", hide, true);
    return () => { window.removeEventListener("scroll", hide, true); window.removeEventListener("pointerdown", hide, true); };
  }, [at]);
  // A move starts the wait too: a cell that mounts its popover on the pointer's entry (LazyPopover) makes this element
  // again, and the new one gets no entry event.
  const wait = (e: React.PointerEvent<HTMLElement>) => {
    const el = e.currentTarget;
    if (at || timer.current !== undefined || e.pointerType === "touch" || e.buttons || !(always || cutOff(el, group))) return;
    timer.current = setTimeout(() => {
      if (!el.isConnected) return hide();
      // Under the text, or above it near the window's bottom; kept inside the window.
      const r = el.getBoundingClientRect();
      const left = Math.max(8, Math.min(r.left, window.innerWidth - TIP_WIDTH - 8));
      setAt(window.innerHeight - r.bottom < TIP_ROOM ? { left, bottom: window.innerHeight - r.top + 6 } : { left, top: r.bottom + 6 });
    }, TIP_DELAY_MS);
  };
  if (inner) return <span className={cx("text-tip", className)} style={style}>{children}</span>;
  const body = text.length > TIP_CHARS ? `${text.slice(0, TIP_CHARS)}…` : text;
  return (
    <>
      <span className={cx(!group && "text-tip", className)} style={style} onPointerLeave={hide} onPointerEnter={wait} onPointerMove={wait}>
        {group ? <InTip.Provider value>{children}</InTip.Provider> : children}
      </span>
      {at && createPortal(<div className="tooltip text-tip-pop" role="tooltip" style={at}><span className="text-tip-body">{body}</span></div>, document.body)}
    </>
  );
}

export function TextView({ value }: ViewProps) {
  return isEmpty(value) ? null : <TextTip text={String(value)}>{String(value)}</TextTip>;
}

/** Long text (Markdown, or HTML when the column says so) as plain text on one line: the first, then " …" when there's more.
 *  Its tooltip shows the first lines. */
export function LongTextView({ field, value }: ViewProps) {
  const names = memberNames(useContext(BoardContext)?.members);
  if (isEmpty(value)) return null;
  const lines = (isHtmlColumn(field) ? htmlPreview(String(value)) : markdownPreview(String(value), names)).split("\n");
  const tip = tipLines(lines);
  return <TextTip text={tip.text} always={tip.more}>{lines[0] + (lines.length > 1 ? " …" : "")}</TextTip>;
}

/** Schemes that run code or embed content; mirrors UNSAFE_SCHEMES in app/src/fields/basic.ts. */
const UNSAFE_SCHEME = /^(javascript|vbscript|data|blob|file):/i;

/** A value shown as a link: `href` builds the address (a scheme for email and phone), `external` opens web pages in a new
 *  tab and shows them without their scheme. */
function LinkView({ value, href: build, external }: ViewProps & { href: (v: string) => string; external?: boolean }) {
  if (isEmpty(value)) return null;
  const raw = build(String(value));
  // eslint-disable-next-line no-control-regex
  const href = UNSAFE_SCHEME.test(raw.replace(/[\u0000- ]/g, "")) ? undefined : raw;
  const label = external ? String(value).replace(/^https?:\/\//, "").replace(/\/$/, "") : String(value);
  return (
    <a href={href} target={external ? "_blank" : undefined} rel="noreferrer" onClick={(e) => e.stopPropagation()} className="truncate">
      {label}
    </a>
  );
}

export const EmailView = (p: ViewProps) => <LinkView {...p} href={(v) => `mailto:${v}`} />;
export const PhoneView = (p: ViewProps) => <LinkView {...p} href={(v) => `tel:${v}`} />;
export const UrlView = (p: ViewProps) => <LinkView {...p} href={(v) => v} external />;

export function NumberView({ field, value }: ViewProps) {
  if (isEmpty(value) || typeof value !== "number") return isEmpty(value) ? null : <>{String(value)}</>;
  return <span className="num">{formatNumber(value, field.config)}</span>;
}

export function RatingView({ field, value }: ViewProps) {
  const max = field.config.max ?? 5;
  return (
    <span className="stars" aria-label={`${value ?? 0} of ${max}`}>
      {Array.from({ length: max }, (_, i) => (
        <span key={i} className={`star ${i < (value ?? 0) ? "on" : ""}`}>★</span>
      ))}
    </span>
  );
}

/** Recorded time, or a running timer's clock, ticking. */
export function TimeTrackingView({ value }: ViewProps) {
  const timer = timerOf(value);
  const running = timer?.startedAt != null;
  const now = useNow(running);
  if (!timer) return null;
  const total = totalSeconds(timer, now);
  return <span className={cx("timer-time num", running && "running")}>{running ? formatClock(total) : formatDuration(total)}</span>;
}

export function CheckboxView({ value }: ViewProps) {
  return value ? <span style={{ color: "var(--accent)", fontWeight: 800 }}>✓</span> : null;
}

/** The width of the table cell a view is drawn in (GridCell), for views that shorten to fit it; unset elsewhere. */
export const CellWidth = createContext<number | null>(null);

// A cell's padding and border. Digits are tabular, so they're measured as zeros, two at least: "Nov 1" takes a form when
// "Nov 28" would, so a column of dates changes form together.
const CELL_INSET = 22;
const fits = (s: string, room: number) => textWidth(s.replace(/\d+/g, (n) => "0".repeat(Math.max(2, n.length)))) <= room;

/** A date in the longest form its cell fits (all of it outside tables), the full form in the tooltip when shortened. */
function FittedDate({ value, className, style }: { value: unknown; className: string; style?: CSSProperties }) {
  const width = useContext(CellWidth);
  const [full, text] = useMemo(() => {
    const all = dateVariants(value);
    return [all[0], width == null ? all[0] : all.find((s) => fits(s, width - CELL_INSET)) ?? all[all.length - 1]];
  }, [value, width]);
  return <span className={className} style={style} title={text !== full ? full : undefined}>{text}</span>;
}

export function DateView({ field, value }: ViewProps) {
  if (isEmpty(value)) return null;
  // Past days (and ranges that have ended) fade; times don't, they're often a record of when something happened.
  const overdue = field.type === "date" && !/T/.test(String(value)) && isPast(value);
  return <FittedDate value={value} className="num" style={overdue ? { color: "var(--muted)" } : undefined} />;
}

export function optionOf(field: Field, id: string) {
  return (field.config.options ?? []).find((o: any) => o.id === id) as { id: string; label: string; color: string } | undefined;
}

export function SelectView({ field, value }: ViewProps) {
  const ids: string[] = isEmpty(value) ? [] : Array.isArray(value) ? value : [value];
  return (
    <>
      {ids.map((id) => {
        const o = optionOf(field, id);
        return o ? <Pill key={id} color={o.color}>{o.label}</Pill> : null;
      })}
    </>
  );
}

export function PeopleView({ field, value }: ViewProps) {
  const { members } = useBoardCtx();
  const ids: string[] = isEmpty(value) ? [] : Array.isArray(value) ? value : [value];
  if (!ids.length) return null;
  const users = ids.map((id) => members.find((m) => m.id === id) ?? { id, name: "Former member", image: null });
  if (users.length === 1 && field.config.avatars_only) {
    return <Tip content={users[0].name}><span className="avatar-stack"><Avatar name={users[0].name} image={users[0].image} seed={users[0].id} /></span></Tip>;
  }
  if (users.length === 1) {
    return (
      <span className="row" style={{ gap: 7, minWidth: 0 }}>
        <Avatar name={users[0].name} image={users[0].image} seed={users[0].id} />
        <span className="truncate">{users[0].name}</span>
      </span>
    );
  }
  return (
    <Tip content={users.map((u) => u.name).join(", ")}>
      <span className="avatar-stack">
        {users.slice(0, 4).map((u) => <Avatar key={u.id} name={u.name} image={u.image} seed={u.id} />)}
        {users.length > 4 && <span className="avatar" style={{ background: "var(--surface-3)", color: "var(--muted)" }}>+{users.length - 4}</span>}
      </span>
    </Tip>
  );
}

/** A plain click opens the viewer; the address is there for a new tab. */
export function FileView({ value, rowId }: ViewProps) {
  const files: FileRef[] = Array.isArray(value) ? value : [];
  return (
    <>
      {files.map((f) => (
        <a key={f.id} className="chip link" href={fileHref(f.id, { row: rowId })} target="_blank" rel="noreferrer"
          onClick={(e) => { e.stopPropagation(); openFile(e, files, f, rowId); }}>
          {f.name}
        </a>
      ))}
    </>
  );
}

export function ConnectionView({ value }: ViewProps) {
  const ctx = useBoardCtx();
  const links: { id: string; title: string }[] = Array.isArray(value) ? value : [];
  return (
    <>
      {links.map((l) => (
        <span key={l.id} className="chip link conn" onClick={(e) => { e.stopPropagation(); ctx.openRow(l.id); }}>
          {l.title}
        </span>
      ))}
    </>
  );
}

export function ReferenceView({ field, value }: ViewProps) {
  const ctx = useBoardCtx();
  const agg = field.config.aggregate ?? "list";
  if (isEmpty(value)) return null;
  const target = referenceElement(field, (id) => findField(ctx, id));
  if (["count", "sum", "avg", "min", "max"].includes(agg)) {
    return <span className="num">{formatNumber(Number(value), numberFormatFor(field, target))}</span>;
  }
  if (agg === "join") return <TextTip text={String(value)}>{String(value)}</TextTip>;
  if (!target) return <span className="subtle">—</span>;
  const items = agg === "first" ? [value] : (value as any[]);
  const V = viewFor(target.type);
  // These render a list of items themselves.
  if (target.type === "single_select" || isMultiValued(target.type)) {
    return <V field={target} value={items} />;
  }
  // One tooltip for the list: each value's text on a line of its own, the first lines of them.
  const texts = items.map((v) => cellText(target, v, ctx.members ?? [], (id) => findField(ctx, id)).split("\n")[0]).filter(Boolean);
  return (
    <TextTip group className="row" style={{ gap: 6, minWidth: 0, flexWrap: "nowrap" }} text={tipLines(texts).text}>
      {items.map((v, i) => (
        <span key={i} className="chip"><V field={target} value={v} /></span>
      ))}
    </TextTip>
  );
}

export function SubitemMathView({ field, value }: ViewProps) {
  const ctx = useBoardCtx();
  if (isEmpty(value)) return null;
  const agg = field.config.aggregate ?? "sum";
  const target = findField(ctx, field.config.target_field_id);
  if (agg === "first" || agg === "last") {
    if (!target) return <>{String(value)}</>;
    const V = viewFor(target.type);
    return <V field={target} value={value} />;
  }
  if (agg === "earliest" || agg === "latest") return <>{formatDate(String(value), String(value).length > 10)}</>;
  if (agg === "concat" || agg === "concat_unique") return <>{String(value)}</>;
  return <span className="num">{formatNumber(Number(value), numberFormatFor(field, target))}</span>;
}

export function FormulaView({ field, value }: ViewProps) {
  if (value && typeof value === "object" && !Array.isArray(value) && "error" in value) {
    return <Tip content={value.error}><span className="formula-error">#ERROR</span></Tip>;
  }
  if (typeof value === "number") return <span className="num">{formatNumber(value, field.config)}</span>;
  if (typeof value === "boolean") return <>{value ? "✓" : "✗"}</>;
  if (Array.isArray(value)) return <>{value.join(", ")}</>;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}(T.*)?$/.test(value)) return <>{formatDate(value, value.length > 10)}</>;
  return isEmpty(value) ? null : <>{String(value)}</>;
}

/** A linked integration record: its name, its status, and a link to it in the service. */
export function RecordView({ field, value }: ViewProps) {
  const meta = useMeta();
  if (!value || typeof value !== "object") return null;
  const rec = value as RecordValue;
  const entity = entityOf(meta.data, field.config.provider, field.config.entity);
  // A record's address comes from the service: only a web page opens, never a script or embedded content.
  const href = webHref(rec.url);
  // The status is a colored stripe (and the tooltip): names matter more in a narrow cell, and lookups can show it in full.
  // The tooltip always shows for a status or a missing record; a name alone only where the chip cuts it off.
  return (
    <TextTip group always={Boolean(rec.missing || rec.status)} className={cx("chip record", rec.status && "has-status", rec.missing && "missing")}
      style={rec.status ? colorStyle(statusColor(entity, rec.status)) : undefined}
      text={rec.missing ? `${rec.name}\nNo longer found in the service` : rec.status ? `${rec.name} · ${rec.status}` : rec.name}>
      <span className="truncate">{rec.name}</span>
      {href && (
        <a className="record-open" href={href} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} aria-label={`Open ${rec.name}`}>
          <ExternalLinkIcon />
        </a>
      )}
    </TextTip>
  );
}

/** A field of the linked record, shown by its kind (`config.value_type`). */
export function RecordFieldView({ field, value }: ViewProps) {
  const ctx = useBoardCtx();
  const meta = useMeta();
  if (isEmpty(value)) return null;
  switch (field.config.value_type) {
    case "money":
    case "number":
      return typeof value === "number" ? <span className="num">{formatNumber(value, numberFormatFor(field))}</span> : <>{String(value)}</>;
    case "bytes":
      return typeof value === "number" ? <span className="num" title={`${value.toLocaleString()} bytes`}>{formatBytes(value)}</span> : <>{String(value)}</>;
    case "date":
      return <>{formatDate(String(value))}</>;
    case "bool":
      return value ? <span style={{ color: "var(--accent)", fontWeight: 800 }}>✓</span> : null;
    case "email":
      return <EmailView field={field} value={value} />;
    case "url":
      return <UrlView field={field} value={value} />;
    case "status": {
      const listed = (field.config.statuses ?? []) as { label: string; color: string }[];
      const source = findField(ctx, field.config.record_field_id);
      const color = listed.find((s) => s.label === String(value))?.color ?? statusColor(entityOf(meta.data, source?.config.provider, source?.config.entity), String(value));
      return <Pill color={color}>{String(value)}</Pill>;
    }
    default:
      return <TextTip text={String(value)}>{String(value)}</TextTip>;
  }
}

export function SystemDateView({ value }: ViewProps) {
  return value ? <FittedDate value={value} className="num subtle" /> : null;
}

export function SystemUserView(p: ViewProps) {
  return <PeopleView {...p} value={p.value ? [p.value] : []} />;
}

export function AutoNumberView({ value }: ViewProps) {
  return <span className="num subtle">#{value}</span>;
}

const VIEWS: Record<string, (p: ViewProps) => ReactNode> = {
  text: TextView,
  long_text: LongTextView,
  email: EmailView,
  phone: PhoneView,
  url: UrlView,
  number: NumberView,
  rating: RatingView,
  time_tracking: TimeTrackingView,
  checkbox: CheckboxView,
  date: DateView,
  single_select: SelectView,
  multi_select: SelectView,
  people: PeopleView,
  file: FileView,
  connection: ConnectionView,
  reference: ReferenceView,
  formula: FormulaView,
  subitem_math: SubitemMathView,
  record: RecordView,
  record_field: RecordFieldView,
  button: () => null,
  created_at: SystemDateView,
  updated_at: SystemDateView,
  created_by: SystemUserView,
  updated_by: SystemUserView,
  auto_number: AutoNumberView,
};

export function viewFor(type: string): (p: ViewProps) => ReactNode {
  return VIEWS[type] ?? TextView;
}
