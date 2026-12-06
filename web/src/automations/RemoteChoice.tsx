/** A `remote_choice` step setting: an entry of a provider's list read through the step's connection (Slack's channels,
 *  `GET /connections/{id}/choices/{kind}`), searched as you type, or the typed text in its place (a name, an id, {tokens}:
 *  the server renders it when the step runs). Enter picks the only match, else the text. */
import { ChevronDownIcon, ReloadIcon } from "@radix-ui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { Popover } from "radix-ui";
import { useState } from "react";
import { PopoverBox } from "../components/ui/HoverScroll";
import { Choice as Item, SearchList } from "../fields/editors";
import { api, errorMessage } from "../lib/api";
import type { Choice } from "../lib/types";
import { cx } from "../lib/util";

export const choicesQuery = (connectionId: string | undefined, kind: string | undefined) => ({
  queryKey: ["remote-choices", connectionId, kind],
  queryFn: () => api.get<Choice[]>(`/connections/${connectionId}/choices/${kind}`),
  enabled: !!connectionId && !!kind,
  staleTime: 5 * 60_000,
  retry: false,
});

export function RemoteChoice({ connectionId, kind, value, onChange, placeholder }: {
  connectionId: string | undefined; kind: string | undefined; value: string | undefined; onChange: (v: string) => void; placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const list = useQuery(choicesQuery(connectionId, kind));
  const items = list.data ?? [];
  const chosen = items.find((c) => c.value === value);
  const typed = q.trim(), needle = typed.toLowerCase();
  const shown = needle ? items.filter((c) => c.label.toLowerCase().includes(needle) || c.value.toLowerCase() === needle) : items;
  const exact = items.some((c) => c.value === typed || c.label.toLowerCase() === needle || c.label.toLowerCase() === `#${needle}`);
  const pick = (v: string) => { onChange(v); setOpen(false); setQ(""); };
  return (
    <Popover.Root open={open} onOpenChange={(o) => { setOpen(o); if (!o) setQ(""); }}>
      <Popover.Trigger asChild>
        <button type="button" className="select-trigger" disabled={!connectionId}>
          <span className={cx("truncate", !value && "subtle")}>{chosen?.label ?? (value || (connectionId ? placeholder ?? "Choose…" : "Choose the connection first"))}</span>
          <ChevronDownIcon />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <PopoverBox className="popover remote-choice" sideOffset={4} align="start" collisionPadding={8}>
          <SearchList q={q} setQ={setQ} placeholder="Search, or type a name, an ID or {tokens}" loading={list.isLoading}
            onEnter={typed ? () => pick(shown.length === 1 ? shown[0].value : typed) : undefined}
            empty={list.error ? errorMessage(list.error) : !list.isLoading && !shown.length && !typed ? "Nothing to choose from" : undefined}>
            {shown.map((c) => (
              <Item key={c.value} active={c.value === value} onClick={() => pick(c.value)}>
                <span className="truncate grow">{c.label}</span>
                {c.hint && <span className="hint">{c.hint}</span>}
              </Item>
            ))}
            {typed && !exact && <Item active={value === typed} onClick={() => pick(typed)}>Use “{typed}”</Item>}
          </SearchList>
          <button className="btn ghost sm" style={{ marginTop: 6 }} disabled={list.isFetching} onClick={() => list.refetch()}>
            <ReloadIcon /> Refresh
          </button>
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}
