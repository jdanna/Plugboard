/** Columns in automation text are stored by id (automations/columns.py): `{Status}` is saved as `{<id>}` and shown by the
 *  column's name as it is now, so renaming a column never breaks a step (formula columns do the same).
 *
 *  `{Column[Inner]}` stores both (the inner one when it's a board's column: `FieldType.subBoard`; an integration record's
 *  field keeps its name), `{Due date+7}` its base, and `{= …}` formulas the tokens in them. Mentions too: `{@Owner}` is
 *  saved as `{@<id>}`, and a member by name (`{@Alex Kim}`) as `{@user:<id>}`, shown by their name while it names one
 *  member only. Names that match no column stay as written (the run shows `#ERROR(Unknown column …)`), and the engine
 *  reads names as well as ids, so steps saved before this still run; renaming a column first stores the ids of those
 *  that name it (`storeNamed`). */
import type { Ctx } from "../ctx";
import { rewriteTokens, splitOffset } from "../formula/template";
import type { Automation } from "../models";
import { DataGraph, SUB_TOKEN } from "../services/graph";
import { hooks } from "../services/hooks";
import { ACTIONS } from "./actions";
import { type Step, walkSteps } from "./engine";
import { MEMBER_PREFIX, SUBITEM_COLUMN, membersNamed } from "./tokens";

/** remote_choice: a picked value, or text typed in its place. */
export const TEXTS = ["template", "template_long", "remote_choice"];
/** {key: text} */
export const TEXT_MAPS = ["keyvalue", "values", "remote_values"];

type Convert = (text: string, subitems: boolean) => string;
const isObject = (x: unknown): x is Record<string, any> => Boolean(x) && typeof x === "object" && !Array.isArray(x);
const mapTexts = (m: Record<string, unknown>, convert: (t: string) => string) =>
  Object.fromEntries(Object.entries(m).map(([k, t]) => [k, typeof t === "string" ? convert(t) : t]));

/** A copy of the steps with each text setting through `convert(text, subitems)`; `subitems`: lines made per subitem,
 *  whose tokens name the subitem's columns. */
function texts(actions: Step[] | null | undefined, convert: Convert): Step[] {
  const steps: Step[] = structuredClone(actions ?? []);
  for (const step of walkSteps(steps)) {
    const cls = ACTIONS.get(step.type);
    for (const s of cls ? cls.settings : []) {
      const key: string = s.key;
      const kind = s.type;
      const v = step[key];
      if (TEXTS.includes(kind) && typeof v === "string") step[key] = convert(v, false);
      else if (TEXT_MAPS.includes(kind) && isObject(v)) step[key] = mapTexts(v, (t) => convert(t, false));
      else if (kind === "remote_lines" && isObject(v) && isObject(v.values)) {
        const sub = v.source === "subitems";
        step[key] = { ...v, values: mapTexts(v.values, (t) => convert(t, sub)) };
      }
    }
  }
  return steps;
}

/** The columns the board's automations can name (its own, its subitems', linked boards'), and its subitems board. */
function graphFor(ctx: Ctx, boardId: string, textsIn: unknown = null): [DataGraph, string | null] {
  const g = new DataGraph(ctx);
  const sub = g.subitemsBoardId(boardId);
  g.loadSchema([boardId, ...(sub ? [sub] : [])]);
  const board = g.board(boardId);
  // For `{@Member}`: only when the steps could hold one.
  if (board && (JSON.stringify(textsIn ?? null) ?? "").includes("@")) g.workspaceUsers(board.workspace_id);
  return [g, sub];
}

/** `@Owner` → `@<column id>`, `@Alex Kim` → `@user:<id>`: a column first, as runs read it; a name two members share stays. */
function mentionToId(g: DataGraph, boardId: string, ref: string): string | null {
  ref = ref.trim();
  if (ref.startsWith("$") || ref.toLowerCase().startsWith(MEMBER_PREFIX)) return null;
  const f = g.tokenField(boardId, ref);
  if (f) return `@${f.id}`;
  const named = membersNamed(g, boardId, ref);
  return named.length === 1 ? `@${MEMBER_PREFIX}${named[0]}` : null;
}

function mentionToName(g: DataGraph, boardId: string, ref: string): string | null {
  ref = ref.trim();
  const f = g.field(ref);
  if (f) return `@${f.name}`;
  if (ref.toLowerCase().startsWith(MEMBER_PREFIX)) {
    const u = g.users.get(ref.slice(MEMBER_PREFIX.length));
    // By name only while the name reads back as this member: not a column's, nor another member's too.
    if (u?.name && !g.tokenField(boardId, u.name) && !g.tokenField(boardId, "@" + u.name) && membersNamed(g, boardId, u.name).length === 1) {
      return `@${u.name}`;
    }
  }
  return null;
}

/** `{$subitem[Column]}` (subitem triggers' subitem), with or without days added: its column by `find`. */
function subitemToken(g: DataGraph, token: string, find: (name: string) => string | null): string | null {
  const o = splitOffset(token);
  if (o) {
    const base = subitemToken(g, o[0], find);
    if (base) return base + token.trim().slice(o[0].length);
  }
  const m = SUBITEM_COLUMN.exec(token.trim());
  const f = m ? find(m[1]) : null;
  return f ? `$subitem[${f}]` : null;
}

function toId(g: DataGraph, boardId: string, token: string, sub: string | null = null): string | null {
  if (token.startsWith("@") && !g.tokenField(boardId, token)) return mentionToId(g, boardId, token.slice(1)); // not a column named "@handle"
  if (token.startsWith("$")) return subitemToken(g, token, (n) => (sub ? g.tokenField(sub, n)?.id ?? null : null));
  const whole = g.tokenField(boardId, token); // a whole name first: a column literally named "Phase+1" or "A[b]"
  if (whole) return whole.id;
  const o = splitOffset(token);
  if (o) {
    const base = toId(g, boardId, o[0], sub);
    return base ? base + token.trim().slice(o[0].length) : null;
  }
  const m = SUB_TOKEN.exec(token);
  const f = m ? g.tokenField(boardId, m[1]) : null;
  if (m && f) {
    const inside = g.ftype(f).subBoard((id) => g.field(id));
    const inner = inside ? g.tokenField(inside, m[2]) : null;
    return `${f.id}[${inner ? inner.id : m[2]}]`;
  }
  return null;
}

function toName(g: DataGraph, token: string, boardId: string): string | null {
  if (token.startsWith("@")) return mentionToName(g, boardId, token.slice(1));
  if (token.startsWith("$")) return subitemToken(g, token, (i) => g.field(i)?.name ?? null);
  const whole = g.field(token);
  if (whole) return whole.name;
  const o = splitOffset(token);
  if (o) {
    const base = toName(g, o[0], boardId);
    return base ? base + token.trim().slice(o[0].length) : null;
  }
  const m = SUB_TOKEN.exec(token);
  const f = m ? g.field(m[1]) : null;
  if (m && f) {
    const inner = g.field(m[2]);
    return `${f.name}[${inner ? inner.name : m[2]}]`;
  }
  return null;
}

/** Steps as saved: column names in their text as ids. */
export function stored(ctx: Ctx, boardId: string, actions: Step[]): Step[] {
  const [g, sub] = graphFor(ctx, boardId, actions);
  return texts(actions, (t, subitems) => rewriteTokens(t, (tok) => toId(g, subitems && sub ? sub : boardId, tok, sub)));
}

/** Steps (of automations on one board) as clients see them: column ids in their text as the columns' names. Only
 *  columns the board's automations can name are looked up (`graphFor`), so an id put there by hand never shows another
 *  board's column. */
export function shown(ctx: Ctx, boardId: string, ...stepLists: Step[][]): Step[][] {
  const [g] = graphFor(ctx, boardId, stepLists);
  return stepLists.map((steps) => texts(steps, (t) => rewriteTokens(t, (tok) => toName(g, tok, boardId))));
}

/** Before a column named `name` is renamed: the workspace's automations whose text may still name it (saved before
 *  columns were stored by id) store ids, so they keep reading it. */
export function storeNamed(ctx: Ctx, workspaceId: string, name: string): void {
  // Few automations per workspace: the text is searched here (SQLite's lower() only knows ASCII).
  const needle = name.trim().toLowerCase();
  const found = ctx.db.all<Automation>("automation",
    "SELECT a.* FROM automation a JOIN board b ON b.id = a.board_id WHERE b.workspace_id = ?", workspaceId,
  ).filter((a) => JSON.stringify(a.actions ?? []).toLowerCase().includes(needle));
  for (const a of found) {
    const nw = stored(ctx, a.board_id, a.actions);
    if (JSON.stringify(nw) !== JSON.stringify(a.actions)) ctx.db.update("automation", { actions: nw }, "id = ?", a.id);
  }
}

hooks.storeNamed = storeNamed;
