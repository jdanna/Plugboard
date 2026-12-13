/** The text typed into "New option" of a status or dropdown column and not added yet. The column dialog adds it when
 *  it saves, so a typed option is never dropped without a word. */
import { createContext } from "react";
import { COLORS } from "../lib/util";

export interface Option { id?: string; label: string; color: string }

/** `options` with `label` added as a new option, as the Add button does; unchanged for an empty label. */
export function addOption<T extends Option>(options: T[], label: string): (T | Option)[] {
  const text = label.trim();
  return text ? [...options, { label: text, color: COLORS[options.length % COLORS.length] }] : options;
}

/** Holds the draft of the options editor that is on screen (empty when none is). */
export const OptionDraft = createContext<{ current: string } | null>(null);
