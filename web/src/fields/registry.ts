/** Frontend field-type registry: how each column type is edited and aligned. */
import type { ComponentType } from "react";
import {
  ButtonEditor, CheckboxEditor, ConnectionEditor, DateEditor, EmailEditor, FileEditor, LongTextEditor, MultiSelectEditor,
  NumberEditor, PeopleEditor, PhoneEditor, RatingEditor, ReadOnly, RecordEditor, SingleSelectEditor, TextEditor, TimeTrackingEditor, type EditorProps,
} from "./editors";

export interface FieldUI {
  Editor: ComponentType<EditorProps>;
  editable: boolean;
  align?: "left" | "center" | "right";
  defaultWidth: number;
  /** As the item's primary column, the panel's title is an input (plain text). */
  titleInput?: boolean;
  /** Centered in the item panel's details too. */
  panelCenter?: boolean;
  /** Edited in place on Kanban cards (multi-valued types are too). */
  onCard?: boolean;
  /** Edited in place in widgets' read-only tables (correlate); everything else opens the item to change. */
  inline?: boolean;
  /** Free text of any length: widgets' read-only tables (correlate) give it the room left over before cutting it off. */
  prose?: boolean;
  /** Reads as text (references, integration records): widgets' read-only tables (correlate) stretch it, with `prose` columns,
   *  into the room the table has spare. */
  wide?: boolean;
  /** Public forms (pages/PublicForm.tsx) ask with a plain input like this one; types without it use `Editor`. */
  formInput?: { multiline?: boolean; type?: "email" | "tel" | "url"; inputMode?: "decimal" };
}

const ui = (Editor: ComponentType<EditorProps>, extra: Partial<FieldUI> = {}): FieldUI => ({ Editor, editable: true, defaultWidth: 180, ...extra });
const computed = (extra: Partial<FieldUI> = {}): FieldUI => ({ Editor: ReadOnly, editable: false, defaultWidth: 160, ...extra });

export const FIELD_UI: Record<string, FieldUI> = {
  text: ui(TextEditor, { defaultWidth: 220, prose: true, titleInput: true, formInput: {} }),
  long_text: ui(LongTextEditor, { defaultWidth: 260, prose: true, formInput: { multiline: true } }),
  email: ui(EmailEditor, { defaultWidth: 220, formInput: { type: "email" } }),
  phone: ui(PhoneEditor, { formInput: { type: "tel" } }),
  url: ui(TextEditor, { defaultWidth: 220, formInput: { type: "url" } }),
  number: ui(NumberEditor, { align: "right", defaultWidth: 130, formInput: { inputMode: "decimal" } }),
  rating: ui(RatingEditor, { defaultWidth: 140 }),
  time_tracking: ui(TimeTrackingEditor, { defaultWidth: 140, inline: true }),
  checkbox: ui(CheckboxEditor, { align: "center", defaultWidth: 110, inline: true }),
  date: ui(DateEditor, { defaultWidth: 150 }),
  single_select: ui(SingleSelectEditor, { align: "center", defaultWidth: 160, panelCenter: true, onCard: true, inline: true }),
  multi_select: ui(MultiSelectEditor, { defaultWidth: 220, inline: true }),
  people: ui(PeopleEditor, { defaultWidth: 170 }),
  file: ui(FileEditor, { defaultWidth: 200 }),
  connection: ui(ConnectionEditor, { defaultWidth: 240 }),
  record: ui(RecordEditor, { defaultWidth: 240, wide: true }),
  record_field: computed({ defaultWidth: 150, wide: true }),
  button: ui(ButtonEditor, { align: "center", defaultWidth: 140 }),
  reference: computed({ defaultWidth: 200, wide: true }),
  formula: computed({ defaultWidth: 170 }),
  subitem_math: computed({ defaultWidth: 150 }),
  created_at: computed(),
  updated_at: computed(),
  created_by: computed(),
  updated_by: computed(),
  auto_number: computed({ defaultWidth: 90 }),
};

export function fieldUI(type: string): FieldUI {
  return FIELD_UI[type] ?? computed();
}
