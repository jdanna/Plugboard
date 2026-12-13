/** SURF-6, AUTO-6, BKUP-13 (decision 1 of 2026-12-12): when a person is deactivated or leaves a workspace, what acts as
 *  them (public links, forms, calendar feeds, inbound hooks, webhooks, automations, running imports) passes to an owner
 *  and keeps working. Nothing acts as a deactivated person: what such a person still holds passes at its first use or in
 *  the hourly pass. */
import { describe, expect, it } from "vitest";
import { router as instance } from "../src/api/routes/instance";
import { publicRouter as links } from "../src/api/routes/publicLinks";
import { publicRouter as hooks } from "../src/api/routes/integrations";
import { router as workspaces } from "../src/api/routes/workspaces";
import type { Board, PublicLink } from "../src/models";
import { canSeeBoard, requireActive } from "../src/services/access";
import { getMembership } from "../src/services/memberships";
import { automationHolder, handOverLeft, holderFor, IMPORT_KEYS, takeOver } from "../src/services/handOver";
import { linkActor } from "../src/services/publicLinks";
import { RUN as MONDAY_RUN } from "../src/services/monday/runs";
import { RUN as WS_RUN, UNDO_JOB as WS_UNDO, WORK as WS_WORK } from "../src/services/workspaceImport/runs";
import { call, routeApp } from "./routeApp";
import { T0, ctx, db, seed, uid } from "./rowQueryWorld";

const LATER = "2026-02-01T00:00:00.000Z";

/** Ana and Cara are owners; Ben is a member who made one of each kind of thing in the workspace, and a link in a second
 *  workspace. */
function world() {
  const w = seed(2);
  const [ana, ben, cara, dan] = w.users;
  for (const u of w.users) {
    db.insert("user_setting", { user_id: u, superadmin: u === ana || u === cara ? 1 : 0, updated_at: T0 });
  }
  db.run('UPDATE "user" SET createdAt = ? WHERE id = ?', LATER, cara);
  const view = uid();
  db.insert("board_view", { id: view, board_id: w.main.id, name: "V", type: "table", config: {}, position: 0, created_at: T0, updated_at: T0 });
  const link = (kind: string, ws = w.ws, by = ben) => db.insert("public_link", {
    id: uid(), workspace_id: ws, token: `tok-${uid()}`, kind, board_id: w.main.id, view_id: view, created_by: by, created_at: T0, updated_at: T0,
  }) as unknown as PublicLink;
  const links = [link("view"), link("form"), link("calendar")];
  const hook = uid();
  db.insert("inbound_hook", { id: hook, board_id: w.main.id, name: "In", token: `hook-${uid()}`, created_by: ben, created_at: T0, updated_at: T0 });
  const webhook = uid();
  db.insert("webhook_subscription", { id: webhook, workspace_id: w.ws, board_id: w.main.id, name: "Out", url: "https://example.com/x", events: ["*"],
    secret: "s", created_by: ben, created_at: T0, updated_at: T0 });
  const automation = uid();
  db.insert("automation", { id: automation, board_id: w.main.id, name: "A", created_by: ben, created_at: T0, updated_at: T0 });
  const monday = uid(), copy = uid();
  db.setMeta(MONDAY_RUN + monday, { id: monday, workspace: w.ws, user: ben, label: "Ben", status: "running" });
  db.setMeta(WS_RUN + copy, { id: copy, workspace: w.ws, source: { id: w.ws, name: "W" }, user: ben, label: "Ben", status: "running" });
  db.setMeta(`${WS_WORK}${copy}:main`, { phase: "boards", who: { type: "api", user_id: ben, label: "Ben's key", workspace_scope: w.ws } });
  const other = uid();
  db.insert("workspace", { id: other, name: "Other", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: uid(), workspace_id: other, user_id: ben, role: "member", created_at: T0 });
  const otherLink = link("view", other);
  return { w, ana, ben, cara, dan, view, links, otherLink, hook, webhook, automation, monday, copy, other };
}

const owner = (table: string, id: string) => db.value<string>(`SELECT created_by FROM ${table} WHERE id = ?`, id);
const handedOver = () => db.raw<{ target_id: string; workspace_id: string | null; detail: string }>(
  "SELECT target_id, workspace_id, detail FROM audit_event WHERE action = 'user.handed_over' ORDER BY id").map((e) => ({ ...e, detail: JSON.parse(e.detail) }));

describe("the hand-over at a deactivation (SURF-6, AUTO-6, BKUP-13)", () => {
  it("gives everything that acts as the person to the owner who deactivates, who becomes admin where it is needed", async () => {
    const t = world();
    const res = await call(routeApp([instance], t.cara), "PUT", `/instance/users/${t.ben}/deactivated`, { deactivated: true });
    expect(res.status).toBe(200);
    for (const l of [...t.links, t.otherLink]) expect(owner("public_link", l.id)).toBe(t.cara);
    expect([owner("inbound_hook", t.hook), owner("webhook_subscription", t.webhook), owner("automation", t.automation)]).toEqual([t.cara, t.cara, t.cara]);
    expect(db.meta<{ user: string }>(MONDAY_RUN + t.monday)!.user).toBe(t.cara);
    expect(db.meta<{ user: string }>(WS_RUN + t.copy)!.user).toBe(t.cara);
    expect(db.meta<{ who: unknown }>(`${WS_WORK}${t.copy}:main`)!.who).toEqual({ type: "user", user_id: t.cara, label: "Cara", workspace_scope: null });
    // Cara keeps the access the links and hooks act with: admin of both workspaces.
    for (const ws of [t.w.ws, t.other]) {
      expect(db.value("SELECT role FROM workspace_member WHERE workspace_id = ? AND user_id = ?", ws, t.cara)).toBe("admin");
    }
    const [e] = handedOver();
    expect(e.target_id).toBe(t.ben);
    expect(e.detail).toMatchObject({ reason: "deactivated", links: 2, forms: 1, feeds: 1, hooks: 1, webhooks: 1, automations: 1, imports: 2, links_deleted: 0 });
    // The links keep working, as Cara.
    expect(linkActor(ctx, db.get<PublicLink>("public_link", t.links[0].id)!).user_id).toBe(t.cara);
  });

  it("deletes the links of a member with restricted access that would show more as the owner", async () => {
    const t = world();
    // Ben has no grant on the board of his links any more: they show nothing now, and would show the view as Ana.
    db.run("UPDATE workspace_member SET restricted = 1 WHERE workspace_id = ? AND user_id = ?", t.w.ws, t.ben);
    await call(routeApp([instance], t.ana), "PUT", `/instance/users/${t.ben}/deactivated`, { deactivated: true });
    for (const l of t.links) expect(db.get("public_link", l.id)).toBeUndefined();
    expect(owner("public_link", t.otherLink.id)).toBe(t.ana);
    expect(handedOver()[0].detail).toMatchObject({ links_deleted: 3, links: 1 });
  });

  it("passes the links of a member with restricted access that show the same to the owner", async () => {
    const t = world();
    const m = db.value<string>("SELECT id FROM workspace_member WHERE workspace_id = ? AND user_id = ?", t.w.ws, t.ben)!;
    db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m);
    // A grant of one view: the view and its feed pass; the form, which asks about any column, does not.
    db.insert("member_access", { member_id: m, page_type: "board", page_id: t.w.main.id, view_ids: [t.view] });
    const pane = uid();
    db.insert("pane", { id: pane, workspace_id: t.w.ws, name: "P", widgets: [], position: 0, created_by: t.ben, created_at: T0, updated_at: T0 });
    db.insert("member_access", { member_id: m, page_type: "pane", page_id: pane, view_ids: null });
    const paneLink = uid();
    db.insert("public_link", { id: paneLink, workspace_id: t.w.ws, token: `tok-${uid()}`, kind: "pane", pane_id: pane, created_by: t.ben,
      created_at: T0, updated_at: T0 });
    ctx.info.clear();
    await call(routeApp([instance], t.ana), "PUT", `/instance/users/${t.ben}/deactivated`, { deactivated: true });
    const [view, form, feed] = t.links;
    expect([owner("public_link", view.id), owner("public_link", feed.id)]).toEqual([t.ana, t.ana]);
    expect(db.get("public_link", form.id)).toBeUndefined();
    // A pane reads its widgets' boards with the reader's visibility: as the owner it would show more.
    expect(db.get("public_link", paneLink)).toBeUndefined();
    expect(handedOver()[0].detail).toMatchObject({ links_deleted: 2, links: 2, feeds: 1, forms: 0 });
    // The view link keeps working, as Ana.
    expect(linkActor(ctx, db.get<PublicLink>("public_link", view.id)!).user_id).toBe(t.ana);
  });

  it("passes every link of a member whose grant holds the board whole", async () => {
    const t = world();
    const m = db.value<string>("SELECT id FROM workspace_member WHERE workspace_id = ? AND user_id = ?", t.w.ws, t.ben)!;
    db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m);
    db.insert("member_access", { member_id: m, page_type: "board", page_id: t.w.main.id, view_ids: null });
    ctx.info.clear();
    await call(routeApp([instance], t.ana), "PUT", `/instance/users/${t.ben}/deactivated`, { deactivated: true });
    for (const l of t.links) expect(owner("public_link", l.id)).toBe(t.ana);
    expect(handedOver()[0].detail).toMatchObject({ links_deleted: 0, links: 2, forms: 1, feeds: 1 });
  });
});

describe("handed-over tokens on the private pages of a deactivated person", () => {
  it("keep working as the owner: view link, form, calendar feed, notebook link, pane link and inbound hook", async () => {
    const t = world();
    // Ben's board, notebook and pane are private: only Ben sees them while he is active.
    db.run("UPDATE board SET visibility = 'private', own_visibility = 1, created_by = ? WHERE id IN (?, ?)", t.ben, t.w.main.id, t.w.sub.id);
    const notebook = uid(), pane = uid();
    db.insert("notebook", { id: notebook, workspace_id: t.w.ws, name: "N", body: "text", visibility: "private", own_visibility: 1, created_by: t.ben,
      created_at: T0, updated_at: T0 });
    db.insert("pane", { id: pane, workspace_id: t.w.ws, name: "P", widgets: [], position: 0, visibility: "private", own_visibility: 1, created_by: t.ben,
      created_at: T0, updated_at: T0 });
    const pageLink = (kind: string, page: Record<string, string>) => {
      const token = `tok-${uid()}`;
      db.insert("public_link", { id: uid(), workspace_id: t.w.ws, token, kind, ...page, created_by: t.ben, created_at: T0, updated_at: T0 });
      return token;
    };
    const nbToken = pageLink("notebook", { notebook_id: notebook });
    const paneToken = pageLink("pane", { pane_id: pane });
    const [view, form, feed] = t.links.map((l) => db.value<string>("SELECT token FROM public_link WHERE id = ?", l.id)!);
    (ctx.tenant as { origin?: string }).origin = "https://x.test";
    db.run("UPDATE workspace_member SET role = 'admin' WHERE workspace_id = ? AND user_id = ?", t.w.ws, t.ana);
    const anaSees = () => {
      ctx.info.clear();
      return canSeeBoard(ctx, db.get<Board>("board", t.w.main.id)!, getMembership(ctx, t.w.ws, t.ana)!);
    };
    // Ana, an admin, does not see Ben's private board while Ben is active; she does after his deactivation.
    expect(anaSees()).toBe(false);
    expect((await call(routeApp([instance], t.ana), "PUT", `/instance/users/${t.ben}/deactivated`, { deactivated: true })).status).toBe(200);
    expect(anaSees()).toBe(true);
    const app = routeApp([links], t.ana);
    expect(handedOver()[0].detail).toMatchObject({ links: 4, forms: 1, feeds: 1, hooks: 1, links_deleted: 0 });
    const ok = async (path: string) => {
      const res = await app.request(`http://x${path}`);
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
    };
    await ok(`/public/${view}/boards/${t.w.main.id}`);
    await ok(`/public/${form}/form`);
    await ok(`/public/${feed}/calendar.ics`);
    await ok(`/public/${nbToken}/notebooks/${notebook}`);
    await ok(`/public/${paneToken}/panes/${pane}`);
    const token = db.value<string>("SELECT token FROM inbound_hook WHERE id = ?", t.hook)!;
    db.run("INSERT INTO seq (name, value) VALUES ('row_number', 100000) ON CONFLICT(name) DO UPDATE SET value = 100000");
    const res = await call(routeApp([hooks], t.ana), "POST", `/hooks/${token}`, { values: {} });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  });
});

describe("the hand-over when the owner cannot become admin", () => {
  it("leaves what needs the membership with the person, counts it as failed, and still hands over the automations", async () => {
    const t = world();
    // Eve is an owner in no workspace, and the plan has no seat left for her.
    const eve = uid();
    db.insert("user", { id: eve, name: "Eve", email: "eve@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
    db.insert("user_setting", { user_id: eve, superadmin: 1, updated_at: T0 });
    db.setMeta("entitlements", { plan: "p", seats: 1, features: {}, flags: {} });
    const res = await call(routeApp([instance], eve), "PUT", `/instance/users/${t.ben}/deactivated`, { deactivated: true });
    expect(res.status).toBe(200);
    for (const l of t.links) expect(owner("public_link", l.id)).toBe(t.ben);
    expect([owner("inbound_hook", t.hook), owner("webhook_subscription", t.webhook)]).toEqual([t.ben, t.ben]);
    expect(owner("automation", t.automation)).toBe(eve);
    expect(handedOver()[0].detail).toMatchObject({ links: 0, forms: 0, hooks: 0, webhooks: 0, imports: 0, automations: 1, made_admin: 0 });
    expect(handedOver()[0].detail.admin_failed).toBeGreaterThanOrEqual(7);
  });
});

describe("the hand-over when a person leaves a workspace", () => {
  it("passes only what they held in that workspace", async () => {
    const t = world();
    db.run("UPDATE workspace_member SET role = 'admin' WHERE workspace_id = ? AND user_id = ?", t.w.ws, t.dan);
    // Dan, a workspace admin and no owner, removes Ben: the first active owner takes over.
    const res = await call(routeApp([workspaces], t.dan), "DELETE", `/workspaces/${t.w.ws}/members/${t.ben}`);
    expect(res.status).toBe(200);
    for (const l of t.links) expect(owner("public_link", l.id)).toBe(t.ana);
    expect(owner("automation", t.automation)).toBe(t.ana);
    expect(owner("public_link", t.otherLink.id)).toBe(t.ben);
    expect(handedOver()).toEqual([expect.objectContaining({ target_id: t.ben, workspace_id: t.w.ws })]);
  });
});

describe("the safety net: nothing acts as a deactivated person", () => {
  /** A deactivation from before the hand-over rule: nothing passed then. */
  function deactivatedBefore(t: ReturnType<typeof world>, by: string | null) {
    db.run("UPDATE user_setting SET deactivated_at = ?, deactivated_by = ? WHERE user_id = ?", T0, by, t.ben);
  }

  it("a link passes at its first use, to the owner who deactivated", () => {
    const t = world();
    deactivatedBefore(t, t.cara);
    expect(linkActor(ctx, db.get<PublicLink>("public_link", t.links[0].id)!).user_id).toBe(t.cara);
    expect(owner("inbound_hook", t.hook)).toBe(t.cara);
    expect(handedOver()[0].detail).toMatchObject({ reason: "first_use" });
  });

  it("an inbound hook passes at its first use and writes as the owner", async () => {
    const t = world();
    deactivatedBefore(t, null);
    const token = db.value<string>("SELECT token FROM inbound_hook WHERE id = ?", t.hook)!;
    // New rows get numbers after the seeded ones.
    db.run("INSERT INTO seq (name, value) VALUES ('row_number', 100000) ON CONFLICT(name) DO UPDATE SET value = 100000");
    const res = await call(routeApp([hooks], t.ana), "POST", `/hooks/${token}`, { values: {} });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(owner("inbound_hook", t.hook)).toBe(t.ana);
    expect(db.value('SELECT created_by FROM "row" WHERE id = ?', res.json.rows[0].id)).toBe(t.ana);
  });

  it("refuses when no active owner can take over", () => {
    const t = world();
    deactivatedBefore(t, null);
    db.run("UPDATE user_setting SET superadmin = 0");
    expect(holderFor(ctx, t.ben)).toBeNull();
    expect(takeOver(ctx, t.ben)).toBeNull();
    expect(() => linkActor(ctx, db.get<PublicLink>("public_link", t.links[0].id)!)).toThrow(/Link not found/);
    expect(() => requireActive(ctx, t.ben)).toThrow(/deactivated/);
  });

  it("the hourly pass hands over what is left, imports too", () => {
    const t = world();
    deactivatedBefore(t, t.cara);
    expect(handOverLeft(ctx)).toBe(1);
    expect(db.meta<{ user: string }>(IMPORT_KEYS.monday + t.monday)!.user).toBe(t.cara);
    expect(owner("webhook_subscription", t.webhook)).toBe(t.cara);
    expect(handOverLeft(ctx)).toBe(0);
  });

  it("an automation of a person who left the workspace before the rule passes at its next run", () => {
    const t = world();
    db.run("DELETE FROM workspace_member WHERE workspace_id = ? AND user_id = ?", t.w.ws, t.ben);
    ctx.info.clear();
    const a = { created_by: t.ben as string | null };
    automationHolder(ctx, a, t.w.ws);
    expect(a.created_by).toBe(t.ana);
    expect(owner("automation", t.automation)).toBe(t.ana);
    // Only the automations: the links of a person who left stay as they were.
    expect(owner("public_link", t.links[0].id)).toBe(t.ben);
  });

  it("keeps the import keys in step with the import modules", () => {
    expect(IMPORT_KEYS).toEqual({ monday: MONDAY_RUN, workspace: WS_RUN, workspaceWork: WS_WORK, workspaceUndo: WS_UNDO });
  });
});

describe("sockets at a role change (AUTH-4)", () => {
  it("close for the person whose role changes, through the owner's route and the workspace's route", async () => {
    const t = world();
    const closed: string[][] = [];
    (ctx.owner as unknown as { hub: unknown }).hub = { closeUsers: (ids: string[]) => (closed.push(ids), ids.length) };
    db.run("UPDATE workspace_member SET role = 'admin' WHERE workspace_id = ? AND user_id = ?", t.w.ws, t.ana);
    expect((await call(routeApp([instance], t.ana), "PUT", `/instance/users/${t.ben}/workspaces/${t.w.ws}`, { role: "viewer" })).status).toBe(200);
    // The same role again changes nothing.
    expect((await call(routeApp([instance], t.ana), "PUT", `/instance/users/${t.ben}/workspaces/${t.w.ws}`, { role: "viewer" })).status).toBe(200);
    expect((await call(routeApp([workspaces], t.ana), "PATCH", `/workspaces/${t.w.ws}/members/${t.dan}`, { role: "viewer" })).status).toBe(200);
    expect(closed).toEqual([[t.ben], [t.dan]]);
  });
});
