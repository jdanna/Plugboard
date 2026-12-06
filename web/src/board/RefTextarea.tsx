import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type TextareaHTMLAttributes } from "react";
import { Avatar } from "../components/ui/primitives";
import { MdiIcon } from "../fields/icons";
import { pageType, usePages } from "../layout/pageTypes";
import { useDebounced } from "../lib/hooks";
import { addLabel, decodeRefs, encodeRefs, type Labels } from "../lib/refLabels";
import { findRefs, useTextRefs, type RefPick } from "../lib/refs";
import type { User } from "../lib/types";
import { colorStyle } from "../lib/util";
import { PickTextarea } from "./PickTextarea";

type Choice = RefPick & { key: string; icon: React.ReactNode };

function icon(p: RefPick) {
  if (p.kind === "user") return <Avatar name={p.title} image={p.image} seed={p.id} />;
  if (p.kind === "row") return <span className="board-dot" style={colorStyle(p.color)} />;
  return <span className="ref-picker-icon" style={colorStyle(p.color)}><MdiIcon name={p.kind === "board" ? "table-large" : pageType(p.kind).glyph} size={14} /></span>;
}

/** Markdown in a plain textarea with the notebook editor's @ references: people, items and pages show as `@Name`, and typing @
 *  offers them. `onChange` gets the Markdown, tokens and all; text nobody touches stays exactly as it was. */
export function RefTextarea({ value: current, onChange, workspaceId, members, ...rest }: {
  value: string; onChange: (md: string) => void; workspaceId: string; members: User[];
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  const [value] = useState(current);  // as it was opened; a live change to the cell doesn't replace what's being typed
  const { refs, ready } = useTextRefs(workspaceId, value);
  if (!ready) return <textarea {...rest} value="Loading…" readOnly autoFocus={false} onFocus={undefined} />;
  return <Loaded {...rest} value={value} refs={refs} onChange={onChange} workspaceId={workspaceId} members={members} />;
}

function Loaded({ value, refs, onChange, workspaceId, members, ...rest }: {
  value: string; refs: Parameters<typeof decodeRefs>[1]; onChange: (md: string) => void; workspaceId: string; members: User[];
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  const [{ text: start, labels }] = useState<{ text: string; labels: Labels }>(() => decodeRefs(value, refs));
  const [text, setText] = useState(start);
  const edit = (t: string) => {
    setText(t);
    onChange(encodeRefs(t, labels));
  };
  const pages = usePages(workspaceId).pages.map(({ kind, item }) => ({ kind, id: item.id, name: item.name, color: item.color }));
  const [query, setQuery] = useState<string | null>(null);
  // A reference already there (the caret after it) isn't one being typed.
  const onQuery = (q: string | null) => setQuery(q !== null && [...labels.keys()].some((l) => `@${q} `.startsWith(`${l} `)) ? null : q);
  const typed = useDebounced(query, 150);
  const found = useQuery({
    queryKey: ["ref-choices", workspaceId, typed],
    queryFn: () => findRefs(workspaceId, members, pages, (k) => pageType(k).label, typed ?? ""),
    enabled: typed !== null,
    staleTime: 0,
    gcTime: 0,
  });
  // Nothing while a search is behind what's typed: Enter would pick something else than what's asked for.
  const [choices, setChoices] = useState<Choice[]>([]);
  useEffect(() => {
    setChoices(query === null || query !== typed || !found.data ? [] : found.data.map((p) => ({ ...p, key: `${p.kind}:${p.id}`, icon: icon(p) })));
  }, [query, typed, found.data]);
  return (
    <PickTextarea {...rest} value={text} onChange={edit} choices={choices} onQuery={onQuery}
      onPick={(c) => addLabel(labels, `{{${c.kind}:${c.id}}}`, c.title, text) ?? `{{${c.kind}:${c.id}}}`} />
  );
}
