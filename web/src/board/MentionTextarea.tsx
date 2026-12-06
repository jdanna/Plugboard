import { useMemo, useState, type TextareaHTMLAttributes } from "react";
import { Avatar } from "../components/ui/primitives";
import type { Mentionable } from "../lib/mentions";
import { matchMembers } from "../lib/refs";
import type { User } from "../lib/types";
import { PickTextarea } from "./PickTextarea";

const SHOWN = 8;

/** A textarea that offers workspace members while `@name` is typed before the caret; picking one writes `@Name ` and
 *  reports the person (`onPick`), so the caller can encode them on send (`encodeMentions`). */
export function MentionTextarea({ members, onPick, ...rest }: {
  value: string; onChange: (v: string) => void; members: User[]; onPick: (m: Mentionable) => void;
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  const [query, setQuery] = useState<string | null>(null);
  const choices = useMemo(() => query === null ? [] : matchMembers(members, query, SHOWN).map((m) => (
    { key: m.id, icon: <Avatar name={m.name} image={m.image} seed={m.id} />, title: m.name, hint: m.email })), [members, query]);
  return <PickTextarea {...rest} choices={choices} onQuery={setQuery} onPick={(c) => { onPick({ id: c.key, name: c.title }); return `@${c.title}`; }} />;
}
