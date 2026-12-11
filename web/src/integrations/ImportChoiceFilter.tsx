/** A provider's own filter of an import (`ImportFilterMeta`: a GitHub import's repositories), on Import → a connection:
 *  the entries of the provider's list, read through the connection (`GET /connections/{id}/choices/{kind}`), as boxes to
 *  tick (`multiple`) or one to choose. Nothing chosen: the filter is off. A long list gets a search box. */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Checkbox, Select, Spinner } from "../components/ui/primitives";
import { api, errorMessage } from "../lib/api";
import type { ImportFilterMeta } from "../lib/integrations";
import type { Choice } from "../lib/types";

/** The same query (and cache entry) as a step's list of a service: `["remote-choices", connectionId, kind]`. */
export const importChoicesQuery = (connectionId: string, kind: string) => ({
  queryKey: ["remote-choices", connectionId, kind],
  queryFn: () => api.get<Choice[]>(`/connections/${connectionId}/choices/${kind}`),
  staleTime: 5 * 60_000,
  retry: false,
});

/** The list for a context (the chosen repositories of a labels filter): its own cache entry for each context. */
export const contextChoicesQuery = (connectionId: string, kind: string, context: Record<string, string>) => {
  const query = new URLSearchParams(context).toString();
  if (!query) return importChoicesQuery(connectionId, kind);
  return {
    queryKey: ["remote-choices", connectionId, kind, query],
    queryFn: () => api.get<Choice[]>(`/connections/${connectionId}/choices/${kind}?${query}`),
    staleTime: 5 * 60_000,
    retry: false,
  };
};

const ANY = "__any";
/** Past this many entries, a search box narrows the list. */
const SEARCH_FROM = 12;

export function ImportChoiceFilter({ connectionId, filter, value, onChange, disabled, context = {} }: {
  connectionId: string; filter: ImportFilterMeta; value: string[]; onChange: (v: string[]) => void; disabled?: boolean;
  /** The chosen values of the filters that the list depends on (`filter.context`). */
  context?: Record<string, string>;
}) {
  const list = useQuery(contextChoicesQuery(connectionId, filter.choices, context));
  // A list that depends on other filters, with none of them chosen: it shows only a part (GitHub: the labels of the
  // first repositories).
  const partial = (filter.context ?? []).length > 0 && !Object.keys(context).length;
  const [q, setQ] = useState("");
  const items = list.data ?? [];
  const needle = q.trim().toLowerCase();
  // What is chosen stays in view while a search hides the rest.
  const shown = needle ? items.filter((c) => value.includes(c.value) || c.label.toLowerCase().includes(needle)) : items;
  const chosen = new Set(value);
  const set = (key: string, on: boolean) => onChange(on ? [...value, key] : value.filter((v) => v !== key));

  let body: React.ReactNode;
  if (list.isLoading) body = <span className="hint"><Spinner /> Reading the list…</span>;
  else if (list.error) body = <span className="error-text">{errorMessage(list.error)}</span>;
  else if (!items.length) body = <span className="hint">Nothing to choose from</span>;
  else if (!filter.multiple) {
    body = (
      <Select value={value[0] ?? ANY} onChange={(v) => onChange(v === ANY ? [] : [v])} ariaLabel={filter.label} disabled={disabled}
        options={[{ value: ANY, label: "Any" }, ...items.map((c) => ({ value: c.value, label: c.label }))]} />
    );
  } else {
    body = (
      <>
        {items.length > SEARCH_FROM && (
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label={`Search ${filter.label}`} />
        )}
        <div className="import-checks" role="group" aria-label={filter.label}>
          {shown.map((c) => (
            <label key={c.value} className="option-btn import-check" title={c.hint || undefined}>
              <Checkbox checked={chosen.has(c.value)} onChange={(on) => set(c.value, on)} label={c.label} disabled={disabled} />
              <span>{c.label}</span>
            </label>
          ))}
        </div>
      </>
    );
  }
  return (
    <div className="field">
      <span>{filter.label} {filter.multiple && <span className="hint">· {value.length ? `${value.length} chosen` : "none chosen: all"}</span>}</span>
      {partial && <span className="hint">Choose {(filter.context ?? []).join(" and ")} to see their {filter.label.toLowerCase()}.</span>}
      {body}
    </div>
  );
}
