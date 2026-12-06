/** The page a member opens on instead of Home, per workspace (services/start_pages.py). Kept only as a reference: it
 *  counts while the member can still see the page, so trashing, hiding or ungranting it brings Home back without a write. */
import type { Ctx } from "../ctx";
import type { WorkspaceMember } from "../models";
import { requireBoard, requireNotebook, requirePane } from "./access";
import type { Actor } from "./actor";
import { Forbidden, Invalid, NotFound } from "./errors";

export const KINDS = ["board", "notebook", "pane"];

function page(ctx: Ctx, kind: string, pageId: string, actor: Actor): { id: string; workspace_id: string } {
  if (kind === "board") {
    const board = requireBoard(ctx, pageId, actor);
    if (board.parent_board_id) throw new Invalid("A subitems board can't be a start page");
    return board;
  }
  return kind === "notebook" ? requireNotebook(ctx, pageId, actor) : requirePane(ctx, pageId, actor);
}

/** {kind, id} while the member sees the page, else null. */
export function get(ctx: Ctx, m: WorkspaceMember, actor: Actor): { kind: string; id: string } | null {
  if (!KINDS.includes(m.start_page_kind ?? "") || !m.start_page_id) return null;
  try {
    const p = page(ctx, m.start_page_kind!, m.start_page_id, actor);
    return p.workspace_id === m.workspace_id ? { kind: m.start_page_kind!, id: p.id } : null;
  } catch (e) {
    if (e instanceof NotFound || e instanceof Forbidden || e instanceof Invalid) return null;
    throw e;
  }
}

/** Set the start page (a page of this workspace the member sees), or clear it with `kind` null. */
export function put(ctx: Ctx, m: WorkspaceMember, actor: Actor, kind: string | null, pageId: string | null): { kind: string; id: string } | null {
  if (kind === null) {
    m.start_page_kind = null;
    m.start_page_id = null;
  } else {
    if (!KINDS.includes(kind) || !pageId) throw new Invalid("Choose a board, notebook or pane");
    const p = page(ctx, kind, pageId, actor);
    if (p.workspace_id !== m.workspace_id) throw new NotFound("Page not found");
    m.start_page_kind = kind;
    m.start_page_id = p.id;
  }
  ctx.db.update("workspace_member", { start_page_kind: m.start_page_kind, start_page_id: m.start_page_id }, "workspace_id = ? AND user_id = ?", m.workspace_id, m.user_id);
  return get(ctx, m, actor);
}
