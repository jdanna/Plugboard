import { ChevronRightIcon } from "@radix-ui/react-icons";
import { Popover } from "radix-ui";
import { createContext, useContext, useRef, useState } from "react";
import { HoverScroll, PopoverBox } from "../components/ui/HoverScroll";
import { subColumns } from "../fields/tokens";
import { hasValue, namesUsers } from "../fields/types";
import { useMembers, useMeta } from "../lib/hooks";
import { personKey } from "../lib/mentions";
import { useWorkspace } from "../layout/workspace";
import type { BoardWithFields, Field } from "../lib/types";
import { cx } from "../lib/util";

/** The subitems board's columns while the automation's trigger fires on subitems (`TriggerMeta.subitems`), else null: the
 *  picker then offers `{$subitem[Column]}` and the `$subitem.*` specials (AutomationEditor provides it). */
export const SubitemTokensContext = createContext<Field[] | null>(null);

/** The action types of the steps that run before the one being edited (flow.ts `stepsBefore`): the picker offers the tokens
 *  those set (`TokenMeta.step`, `{$ssh.output}`) only after one (AutomationEditor provides it). */
export const EarlierStepsContext = createContext<ReadonlySet<string>>(new Set());

/** Whether a record of a service starts the automation (its trigger is one of `/meta` `record_triggers`): the picker
 *  then offers the record tokens (`TokenMeta.record`, `{$record.id}`). AutomationEditor provides it. */
export const RecordTokensContext = createContext(false);

/** The special tokens the picker offers: a subitem's only with a subitem trigger, a step's only after that step, a
 *  record's only when a record starts the automation. */
export function offeredTokens<T extends { subitem?: boolean | null; step?: string | null }>(tokens: T[], opts: {
  subitems: boolean; earlier: ReadonlySet<string>; record: boolean;
}): T[] {
  return tokens.filter((t) => (!t.subitem || opts.subitems) && (!t.step || opts.earlier.has(t.step))
    && (!(t as { record?: boolean }).record || opts.record));
}

/** The triggers whose runs a record starts (`/meta` `record_triggers`; absent on an older server: none). */
export function recordTriggers(meta: unknown): ReadonlySet<string> {
  const list = (meta as { record_triggers?: unknown } | null | undefined)?.record_triggers;
  return new Set(Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : []);
}

/** The token reference in a window of its own (one, reused), beside the editor: following the link must never leave an
 *  automation being edited. Falls back to the link's new tab if the window can't open. */
function openReference(e: React.MouseEvent<HTMLAnchorElement>) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; // the browser's own new-tab/window gestures
  const w = window.open(e.currentTarget.href, "plugboard-token-reference", "popup,width=760,height=900");
  if (!w) return;
  e.preventDefault();
  w.opener = null;
  w.focus();
}

/** Text input with a token picker: inserts {Column} or {$special} tokens at the cursor. A column linking rows or records
 *  (Connections, References to them, integration columns) opens its own columns: `{Column[Inner]}`. `boards`: the boards
 *  `fields` link to (the board detail's `linked_boards`). `mentions` (a comment's text): it also offers @mentions of a People
 *  column's people, who triggered it, or a member (by name while that names only them; backend automations/columns.py). */
export function TokenInput({ value, onChange, fields, boards = [], multiline, rows = 5, placeholder, mentions, ariaLabel }: {
  value: string; onChange: (v: string) => void; fields: Field[]; boards?: BoardWithFields[]; multiline?: boolean; rows?: number; placeholder?: string;
  mentions?: boolean;
  /** The text box's name for a screen reader, where no <label> names it (the line's label). */
  ariaLabel?: string;
}) {
  const meta = useMeta();
  const ws = useWorkspace();
  const members = useMembers(mentions ? ws?.id : undefined);
  const people = (members.data ?? []).filter((m) => !m.deactivated && m.name);
  const memberToken = (m: { id: string; name: string }) => {
    // By name while the server reads the name back as this member (`members_named`): no other active member's, nor a column's.
    const key = personKey(m.name), column = m.name.trim().toLowerCase();
    const unique = people.filter((p) => personKey(p.name) === key).length === 1 && !fields.some((f) => [column, `@${column}`].includes(f.name.trim().toLowerCase()));
    return unique ? `{@${m.name}}` : `{@user:${m.id}}`;
  };
  const subitemFields = useContext(SubitemTokensContext);
  const earlier = useContext(EarlierStepsContext);
  const record = useContext(RecordTokensContext);
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const lookup = (id: string) => fields.find((f) => f.id === id) ?? boards.flatMap((b) => b.fields).find((f) => f.id === id);
  const inner = (f: Field) => subColumns(f, lookup, boards, meta.data);
  const open = fields.find((f) => f.id === opened);
  const insert = (tok: string) => {
    const el = ref.current;
    const v = value ?? "";
    const start = el?.selectionStart ?? v.length;
    const end = el?.selectionEnd ?? v.length;
    const next = v.slice(0, start) + tok + v.slice(end);
    onChange(next);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + tok.length, start + tok.length);
    });
  };
  return (
    <div className="token-input">
      {multiline ? (
        <textarea ref={ref} className="textarea code" rows={rows} value={value ?? ""} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={ariaLabel} />
      ) : (
        <input ref={ref} className="input" value={value ?? ""} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={ariaLabel} />
      )}
      <Popover.Root>
        <Popover.Trigger asChild>
          <button className="btn sm" style={{ height: 38 }} title="Insert a token" aria-label="Insert a token" type="button">{"{ }"}</button>
        </Popover.Trigger>
        <Popover.Portal>
          <PopoverBox collisionPadding={8} className="popover wide" sideOffset={4} align="end">
            <div className="tag" style={{ marginBottom: 6 }}>Columns</div>
            <HoverScroll className="token-grid">
              {fields.filter((f) => hasValue(f.type)).map((f) => inner(f).length ? (
                <button key={f.id} className={cx("token-chip has-inner", opened === f.id && "active")} aria-expanded={opened === f.id}
                  title={`${f.name} or one of its columns`} onClick={() => setOpened(opened === f.id ? null : f.id)}>
                  {f.name}<ChevronRightIcon />
                </button>
              ) : (
                <button key={f.id} className="token-chip" onClick={() => insert(`{${f.name}}`)}>{f.name}</button>
              ))}
            </HoverScroll>
            {open && (
              <div className="token-inner">
                <div className="tag" style={{ marginBottom: 6 }}>{open.name}</div>
                <HoverScroll className="token-grid">
                  <button className="token-chip" title={`{${open.name}}`} onClick={() => insert(`{${open.name}}`)}>{open.name} itself</button>
                  {inner(open).map((name) => (
                    <button key={name} className="token-chip" title={`{${open.name}[${name}]}`} onClick={() => insert(`{${open.name}[${name}]}`)}>{name}</button>
                  ))}
                </HoverScroll>
              </div>
            )}
            {subitemFields && (
              <>
                <div className="tag" style={{ margin: "10px 0 6px" }}>Subitem</div>
                <HoverScroll className="token-grid">
                  {subitemFields.filter((f) => hasValue(f.type)).map((f) => (
                    <button key={f.id} className="token-chip" title={`{$subitem[${f.name}]}: the subitem's ${f.name}`} onClick={() => insert(`{$subitem[${f.name}]}`)}>{f.name}</button>
                  ))}
                </HoverScroll>
              </>
            )}
            {mentions && (
              <>
                <div className="tag" style={{ margin: "10px 0 6px" }}>Mention</div>
                <HoverScroll className="token-grid">
                  <button className="token-chip" title="{@$user}: @mentions who triggered it" onClick={() => insert("{@$user}")}>@Who triggered it</button>
                  {fields.filter((f) => namesUsers(f.type)).map((f) => (
                    <button key={f.id} className="token-chip" title={`{@${f.name}}: @mentions the people in ${f.name}`} onClick={() => insert(`{@${f.name}}`)}>@{f.name}</button>
                  ))}
                  {people.map((m) => (
                    <button key={m.id} className="token-chip" title={`@mentions ${m.name}`} onClick={() => insert(memberToken(m))}>@{m.name}</button>
                  ))}
                </HoverScroll>
              </>
            )}
            <div className="tag" style={{ margin: "10px 0 6px" }}>Special</div>
            <HoverScroll className="token-grid">
              {offeredTokens(meta.data?.tokens ?? [], { subitems: !!subitemFields, earlier, record }).map((t) => (
                <button key={t.token} className="token-chip" title={t.label} onClick={() => insert(`{${t.token}}`)}>{t.token}</button>
              ))}
              <button className="token-chip" title={'A random code of 8 letters and digits: RANDOMID(length, "numbers" or "letters"). New each run; not checked for uniqueness'}
                onClick={() => insert('{= RANDOMID(8, "letters")}')}>Random ID</button>
            </HoverScroll>
            <p className="hint token-help">
              Inline math: <span className="mono">{"{= {Qty} * {Price}}"}</span>. A linked column's column: <span className="mono">{"{Client[Email]}"}</span>.
              Days from a date: <span className="mono">{"{$today+30}"}</span>, <span className="mono">{"{Due date-7}"}</span> (months: <span className="mono">{'{= DATEADD({Date}, 1, "months")}'}</span>).{" "}
              <a href="/help/tokens" target="_blank" rel="noreferrer" onClick={openReference}>Token reference</a>
            </p>
          </PopoverBox>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
