/** Starter templates (app/starter.py): the tutorial content that shows a new installation every feature with little
 *  data.
 *
 *  The job runner puts it into the customer's first workspace, for the first account (a `starter_templates` job with
 *  `workspace_id`, queued by `workspaces.placeNewUser`). A new customer so has one workspace, and stays one object
 *  until a person adds a second workspace (the hosted cells). A job without `workspace_id` (queued by older code) makes
 *  a workspace of its own, "Startup Templates", as before. It is built through the API inside this TenantDO, as that person, so everything in it is
 *  real (history, positions, subitem boards, links). Without a team, the first account owns, does and is assigned
 *  everything.
 *
 *  Folders and pages:
 *    Getting started   notebook "Welcome to Plugboard" (a tour with links), pane "Team overview" (every widget type, two tabs)
 *    Projects          "Project plan" (Table, Kanban, Gantt, Calendar; subitems, subitem math, time tracking, presets),
 *                      notebook "Meeting notes" (an automation writes to it)
 *    Sales             "Clients" ↔ "Deals" (two-way connection, lookups, rollups, formula, currency and percent),
 *                      pane "Client 360" (a correlate widget: each client beside its deals and its requests)
 *    Operations        "Requests" (public form, button, system columns, ID, scheduled automation, a connection to Clients),
 *                      "Content calendar" (Calendar and Files views, files, ratings)
 *
 *  Difference from the original: the artwork pictures carry no lettering (the original drew the name with Pillow's
 *  font; here a PNG is written by hand: a gradient with circles). */
import { handle } from "./api/app";
import { sessionCookieValue } from "./api/deps";
import type { Ctx } from "./ctx";
import { nowIso } from "./db/sql";
import { registerJob } from "./jobs";
import type { User } from "./models";
import { tokenUrlsafe } from "./services/validation";
import { STARTER_AGENT, STARTER_HEADER } from "./starterMark";

export const JOB = "starter_templates";
export { STARTER_AGENT, STARTER_HEADER };
export const WORKSPACE = "Startup Templates";
/** The project template's. */
const STATUS = [{ label: "Not started", color: "slate" }, { label: "In progress", color: "amber" },
  { label: "Blocked", color: "red" }, { label: "Done", color: "green" }];

type Json = any;

/** The API as one person: `await me("POST", "/path", body)` returns the JSON body; errors throw. */
export interface Caller {
  (method: string, path: string, body?: unknown): Promise<Json>;
  upload(path: string, name: string, data: Uint8Array, contentType: string): Promise<Json>;
}

/** A session of its own for the person (an hour at most, deleted afterwards) and the app called inside this TenantDO. No
 *  `Origin` goes with the writes, as from a script. */
function signedIn(ctx: Ctx, userId: string): { caller: Caller; close: () => void } {
  const token = tokenUrlsafe(32), sid = crypto.randomUUID().replaceAll("-", "");
  const now = nowIso();
  ctx.db.insert("session", { id: sid, token, userId, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: now, updatedAt: now,
    userAgent: STARTER_AGENT });
  const base = `${ctx.tenant.origin.replace(/\/+$/, "")}/api/v1`;
  // The API accepts only a signed session cookie (api/deps.ts `userFromCookie`).
  const cookie = `better-auth.session_token=${sessionCookieValue(ctx, token)}`;
  const result = async (what: string, r: Response): Promise<Json> => {
    const text = await r.text();
    if (r.status >= 400) throw new Error(`${what} → ${r.status} ${text.slice(0, 500)}`);
    return text ? JSON.parse(text) : null;
  };
  const caller = (async (method: string, path: string, body?: unknown) => {
    const init: RequestInit = { method, headers: { cookie, [STARTER_HEADER]: "1", ...(body === undefined ? {} : { "content-type": "application/json" }) } };
    if (body !== undefined) init.body = JSON.stringify(body);
    return result(`${method} ${path}`, await handle(new Request(base + path, init), ctx.owner));
  }) as Caller;
  caller.upload = async (path, name, data, contentType) => {
    const form = new FormData();
    form.append("file", new File([data], name, { type: contentType }));
    // An upload must state its length (api/routes/files.ts `uploadForm`): send the form as bytes.
    const sent = new Response(form);
    const bytes = await sent.arrayBuffer();
    const headers = { cookie, [STARTER_HEADER]: "1", "content-type": sent.headers.get("content-type") ?? "", "content-length": String(bytes.byteLength) };
    return result(`POST ${path} (${name})`, await handle(new Request(base + path, { method: "POST", headers, body: bytes }), ctx.owner));
  };
  return { caller, close: () => ctx.db.run("DELETE FROM session WHERE id = ?", sid) };
}

/** Builds the content for an active account; returns the workspace's id. With `workspaceId`: into that workspace, when
 *  the account is a member and the workspace holds no page yet. Without it: a new workspace "Startup Templates", when
 *  the account has none of that name. `team`: emails of accounts to add as members, who are assigned work and comment.
 *  Not repeatable halfway: the job runs once (`maxAttempts: 1`). */
export async function make(ctx: Ctx, userId: string, team: readonly string[] = [], workspaceId?: string): Promise<string | null> {
  const user = ctx.db.one<User>("user",
    'SELECT u.* FROM "user" u LEFT JOIN user_setting us ON us.user_id = u.id WHERE u.id = ? AND us.deactivated_at IS NULL', userId);
  if (!user) {
    console.log(`starter templates: account ${userId} is gone or deactivated`);
    return null;
  }
  if (workspaceId) {
    const member = ctx.db.value("SELECT 1 FROM workspace_member WHERE workspace_id = ? AND user_id = ?", workspaceId, userId);
    if (!member) {
      console.log(`starter templates: workspace ${workspaceId} is gone, or ${user.email} is not in it`);
      return null;
    }
    if (hasPages(ctx, workspaceId)) {
      console.log(`starter templates: workspace ${workspaceId} has pages already`);
      return null;
    }
  } else {
    const has = Number(ctx.db.value(
      "SELECT count(*) FROM workspace w JOIN workspace_member m ON m.workspace_id = w.id WHERE m.user_id = ? AND w.name = ?", userId, WORKSPACE));
    if (has) {
      console.log(`starter templates: ${user.email} already has "${WORKSPACE}"`);
      return null;
    }
  }
  const members: User[] = [];
  for (const email of team) {
    const other = ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE lower(email) = ?', email.toLowerCase());
    if (!other) throw new Error(`No account ${email}`);
    members.push(other);
  }
  const sessions: { close: () => void }[] = [];
  try {
    const me = signedIn(ctx, user.id);
    sessions.push(me);
    const callers: [string, Caller][] = [];
    for (const other of members) {
      const s = signedIn(ctx, other.id);
      sessions.push(s);
      callers.push([other.email, s.caller]);
    }
    const ws = await build(me.caller, user.email, callers, workspaceId);
    console.log(`starter templates: filled workspace ${ws} for ${user.email}`);
    return ws;
  } finally {
    for (const s of sessions) s.close();
  }
}

/** True when the workspace holds a board, a notebook or a pane (live or in the trash). */
function hasPages(ctx: Ctx, workspaceId: string): boolean {
  return Boolean(ctx.db.value(
    "SELECT EXISTS (SELECT 1 FROM board WHERE workspace_id = ?1) OR EXISTS (SELECT 1 FROM notebook WHERE workspace_id = ?1)" +
    " OR EXISTS (SELECT 1 FROM pane WHERE workspace_id = ?1)", workspaceId));
}

function day(offset: number): string {
  return new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
}

// ── a PNG written by hand ──

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) c = CRC[(c ^ out[i]) & 0xff] ^ (c >>> 8);
  view.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
  return out;
}

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** A PNG gradient (the second color at the top, the first at the bottom) with six faint circles. */
export async function picture(size: [number, number], colors: [string, string], seed = 7): Promise<Uint8Array> {
  const [w, h] = size;
  let state = seed >>> 0;
  const rnd = (lo: number, hi: number) => {
    // mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return lo + Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * (hi - lo + 1));
  };
  const circles = Array.from({ length: 6 }, () => ({ x: rnd(0, w), y: rnd(0, h), r: rnd(Math.floor(w / 12), Math.floor(w / 4)) }));
  const [bottom, top] = [rgb(colors[0]), rgb(colors[1])];
  const raw = new Uint8Array(h * (1 + w * 3));
  const alpha = 36 / 255;
  for (let y = 0; y < h; y++) {
    const m = h > 1 ? y / (h - 1) : 0;
    const base = [0, 1, 2].map((i) => top[i] + (bottom[i] - top[i]) * m);
    const line = y * (1 + w * 3);
    for (let x = 0; x < w; x++) {
      let [r, g, b] = base;
      for (const c of circles) {
        if ((x - c.x) ** 2 + (y - c.y) ** 2 <= c.r ** 2) {
          r += (255 - r) * alpha;
          g += (255 - g) * alpha;
          b += (255 - b) * alpha;
        }
      }
      const at = line + 1 + x * 3;
      raw[at] = Math.round(r);
      raw[at + 1] = Math.round(g);
      raw[at + 2] = Math.round(b);
    }
  }
  const packed = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const head = new Uint8Array(13);
  const view = new DataView(head.buffer);
  view.setUint32(0, w);
  view.setUint32(4, h);
  head.set([8, 2, 0, 0, 0], 8); // 8 bits a channel, RGB
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", packed), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

type Spec = [name: string, type: string, config?: Record<string, unknown>];

/** Builds the content as `me` (whose email is `owner`) into `workspaceId`, else into a new workspace; returns its id. Up
 *  to three `team` members ([email, caller]) are added, assigned work and comment; without them `owner` takes their
 *  places. */
export async function build(me: Caller, owner: string, team: readonly [string, Caller][] = [], workspaceId?: string): Promise<string> {
  const ws: string = workspaceId ?? (await me("POST", "/workspaces", { name: WORKSPACE })).id;
  for (const [email] of team) await me("POST", `/workspaces/${ws}/members`, { email, role: "member" });
  const others = team.length ? team.map(([email]) => email) : [owner];
  const dev = owner, alex = others[0 % others.length], sam = others[1 % others.length], priya = others[2 % others.length];
  const alexSays = team.length ? team[0][1] : null;
  const devId: string = (await me("GET", "/me")).user.id;

  const folder = async (name: string, color: string): Promise<string> => (await me("POST", `/workspaces/${ws}/folders`, { name, color })).id;

  const board = async (name: string, color: string, folderId: string, description: string, template = "blank"): Promise<string> => {
    const bid: string = (await me("POST", `/workspaces/${ws}/boards`, { name, color, template, description })).id;
    await me("PATCH", `/boards/${bid}`, { folder_id: folderId });
    return bid;
  };

  /** Adds the columns; returns every column's id by name, the board's own ones too. */
  const columns = async (bid: string, specs: Spec[]): Promise<Record<string, string>> => {
    for (const [name, type, config] of specs) await me("POST", `/boards/${bid}/fields`, { name, type, config: config ?? {} });
    return Object.fromEntries((await me("GET", `/boards/${bid}`)).fields.map((f: Json) => [f.name, f.id]));
  };

  /** Renames the first group and adds the rest; returns their ids in order. */
  const groups = async (bid: string, specs: [string, string][]): Promise<string[]> => {
    const first: string = (await me("GET", `/boards/${bid}`)).groups[0].id;
    await me("PATCH", `/boards/${bid}/groups/${first}`, { name: specs[0][0], color: specs[0][1] });
    const out = [first];
    for (const [name, color] of specs.slice(1)) out.push((await me("POST", `/boards/${bid}/groups`, { name, color })).id);
    return out;
  };

  const rows = async (bid: string, group: string, items: Record<string, unknown>[]): Promise<string[]> => {
    const out: string[] = [];
    for (const values of items) out.push((await me("POST", `/boards/${bid}/rows`, { group_id: group, values })).id);
    return out;
  };

  const options = async (bid: string): Promise<Record<string, Record<string, string>>> =>
    Object.fromEntries((await me("GET", `/boards/${bid}`)).fields.map((f: Json) =>
      [f.name, Object.fromEntries(((f.config ?? {}).options ?? []).map((o: Json) => [o.label, o.id]))]));

  const view = async (bid: string, name: string, type: string, config: Record<string, unknown>): Promise<string> =>
    (await me("POST", `/boards/${bid}/views`, { name, type, config })).id;

  const start = await folder("Getting started", "teal"), projects = await folder("Projects", "blue"), sales = await folder("Sales", "green"),
    ops = await folder("Operations", "orange");

  // ── Project plan: the project template, a timeline with dependencies, subitems rolled up, time tracking, presets ──
  const plan = await board("Project plan", "blue", projects, "A project from kickoff to launch: owners, dates, dependencies and checklists.", "project");
  const groupsPlan = await groups(plan, [["Planning", "violet"], ["Execution", "blue"], ["Launch", "orange"]]);
  let pf = await columns(plan, [["Timeline", "date"], ["Depends on", "connection", { target_board_id: plan, two_way: false }], ["Milestone", "checkbox"],
    ["Time spent", "time_tracking"],
    ["Days left", "formula", { expression: 'IF({Status} = "Done", "", IFERROR(DAYS({Due date}, TODAY()), ""))', suffix: " d" }]]);
  const work: [string, number, number, number, string, string, string[], boolean][] = [ // name, group, start day, days, status, owner, waits for, milestone
    ["Kickoff meeting", 0, -14, 1, "Done", dev, [], true], ["Define scope", 0, -13, 5, "Done", alex, ["Kickoff meeting"], false],
    ["Design mockups", 0, -7, 7, "In progress", priya, ["Define scope"], false], ["Build core features", 1, 0, 14, "In progress", sam, ["Design mockups"], false],
    ["Testing", 1, 14, 5, "Not started", alex, ["Build core features"], false], ["Write help docs", 1, 8, 6, "Blocked", priya, ["Design mockups"], false],
    ["Launch", 2, 19, 1, "Not started", dev, ["Testing", "Write help docs"], true], ["Retrospective", 2, 22, 1, "Not started", dev, ["Launch"], false],
  ];
  const made: Record<string, string> = {};
  for (const [name, g, first, days, status, person, after, milestone] of work) {
    const span = days > 1 ? `${day(first)}/${day(first + days - 1)}` : day(first);
    made[name] = (await rows(plan, groupsPlan[g], [{
      Name: name, Owner: [person], Status: status, Priority: milestone ? "High" : "Medium", "Due date": day(first + days - 1),
      Timeline: span, "Depends on": after.map((a) => made[a]), Milestone: milestone,
      "Time spent": status !== "Not started" ? { seconds: days * 3600 } : null }]))[0];
  }
  const sub: string = (await me("POST", `/boards/${plan}/subitems-board`)).id;
  const hours = (await columns(sub, [["Hours", "number", { suffix: " h" }]])).Hours;
  for (const [parent, tasks] of [
    ["Design mockups", [["Wireframes", "Done", 4], ["Visual design", "In progress", 8], ["Design review", "Not started", 2]]],
    ["Build core features", [["Sign-in", "Done", 6], ["Dashboard", "In progress", 12], ["Settings", "Not started", 5]]],
  ] as [string, [string, string, number][]][]) {
    for (const [task, status, h] of tasks) {
      await me("POST", `/rows/${made[parent]}/subitems`, { values: { Name: task, Status: status, Owner: [sam], Hours: h } });
    }
  }
  const sf = await columns(sub, []);
  await columns(plan, [["Checklist", "subitem_math", { target_field_id: sf.Status, aggregate: "percent" }],
    ["Hours", "subitem_math", { target_field_id: hours, aggregate: "sum", suffix: " h" }]]);
  await me("POST", `/boards/${plan}/presets`, { name: "Design task (with review steps)", row_id: made["Design mockups"] });
  const po = await options(plan);
  pf = await columns(plan, []);
  await view(plan, "Kanban", "kanban", { kanban: { field_id: pf.Status, card_fields: [pf.Owner, pf["Due date"]] } });
  await view(plan, "Gantt", "gantt", { gantt: { fields: [pf.Timeline], depends: pf["Depends on"], milestone: pf.Milestone, color_by: pf.Status, scale: "week" } });
  await view(plan, "Calendar", "calendar", { calendar: { fields: [pf["Due date"]], period: "month", details: [pf.Owner] } });
  await view(plan, "My open work", "table", { filters: [{ field_id: pf.Status, op: "neq", value: po.Status.Done }],
    sort: [{ field_id: pf["Due date"], dir: "asc" }], table: { group_by: pf.Owner } });
  await me("POST", `/rows/${made["Write help docs"]}/comments`, { body: "Waiting on final screenshots from design." });
  if (alexSays) {
    await alexSays("POST", `/rows/${made["Build core features"]}/comments`, { body: `{{user:${devId}}} can you check the sign-in flow before Friday?` });
  } else {
    await me("POST", `/rows/${made["Build core features"]}/comments`, { body: "Sign-in flow is ready for review." });
  }

  // ── Meeting notes: a notebook with a checklist, a table and links; an automation adds to it ──
  const notes: string = (await me("POST", `/workspaces/${ws}/notebooks`, { name: "Meeting notes", folder_id: projects, body:
    `# Weekly sync\n\nProject: {{board:${plan}}}\n\n## Updates\n\n- {{row:${made["Design mockups"]}}} is on track.\n` +
    `- {{row:${made["Write help docs"]}}} is blocked. {{user:${devId}}} to unblock.\n\n## Decisions\n\n| Topic | Decision | Owner |\n| --- | --- | --- |\n` +
    "| Launch date | Keep the date | Dev |\n| Beta users | Invite 20 | Priya |\n\n## Action items\n\n- [x] Share the mockups\n- [ ] Book the launch review\n\n" +
    '## Finished work\n\nThe "Log finished work" automation adds a line here when an item is done.\n' })).id;

  // ── Clients and Deals: a two-way connection, a lookup and a rollup across it, currency, percent and a formula ──
  const clients = await board("Clients", "green", sales, "Companies you work with and how to reach them.");
  const cf = await columns(clients, [["Contact", "text"], ["Email", "email"], ["Phone", "phone"], ["Website", "url"],
    ["Industry", "single_select", { options: [{ label: "Software", color: "blue" }, { label: "Retail", color: "pink" },
      { label: "Health", color: "teal" }, { label: "Finance", color: "violet" }] }],
    ["Account manager", "people", { multiple: false }]]);
  const clientNames = ["Northwind", "Bluebird Health", "Copper Retail", "Summit Finance"];
  const clientRows = await rows(clients, (await groups(clients, [["Active", "green"], ["Prospects", "slate"]]))[0], [
    { Name: "Northwind", Contact: "Ana Lopez", Email: "ana@northwind.example", Phone: "+1 555 0101", Website: "https://northwind.example",
      Industry: "Software", "Account manager": [alex] },
    { Name: "Bluebird Health", Contact: "Ben Ortiz", Email: "ben@bluebird.example", Phone: "+1 555 0102", Website: "https://bluebird.example",
      Industry: "Health", "Account manager": [sam] },
    { Name: "Copper Retail", Contact: "Cara Diaz", Email: "cara@copper.example", Phone: "+1 555 0103", Industry: "Retail", "Account manager": [alex] },
    { Name: "Summit Finance", Contact: "Dan Park", Email: "dan@summit.example", Industry: "Finance", "Account manager": [priya] },
  ]);
  const clientIds: Record<string, string> = Object.fromEntries(clientNames.map((n, i) => [n, clientRows[i]]));
  const deals = await board("Deals", "green", sales, "Your sales pipeline, from first call to signed contract.");
  const stages = [{ label: "Lead", color: "slate" }, { label: "Proposal", color: "blue" }, { label: "Negotiation", color: "amber" },
    { label: "Won", color: "green" }, { label: "Lost", color: "red" }];
  let df = await columns(deals, [["Deal ID", "auto_number"], ["Client", "connection", { target_board_id: clients, two_way: true, multiple: false }],
    ["Stage", "single_select", { options: stages }], ["Owner", "people"], ["Value", "number", { format: "currency", decimals: 0 }],
    ["Probability", "number", { format: "percent" }], ["Close date", "date"]]);
  await columns(deals, [["Client email", "reference", { connection_field_id: df.Client, target_field_id: cf.Email, aggregate: "first" }],
    ["Weighted value", "formula", { expression: "{Value} * {Probability} / 100", prefix: "$", decimals: 0 }]]);
  const [open, closed] = await groups(deals, [["Open", "blue"], ["Closed", "slate"]]);
  for (const [name, client, stage, person, value, prob, close] of [
    ["Northwind annual plan", "Northwind", "Negotiation", alex, 24000, 70, 10], ["Bluebird pilot", "Bluebird Health", "Proposal", sam, 8000, 40, 21],
    ["Copper rollout", "Copper Retail", "Lead", alex, 15000, 10, 45], ["Summit add-on seats", "Summit Finance", "Proposal", priya, 5000, 50, 14],
    ["Northwind support", "Northwind", "Won", alex, 6000, 100, -5], ["Copper first store", "Copper Retail", "Lost", alex, 3000, 0, -12],
  ] as [string, string, string, string, number, number, number][]) {
    await rows(deals, stage === "Won" || stage === "Lost" ? closed : open, [{ Name: name, Client: [clientIds[client]], Stage: stage, Owner: [person],
      Value: value, Probability: prob, "Close date": day(close) }]);
  }
  df = await columns(deals, []);
  await view(deals, "Pipeline", "kanban", { kanban: { field_id: df.Stage, card_fields: [df.Client, df.Value, df["Close date"]] } });
  const known = new Set(Object.values(cf));
  const inverse: string = (await me("GET", `/boards/${clients}`)).fields.find((f: Json) => !known.has(f.id)).id; // the Client column's far side
  await me("PATCH", `/fields/${inverse}`, { name: "Deals" });
  await columns(clients, [["Pipeline value", "reference", { connection_field_id: inverse, target_field_id: df.Value, aggregate: "sum" }]]);
  const dopts = await options(deals);
  await me("POST", `/boards/${deals}/automations`, { name: "Move closed deals", trigger: { type: "field_changed", field_id: df.Stage },
    conditions: [{ field_id: df.Stage, op: "eq", value: dopts.Stage.Won, join: "or" },
      { field_id: df.Stage, op: "eq", value: dopts.Stage.Lost, join: "or" }],
    actions: [{ type: "move_to_group", group_id: closed }] });

  // ── Requests: a public form feeds it; a button escalates; system columns; a daily reminder ──
  const requests = await board("Requests", "orange", ops, "Requests from anyone, through the public form. Triage, then work them.");
  const rf = await columns(requests, [["ID", "auto_number"], ["Type", "single_select", { options: [{ label: "Bug", color: "red" }, { label: "Feature", color: "blue" },
    { label: "Question", color: "violet" }] }],
  ["Requester email", "email"], ["Client", "connection", { target_board_id: clients, two_way: false, multiple: false }],
  ["Details", "long_text"], ["Priority", "single_select", { options: [
    { label: "Low", color: "blue" }, { label: "Medium", color: "amber" }, { label: "High", color: "red" }] }],
  ["Status", "single_select", { options: STATUS }], ["Assignee", "people"], ["Due date", "date"],
  ["Escalate", "button", { label: "Escalate", color: "red", confirm: true }],
  ["Submitted", "created_at"], ["Submitted by", "created_by"], ["Last updated", "updated_at"]]);
  const [fresh, doing, done] = await groups(requests, [["New", "violet"], ["In progress", "amber"], ["Done", "green"]]);
  await rows(requests, fresh, [
    { Name: "Export to PDF", Type: "Feature", "Requester email": "ana@northwind.example", Client: [clientIds.Northwind],
      Priority: "Low", Details: "We need to print boards for meetings." },
    { Name: "Can't upload a photo", Type: "Bug", "Requester email": "ben@bluebird.example", Client: [clientIds["Bluebird Health"]],
      Priority: "High", "Due date": day(-1), Details: "The upload stops at 90% on my phone." },
    { Name: "Single sign-on", Type: "Feature", "Requester email": "dan@summit.example", Client: [clientIds["Summit Finance"]],
      Priority: "Medium", Details: "Our security team asks for sign-in through our identity provider." }]);
  await rows(requests, doing, [{ Name: "How do I add a guest?", Type: "Question", "Requester email": "cara@copper.example", Client: [clientIds["Copper Retail"]],
    Priority: "Low", Status: "In progress", Assignee: [sam], "Due date": day(2) }]);
  await rows(requests, done, [{ Name: "Dark mode", Type: "Feature", "Requester email": "ana@northwind.example", Client: [clientIds.Northwind],
    Priority: "Medium", Status: "Done", Assignee: [priya] }]);
  const ro = await options(requests);
  await me("POST", "/public-links", { kind: "form", board_id: requests, label: "Request form", form: {
    title: "Send us a request", description: "Tell us what you need. We reply within two working days.", success: "Thanks! We have your request.",
    group_id: fresh, fields: [{ field_id: rf.Type, required: true }, { field_id: rf["Requester email"], required: true, label: "Your email" },
      { field_id: rf.Details, help: "Steps, links, screenshots: anything that helps." }] } });
  for (const automation of [
    { name: "Acknowledge new requests", trigger: { type: "row_created" },
      actions: [{ type: "set_field", field_id: rf.Status, value: ro.Status["Not started"] },
        { type: "add_comment", body: "Thanks, we have this. We'll triage it soon." }] },
    { name: "Escalate button", trigger: { type: "button_clicked", field_id: rf.Escalate },
      actions: [{ type: "set_field", field_id: rf.Priority, value: ro.Priority.High },
        { type: "move_to_group", group_id: doing }, { type: "add_comment", body: "Escalated by {$actor}." }] },
    { name: "Work started", trigger: { type: "field_changed", field_id: rf.Status, to: ro.Status["In progress"] },
      actions: [{ type: "move_to_group", group_id: doing }] },
    { name: "Weekday overdue reminder", trigger: { type: "schedule", schedule: { mode: "daily", time: "09:00", days: [0, 1, 2, 3, 4], tz: "UTC" } },
      conditions: [{ field_id: rf["Due date"], op: "lt", value: "today" }, { field_id: rf.Status, op: "neq", value: ro.Status.Done }],
      actions: [{ type: "add_comment", body: "{Assignee}, this request is past its due date." }] },
  ]) await me("POST", `/boards/${requests}/automations`, automation);
  await view(requests, "Triage", "kanban", { kanban: { field_id: rf.Type, card_fields: [rf.Priority, rf["Requester email"]] } });

  // Project plan automations: made after its rows, so they don't fire on them
  for (const automation of [
    { name: "Log finished work", trigger: { type: "field_changed", field_id: pf.Status, to: po.Status.Done },
      actions: [{ type: "add_to_notebook", notebook_id: notes, text: "- Done: {Name} ({Owner}, {$today})", link_row: false }] },
    { name: "Ask what's blocking", trigger: { type: "field_changed", field_id: pf.Status, to: po.Status.Blocked },
      actions: [{ type: "add_comment", body: "{Owner}, this is blocked. What do you need?" },
        { type: "create_subitem", values: { Name: "Unblock: find out what's needed" } }] },
  ]) await me("POST", `/boards/${plan}/automations`, automation);

  // ── Content calendar: Calendar and Files views, files and ratings ──
  const content = await board("Content calendar", "pink", ops, "Blog posts, newsletters and social posts, with their artwork.");
  const kf = await columns(content, [["Channel", "single_select", { options: [{ label: "Blog", color: "blue" }, { label: "Newsletter", color: "violet" },
    { label: "Social", color: "cyan" }] }],
  ["Stage", "single_select", { options: [{ label: "Idea", color: "slate" }, { label: "Writing", color: "amber" },
    { label: "Scheduled", color: "blue" }, { label: "Published", color: "green" }] }],
  ["Writer", "people"], ["Publish date", "date"], ["Tags", "multi_select", { options: [
    { label: "Product", color: "blue" }, { label: "Tips", color: "teal" }, { label: "Company", color: "orange" }] }],
  ["Quality", "rating"], ["Artwork", "file"]]);
  const posts = await rows(content, (await groups(content, [["This month", "pink"]]))[0], [
    { Name: "Welcome to our new blog", Channel: "Blog", Stage: "Published", Writer: [priya], "Publish date": day(-6), Tags: ["Company"], Quality: 4 },
    { Name: "Five tips for faster planning", Channel: "Blog", Stage: "Scheduled", Writer: [alex], "Publish date": day(3), Tags: ["Tips"], Quality: 5 },
    { Name: "Monthly newsletter", Channel: "Newsletter", Stage: "Writing", Writer: [priya], "Publish date": day(9), Tags: ["Product", "Company"] },
    { Name: "Launch teaser", Channel: "Social", Stage: "Idea", Writer: [sam], "Publish date": day(16), Tags: ["Product"] },
  ]);
  for (const [post, label, colors] of [[posts[0], "Welcome", ["#4f6bdc", "#9d5ac8"]], [posts[1], "Tips", ["#2f9e8f", "#7fc46b"]]] as [string, string, [string, string]][]) {
    await me.upload(`/rows/${post}/fields/${kf.Artwork}/files`, `${label.toLowerCase()}.png`, await picture([800, 500], colors), "image/png");
  }
  await view(content, "Calendar", "calendar", { calendar: { fields: [kf["Publish date"]], period: "month", details: [kf.Channel] } });
  await view(content, "Artwork", "files", { files: { layout: "gallery", types: ["image"] } });

  // ── Client 360: a pane led by a correlate widget, each client beside its deals and its requests ──
  const accounts: string = (await me("POST", `/workspaces/${ws}/panes`, { name: "Client 360", color: "green", folder_id: sales })).id;
  await me("PUT", `/panes/${accounts}/widgets`, { widgets: [
    { id: "accounts", type: "correlate", title: "Every client, its deals and its requests", x: 0, y: 0, w: 12, h: 9, sources: [
      { board_id: clients, fields: [cf.Name, cf.Industry, cf["Account manager"]], sort: [{ field_id: cf.Name, dir: "asc" }] },
      { board_id: deals, key: df.Client, fields: [df.Name, df.Stage, df.Value, df["Close date"]],
        sort: [{ field_id: df["Close date"], dir: "asc" }] },
      { board_id: requests, key: rf.Client, fields: [rf.Name, rf.Type, rf.Priority] }] },
    { id: "pipeline", type: "summary", title: "Pipeline", x: 0, y: 9, w: 6, h: 4, sources: [
      { board_id: deals, fields: ["$count", df.Stage, df.Value, df["Weighted value"]],
        ops: { [df.Stage]: "distribution", [df.Value]: "sum", [df["Weighted value"]]: "sum" } }] },
    { id: "support", type: "summary", title: "Requests", x: 6, y: 9, w: 6, h: 4, sources: [
      { board_id: requests, fields: ["$count", rf.Type, rf.Priority], ops: { [rf.Type]: "distribution", [rf.Priority]: "distribution" } }] },
  ] });

  // ── Welcome: a tour of the templates ──
  const welcome: string = (await me("POST", `/workspaces/${ws}/notebooks`, { name: "Welcome to Plugboard", folder_id: start, body:
    "# Welcome to Plugboard\n\nThese templates show what Plugboard can do. Change them, copy them, or delete them.\n\n" +
    "## The templates\n\n" +
    `- {{board:${plan}}}: owners, dates and priorities. Open the **Gantt** view for the timeline and dependencies, ` +
    "**Kanban** to drag work between statuses, and **Calendar** for due dates. Expand an item to see its subitems; " +
    "the Checklist and Hours columns roll them up. To start from a preset, open the **+** beside a group's new item field and choose *Design task*.\n" +
    `- {{notebook:${notes}}}: a shared document with links to items, a table and a checklist.\n` +
    `- {{board:${clients}}} and {{board:${deals}}}: two boards linked both ways. Deals look up the client's email; ` +
    "clients add up their pipeline value. Weighted value is a formula.\n" +
    `- {{pane:${accounts}}}: each client on one line, beside its deals and its requests (a correlate widget).\n` +
    `- {{board:${requests}}}: share its public form (Share → Form) to collect requests. Try the **Escalate** button.\n` +
    `- {{board:${content}}}: a Calendar view by publish date and an Artwork gallery of uploaded files.\n\n` +
    "## Automations\n\nOpen **Automations** on a board to see what runs by itself: new requests get a reply, a daily check " +
    "flags overdue requests, closed deals move to their group, and finished project work is logged in the meeting notes.\n\n" +
    "## Next steps\n\n- [ ] Invite your team (Workspace settings → Members)\n- [ ] Make a board of your own, or import a spreadsheet\n" +
    "- [ ] Connect other tools with webhooks or the REST API (Settings → API keys)\n- [ ] Pin the pages you use most\n" })).id;

  // ── Team overview: a pane with every widget type, on two tabs ──
  const pane: string = (await me("POST", `/workspaces/${ws}/panes`, { name: "Team overview", color: "teal", folder_id: start })).id;
  await me("PATCH", `/panes/${pane}`, { tabs: [{ id: "a1b2c3", name: "Work" }, { id: "d4e5f6", name: "Sales" }] });
  await me("PUT", `/panes/${pane}/widgets`, { widgets: [
    { id: "summary", type: "summary", title: "At a glance", tab: "a1b2c3", x: 0, y: 0, w: 12, h: 4, sources: [
      { board_id: plan, fields: ["$count", pf.Status, pf["Time spent"], pf["Due date"]],
        ops: { [pf.Status]: "distribution", [pf["Time spent"]]: "sum", [pf["Due date"]]: "latest" } },
      { board_id: requests, fields: ["$count", rf.Type], ops: { [rf.Type]: "distribution" } }] },
    { id: "gantt", type: "gantt", title: "Timeline", tab: "a1b2c3", x: 0, y: 4, w: 8, h: 10, scale: "week", sources: [
      { board_id: plan, fields: [pf.Timeline], depends: pf["Depends on"], milestone: pf.Milestone, color_by: pf.Status }] },
    { id: "welcome", type: "notebook", tab: "a1b2c3", notebook_id: welcome, x: 8, y: 4, w: 4, h: 10 },
    { id: "calendar", type: "calendar", title: "Due and publishing", tab: "a1b2c3", x: 0, y: 14, w: 8, h: 10, period: "month", sources: [
      { board_id: plan, fields: [pf["Due date"]] }, { board_id: content, fields: [kf["Publish date"]] }] },
    { id: "pages", type: "pages", tab: "a1b2c3", x: 8, y: 14, w: 4, h: 10, hidden_folders: [], tile_size: "small" },
    { id: "combine", type: "combine", title: "All open work", tab: "a1b2c3", x: 0, y: 24, w: 12, h: 8,
      sources: [{ board_id: plan }, { board_id: requests }] },
    { id: "funnel", type: "chart", title: "Pipeline by stage", tab: "d4e5f6", x: 0, y: 0, w: 6, h: 8, chart: "bar",
      sources: [{ board_id: deals, x: df.Stage, y: df.Value, agg: "sum" }] },
    { id: "owners", type: "chart", title: "Deals by owner", tab: "d4e5f6", x: 6, y: 0, w: 6, h: 8, chart: "pie",
      sources: [{ board_id: deals, x: df.Owner, agg: "count" }] },
    { id: "clients", type: "correlate", title: "Clients and their deals", tab: "d4e5f6", x: 0, y: 8, w: 12, h: 8, sources: [
      { board_id: clients, fields: [cf.Name, cf.Industry, cf["Account manager"]] },
      { board_id: deals, key: df.Client, summarize: true, fields: ["$count", df.Value, df["Close date"]],
        ops: { [df.Value]: "sum", [df["Close date"]]: "earliest" } }] },
    { id: "deals", type: "board_view", tab: "d4e5f6", board_id: deals, x: 0, y: 16, w: 12, h: 10 },
  ] });
  return ws;
}

registerJob(JOB, async (ctx, payload) => {
  await make(ctx, String(payload.user_id), [], payload.workspace_id ? String(payload.workspace_id) : undefined);
});
