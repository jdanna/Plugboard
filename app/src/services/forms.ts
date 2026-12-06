/** Public forms (services/forms.py): a public link (`kind` "form") anyone can fill in to add an item to a board, without
 *  signing in.
 *
 *  The link's `form` holds the questions (board columns whose type has `formInput`, each optionally required, relabeled and
 *  explained), the texts around them and the group new items go to. Like every public link it acts as its creator: a
 *  submission is `RowService.create` as an Actor of type "form" for them (history says "via form", automations and
 *  webhooks run), so it stops working once they can't edit the board. Visitors see only the asked columns' names, types
 *  and the config their editors need (select options), never any row; a select only takes its existing options
 *  (`FieldType.formValue`). */
import type { Ctx } from "../ctx";
import { FieldValueError, fieldType, typeClass } from "../fields/base";
import type { Board, Field, Group, PublicLink, Workspace } from "../models";
import { type Actor, actor as makeActor } from "./actor";
import { Invalid } from "./errors";
import { boardFields, serializeField } from "./fields";
import { formTitle } from "./publicLinks";
import { isUuid } from "./refs";
import { RowService } from "./rows";

export const MAX_QUESTIONS = 100;
export const MAX_TEXT = 10_000; // characters in any one answer (or item of one)
const LIMITS: Record<string, number> = { title: 200, description: 5000, success: 1000 };
const QUESTION_LIMITS: Record<string, number> = { label: 200, help: 1000 };

function text(value: unknown, limit: number): string | null {
  return value !== null && value !== undefined ? String(value).trim().slice(0, limit) || null : null;
}

/** A form as stored: its questions name columns of this board that forms can ask for, each once. */
export function cleanForm(ctx: Ctx, board: Board, data: Record<string, any>): Record<string, any> {
  const fields = new Map(boardFields(ctx, board.id).map((f) => [f.id, f]));
  const questions: Record<string, any>[] = [];
  const seen = new Set<string>();
  for (const q of ((data.fields ?? []) as Record<string, any>[]).slice(0, MAX_QUESTIONS)) {
    const fid = String(q?.field_id ?? "");
    const f = fields.get(fid);
    if (!f) throw new Invalid("Column not found on this board");
    if (!typeClass(f.type)?.formInput) throw new Invalid(`Forms can't ask for '${f.name}'`);
    if (seen.has(fid)) continue;
    seen.add(fid);
    questions.push({ field_id: fid, required: Boolean(q.required), ...Object.fromEntries(Object.entries(QUESTION_LIMITS).map(([k, n]) => [k, text(q[k], n)])) });
  }
  let groupId: string | null = data.group_id || null;
  if (groupId !== null) {
    const g = isUuid(String(groupId)) ? ctx.db.get<Group>("board_group", String(groupId).toLowerCase()) : undefined;
    if (!g || g.board_id !== board.id) throw new Invalid("Group not found on this board");
    groupId = g.id;
  }
  return { ...Object.fromEntries(Object.entries(LIMITS).map(([k, n]) => [k, text(data[k], n)])), fields: questions, group_id: groupId,
    closed: Boolean(data.closed) };
}

/** The form's questions whose columns still exist and can still be asked for (deleted or retyped ones drop out). */
export function questions(link: PublicLink, fields: Field[]): [Field, Record<string, any>][] {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const out: [Field, Record<string, any>][] = [];
  for (const q of ((link.form ?? {}).fields ?? []) as Record<string, any>[]) {
    const f = byId.get(q.field_id);
    if (f && typeClass(f.type)?.formInput) out.push([f, q]);
  }
  return out;
}

export const title = formTitle;

/** What a visitor's page needs: the texts, the workspace's name and whether it has an icon, and each question's column
 *  (no description; options can't be added from here). */
export function publicForm(ctx: Ctx, link: PublicLink, board: Board): Record<string, any> {
  const form = link.form ?? {};
  const fields = boardFields(ctx, board.id);
  const ws = ctx.db.get<Workspace>("workspace", link.workspace_id);
  const out = questions(link, fields).map(([f, q]) => {
    const d = serializeField(f, fields) as Record<string, any>;
    return { ...d, description: null, config: { ...(d.config ?? {}), auto_create: false }, required: q.required, label: q.label ?? null, help: q.help ?? null };
  });
  return { title: title(link, board), description: form.description ?? null, success: form.success ?? null, closed: Boolean(form.closed),
    workspace: { name: ws ? ws.name : "", has_icon: Boolean(ws && ws.image) }, fields: out };
}

function tooLong(raw: unknown): boolean {
  return (Array.isArray(raw) ? raw : [raw]).some((x) => typeof x === "string" && x.length > MAX_TEXT);
}

/** Add the item a visitor filled in. Field errors come back keyed by column id, for the form to show by its questions. */
export function submit(ctx: Ctx, link: PublicLink, board: Board, actor: Actor, values: Record<string, unknown>): void {
  const form = link.form ?? {};
  if (form.closed) throw new Invalid("This form isn't accepting responses");
  const asked = questions(link, boardFields(ctx, board.id));
  const known = new Set(asked.map(([f]) => f.id));
  const unknown = Object.keys(values).filter((k) => !known.has(k));
  if (unknown.length) throw new Invalid("Not part of this form", { details: { fields: Object.fromEntries(unknown.map((k) => [k, "Not part of this form"])) } });
  const errors: Record<string, string> = {};
  const out: Record<string, unknown> = {};
  for (const [f, q] of asked) {
    const t = fieldType(f);
    const raw = values[f.id];
    if (t.isEmpty(raw)) {
      if (q.required) errors[f.id] = "Required";
      continue;
    }
    if (tooLong(raw)) {
      errors[f.id] = `At most ${MAX_TEXT.toLocaleString("en-US")} characters`;
      continue;
    }
    try {
      out[f.id] = t.formValue(raw);
    } catch (e) {
      if (!(e instanceof FieldValueError)) throw e;
      errors[f.id] = e.message;
    }
  }
  if (Object.keys(errors).length) throw new Invalid("Check the highlighted answers", { details: { fields: errors } });
  let groupId: string | null = form.group_id || null;
  if (groupId && !ctx.db.get<Group>("board_group", groupId)) groupId = null; // deleted since: the first group
  try {
    new RowService(ctx, actor).create(board, out, { groupId });
  } catch (e) {
    // RowService names columns; the form knows them by id.
    if (e instanceof Invalid) {
      const named = new Map(asked.map(([f]) => [f.name, f.id]));
      const fields = e.details?.fields;
      if (fields && typeof fields === "object" && !Array.isArray(fields)) {
        throw new Invalid("Check the highlighted answers",
          { details: { fields: Object.fromEntries(Object.entries(fields as Record<string, unknown>).map(([k, v]) => [named.get(k) ?? k, v])) } });
      }
    }
    throw e;
  }
}

export function formActor(link: PublicLink, board: Board, creator: Actor): Actor {
  return makeActor({ type: "form", user_id: creator.user_id, label: `Form · ${title(link, board)}` });
}
