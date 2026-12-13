/** Panes: shared widget layouts that sit beside boards and notebooks (services/panes.py).
 *
 *  A pane's `widgets` are references (boards, views, notebooks), never data. Each reader gets the widgets they can see
 *  (`visibleWidgets`) and loads their content through the usual endpoints as themselves, so a pane never shows rows,
 *  notebooks or even widget titles to someone without access. Saves keep the widgets hidden from the saver (`mergeHidden`). */
import type { Ctx } from "../ctx";
import { nowIso, uuid } from "../db/sql";
import { type Pane, SHARED, isPrivate } from "../models";
import { Visibility, getFolder, joinFolder, pageFolder, scopeOf, setPageVisibility } from "./access";
import { type Actor, trusted } from "./actor";
import { Conflict, Forbidden, Invalid } from "./errors";
import { PANE_CREATED, PANE_DELETED, PANE_EDITED, PANE_RESTORED, PANE_UPDATED, domainEvent, publish } from "./events";
import { type Widget, cleanWidgets, defaultWidgets, layoutDetail, mergeHidden, updateLayout } from "./layouts";
import { getMembership } from "./memberships";
import { nextNavPosition } from "./positions";
import { forget } from "./publicLinks";
import * as audit from "./audit";

export function paneSummary(p: Pane): Record<string, any> {
  return {
    id: p.id, workspace_id: p.workspace_id, name: p.name, color: p.color, position: p.position,
    folder_id: p.folder_id ?? null, visibility: p.visibility, created_by: p.created_by, updated_by: p.updated_by,
    created_at: p.created_at ?? null, updated_at: p.updated_at ?? null,
  };
}

export function readerVisibility(ctx: Ctx, workspaceId: string, actor: Actor): Visibility {
  const m = trusted(actor) ? null : getMembership(ctx, workspaceId, actor.user_id) ?? null;
  return Visibility.load(ctx, workspaceId, m);
}

/** The pane with the widgets `actor` can see; the rest are left out entirely. */
export function paneDetail(ctx: Ctx, p: Pane, actor: Actor, vis?: Visibility): Record<string, any> {
  return { ...paneSummary(p), ...layoutDetail(p, vis ?? readerVisibility(ctx, p.workspace_id, actor)) };
}

const COLUMNS = ["name", "color", "widgets", "tabs", "layout_locked", "fill_height", "position", "folder_id", "visibility", "own_visibility",
  "created_by", "updated_by", "deleted_at", "deleted_by", "updated_at"] as const;

export class PaneService {
  constructor(readonly ctx: Ctx, readonly actor: Actor) {}

  /** Write the pane's changed columns. */
  private save(p: Pane): void {
    p.updated_at = nowIso();
    this.ctx.db.update("pane", Object.fromEntries(COLUMNS.map((k) => [k, p[k] ?? null])), "id = ?", p.id);
  }

  private event(p: Pane, type: string, visibility = false): void {
    // Pane ids travel in the event's board slot, so the live feed's visibility filter covers them like boards.
    publish(this.ctx, domainEvent({ type, workspace_id: p.workspace_id, board_id: p.id, actor: this.actor, visibility }));
  }

  private visibility(visibility: string): string {
    if (isPrivate(visibility) && !this.actor.user_id) throw new Invalid("Private panes need a signed-in owner");
    return visibility;
  }

  private scope(p: Pane): string | null {
    return scopeOf(p, getFolder(this.ctx, p.folder_id));
  }

  create(workspaceId: string, name: string, opts: { color?: string | null; folderId?: string | null; visibility?: string } = {}): Pane {
    name = (name ?? "").trim();
    if (!name) throw new Invalid("Pane name is required");
    const now = nowIso();
    const p: Pane = {
      id: uuid(), workspace_id: workspaceId, name, color: opts.color || "teal", widgets: defaultWidgets(), tabs: [],
      layout_locked: false, fill_height: false, position: nextNavPosition(this.ctx, workspaceId), folder_id: null,
      visibility: this.visibility(opts.visibility ?? SHARED), own_visibility: false, created_by: this.actor.user_id,
      updated_by: this.actor.user_id, deleted_at: null, deleted_by: null, created_at: now, updated_at: now,
    };
    if (opts.folderId) {
      p.folder_id = opts.folderId;
      p.visibility = pageFolder(this.ctx, workspaceId, opts.folderId, this.actor).visibility;
    }
    this.ctx.db.insert("pane", p);
    this.event(p, PANE_CREATED, true);
    return p;
  }

  /** `changes`: only the keys the caller sent (PanePatch, unset ones left out). */
  update(p: Pane, changes: Record<string, any>): Pane {
    changes = { ...changes };
    const oldScope = this.scope(p), oldFolder = p.folder_id, oldVisibility = p.visibility;
    if ("folder_id" in changes) {
      const fid = (changes.folder_id ?? null) as string | null;
      delete changes.folder_id;
      const folder = fid !== null ? pageFolder(this.ctx, p.workspace_id, fid, this.actor) : null;
      if (fid !== p.folder_id) Object.assign(p, joinFolder(folder));
      p.folder_id = fid;
    }
    const visibility = changes.visibility ?? null;
    delete changes.visibility;
    if (visibility !== null && visibility !== p.visibility) {
      Object.assign(p, setPageVisibility(getFolder(this.ctx, p.folder_id), this.visibility(visibility), "pane"));
    }
    updateLayout(p, changes);
    for (const key of ["name", "color", "position"] as const) {
      if (changes[key] !== null && changes[key] !== undefined) (p as Record<string, any>)[key] = key === "name" ? String(changes[key]).trim() : changes[key];
    }
    if (!p.name) throw new Invalid("Pane name is required");
    const moved = this.scope(p) !== oldScope;
    if (moved) {
      if (p.created_by !== null && p.created_by !== this.actor.user_id && !trusted(this.actor)) {
        throw new Forbidden("Only the pane's creator can change who can see it");
      }
      p.created_by = p.created_by || this.actor.user_id;
    }
    p.updated_by = this.actor.user_id;
    this.save(p);
    audit.visibilityChanged(this.ctx, this.actor, "pane", p, oldVisibility);
    this.event(p, PANE_UPDATED, moved || p.folder_id !== oldFolder);
    return p;
  }

  /** Replace the layout with what the saver sent (checked against what they may see), keeping widgets hidden from them. */
  saveWidgets(p: Pane, widgets: Widget[], vis: Visibility): Pane {
    if (p.layout_locked) throw new Conflict("This pane's layout is locked; unlock it to change widgets");
    p.widgets = mergeHidden(vis, p.widgets ?? [], cleanWidgets(this.ctx, p.workspace_id, vis, widgets, p.tabs));
    p.updated_by = this.actor.user_id;
    this.save(p);
    // Layout edits don't change who sees the pane, so the live feed relays them without re-checking visibility.
    this.event(p, PANE_EDITED);
    return p;
  }

  delete(p: Pane): void {
    p.deleted_at = nowIso();
    p.deleted_by = this.actor.user_id;
    forget(this.ctx, { panes: [p.id] });
    this.save(p);
    this.event(p, PANE_DELETED, true);
  }

  restore(p: Pane): void {
    p.deleted_at = p.deleted_by = null;
    this.save(p);
    this.event(p, PANE_RESTORED, true);
  }
}
