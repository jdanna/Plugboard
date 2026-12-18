/** Editor or Markdown: how notebooks and long text show their text, remembered per browser and shared by both. Phones
 *  have no switch (always the editor). No editor imports. */
import type { ViewOption } from "../components/ui/ViewSwitch";
import { readLocal, writeLocal } from "../lib/storage";

export type EditMode = "rich" | "markdown";

const KEY = "plugboard:notebook-mode";
export const rememberedMode = (): EditMode => (readLocal(KEY) === "markdown" ? "markdown" : "rich");
export const rememberMode = (mode: EditMode) => writeLocal(KEY, mode);

export const EDIT_MODES: ViewOption<EditMode>[] = [
  { value: "rich", label: "Editor", icon: "format-text", title: "Edit as formatted text" },
  { value: "markdown", label: "Markdown", icon: "language-markdown-outline", title: "View and edit the Markdown" },
];
