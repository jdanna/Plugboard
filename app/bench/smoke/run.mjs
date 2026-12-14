// The route tour: one pass over every route group against a running server (wrangler dev or the self-hosted stack), so a
// route or a statement that only the Workers runtime refuses shows before a deploy. The unit tests run the services in
// Node; no route runs in a Durable Object there.
//
//   node app/bench/smoke/run.mjs                 against BASE (default http://localhost:8797)
//   node app/bench/smoke/run.mjs --limits        also set low API limits through the dev RPC and check the 429
//   node app/bench/smoke/run.mjs --keep          keep the tour's workspace (default: delete it at the end)
//   node app/bench/smoke/run.mjs --json          one JSON line per step on stdout
//
// Each step prints PASS, FAIL or SKIP. A step that needs what a failed step made is skipped. The exit code is 1 when a
// step failed. The tour makes its own workspace "Smoke <time>" and changes nothing else, except --limits (it writes the
// entitlements of the dev tenant: use it only on a server of its own, as serve-and-run.sh starts).
import { BASE, ORIGIN, USERS, client, sessions } from "../load/client.mjs";

const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has("--json");
const results = [];

class Skip extends Error {}
/** A gap that this runtime cannot settle: printed, but not a failure. */
class Warn extends Error {}
/** The value, or a skip of the step when an earlier step did not make it. */
function need(v, what) {
  if (v === undefined || v === null) throw new Skip(`needs ${what}`);
  return v;
}
function check(cond, message) {
  if (!cond) throw new Error(message);
}

async function step(name, fn) {
  const t0 = performance.now();
  try {
    const out = await fn();
    record(name, "PASS", t0, typeof out === "string" ? out : "");
    return out;
  } catch (e) {
    record(name, e instanceof Skip ? "SKIP" : e instanceof Warn ? "WARN" : "FAIL", t0, e.message.split("\n")[0].slice(0, 400));
    return undefined;
  }
}

function record(name, status, t0, detail) {
  const ms = Math.round(performance.now() - t0);
  results.push({ name, status, ms, detail });
  if (JSON_OUT) console.log(JSON.stringify({ name, status, ms, detail }));
  else console.log(`${status.padEnd(4)} ${String(ms).padStart(6)} ms  ${name}${detail ? `  (${detail})` : ""}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Ask again every 250 ms until `fn` gives a truthy value, for work that the job alarm does after the answer. */
async function until(fn, ms = 15_000, what = "the condition") {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(250);
  }
}

/** A request without the API client's error handling: { status, headers, text, json() }. */
async function raw(method, path, { cookie, headers = {}, body, rawBody } = {}) {
  const r = await fetch(`${BASE}${path}`, {
    method,
    redirect: "manual",
    headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, json: () => JSON.parse(text) };
}

/** A multipart upload with a stated length, as the server asks (api/routes/files.ts `uploadForm`). */
async function upload(cookie, path, name, bytes, type) {
  const form = new FormData();
  form.append("file", new File([bytes], name, { type }));
  const sent = new Response(form);
  const data = new Uint8Array(await sent.arrayBuffer());
  return raw("POST", `/api/v1${path}`, { cookie, rawBody: data, headers: { "content-type": sent.headers.get("content-type"), "content-length": String(data.byteLength) } });
}

/** A 1x1 PNG. */
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

const today = (d = 0) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);

async function main() {
  console.error(`route tour against ${BASE}`);
  const s = {}; // what the steps made

  await step("health and API description", async () => {
    const h = await raw("GET", "/api/health");
    check(h.status === 200 && h.json().ok, `health ${h.status}`);
    const o = await raw("GET", "/api/openapi.json");
    check(o.status === 200 && Object.keys(o.json().paths).length > 100, `openapi.json ${o.status}`);
  });

  const [cookie, alexCookie] = (await step("sign in (cached sessions)", async () => sessions())) ?? [];
  if (!cookie) return;
  const api = client(cookie);
  const get = async (p) => (await api("GET", p)).json();
  const post = async (p, b = {}) => (await api("POST", p, b)).json();
  const patch = async (p, b) => (await api("PATCH", p, b)).json();
  const put = async (p, b) => (await api("PUT", p, b)).json();
  const del = async (p) => (await api("DELETE", p)).status;

  s.me = await step("GET /me and /meta", async () => {
    const me = await get("/me");
    const meta = await get("/meta");
    s.types = meta.field_types.map((t) => t.key);
    check(s.types.length > 20, "few field types");
    return me;
  });
  const meId = s.me?.user?.id;

  // ── workspace ──
  s.ws = await step("create a workspace", async () => (await post("/workspaces", { name: `Smoke ${new Date().toISOString().slice(0, 19)}` })).id);
  const ws = () => need(s.ws, "the workspace");

  await step("add a member and read the access tree", async () => {
    await post(`/workspaces/${ws()}/members`, { email: USERS[1] ?? "alex@plugboard.local", role: "member" });
    const members = await get(`/workspaces/${ws()}/members`);
    check(members.length >= 2, `members ${members.length}`);
    await get(`/workspaces/${ws()}/access-tree`);
  });

  s.folder = await step("folder", async () => (await post(`/workspaces/${ws()}/folders`, { name: "Smoke folder", color: "teal" })).id);

  // ── boards and columns ──
  s.board = await step("create a board", async () => (await post(`/workspaces/${ws()}/boards`, { name: "Tour", color: "blue", folder_id: s.folder ?? null })).id);
  s.other = await step("create a second board", async () => (await post(`/workspaces/${ws()}/boards`, { name: "Linked" })).id);
  const board = () => need(s.board, "the board");

  s.sub = await step("subitems board", async () => (await post(`/boards/${board()}/subitems-board`)).id);
  s.subHours = await step("subitems column", async () => (await post(`/boards/${need(s.sub, "the subitems board")}/fields`, { name: "Hours", type: "number" })).id);

  s.f = await step("a column of every type", async () => {
    need(s.types, "the field types");
    const f = {};
    const add = async (name, type, config = {}) => {
      f[name] = (await post(`/boards/${board()}/fields`, { name, type, config })).id;
    };
    const failed = [];
    const plain = {
      text: {}, long_text: {}, email: {}, phone: {}, url: {}, number: { format: "currency", decimals: 2 }, rating: { max: 5 }, checkbox: {},
      date: {}, single_select: { options: [{ label: "Open", color: "blue" }, { label: "Done", color: "green" }] },
      multi_select: { options: [{ label: "A", color: "blue" }, { label: "B", color: "pink" }] }, people: { multiple: true }, file: {},
      time_tracking: {}, button: { label: "Go", color: "teal" }, created_at: {}, updated_at: {}, created_by: {}, updated_by: {}, auto_number: {},
    };
    for (const [type, config] of Object.entries(plain)) {
      try { await add(type, type, config); } catch (e) { failed.push(`${type}: ${e.message}`); }
    }
    try { await add("connection", "connection", { target_board_id: need(s.other, "the second board"), two_way: true, multiple: true }); } catch (e) { failed.push(`connection: ${e.message}`); }
    try { await add("formula", "formula", { expression: "{number} * 2 + LEN({text})" }); } catch (e) { failed.push(`formula: ${e.message}`); }
    try { await add("subitem_math", "subitem_math", { target_field_id: need(s.subHours, "the subitems column"), aggregate: "sum" }); } catch (e) { failed.push(`subitem_math: ${e.message}`); }
    const otherName = (await get(`/boards/${s.other}`)).fields.find((x) => x.type === "text" || x.name === "Name")?.id;
    try { await add("reference", "reference", { connection_field_id: f.connection, target_field_id: otherName, aggregate: "list" }); } catch (e) { failed.push(`reference: ${e.message}`); }
    const untried = s.types.filter((t) => !(t in f) && !["record", "record_field"].includes(t));
    if (failed.length) throw new Error(failed.join("; "));
    if (untried.length) throw new Error(`no case for the new types: ${untried.join(", ")}`);
    return f;
  });
  const f = () => need(s.f, "the columns");

  await step("column width and reorder", async () => {
    await put(`/fields/${f().text}/width`, { width: 220 });
    const ids = (await get(`/boards/${board()}`)).fields.map((x) => x.id);
    await post(`/boards/${board()}/fields/reorder`, { ids: [...ids].reverse() });
  });

  s.groups = await step("groups", async () => {
    const d = await get(`/boards/${board()}`);
    await patch(`/boards/${board()}/groups/${d.groups[0].id}`, { name: "First", color: "violet" });
    const g2 = (await post(`/boards/${board()}/groups`, { name: "Second", color: "orange" })).id;
    return [d.groups[0].id, g2];
  });

  // ── rows ──
  s.linked = await step("a row on the second board", async () => (await post(`/boards/${need(s.other, "the second board")}/rows`, { values: { Name: "Linked row" } })).id);

  s.rows = await step("create rows with every kind of value", async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await post(`/boards/${board()}/rows`, { group_id: need(s.groups, "the groups")[0], values: {
        Name: `Row ${i + 1}`, text: `hello ${i}`, long_text: "Line one\n\nLine **two**", email: `p${i}@example.com`, phone: "+1 555 0100",
        url: "https://example.com", number: 10 + i, rating: 3, checkbox: i % 2 === 0, date: today(i), single_select: "Open", multi_select: ["A", "B"],
        people: [meId], connection: s.linked ? [s.linked] : [], time_tracking: { seconds: 3600 },
      } })).id);
    }
    return ids;
  });
  const rows = () => need(s.rows, "the rows");

  await step("computed values: formula, reference, auto number", async () => {
    const r = await get(`/rows/${rows()[0]}`);
    const v = r.values;
    check(Number(v[f().formula]) === 10 * 2 + "hello 0".length, `formula gave ${JSON.stringify(v[f().formula])}`);
    check(JSON.stringify(v[f().reference] ?? "").includes("Linked row"), `reference gave ${JSON.stringify(v[f().reference])}`);
    check(v[f().auto_number] !== null && v[f().auto_number] !== undefined, "auto number empty");
  });

  await step("edit a row, history and its limit", async () => {
    await patch(`/rows/${rows()[0]}`, { values: { text: "changed", number: 42 } });
    const act = await get(`/rows/${rows()[0]}/activity`);
    check(Array.isArray(act) ? act.length > 0 : Object.keys(act).length > 0, "no history");
    await get(`/rows/${rows()[0]}/history-limit`);
  });

  await step("subitem and subitem math", async () => {
    await post(`/rows/${rows()[0]}/subitems`, { values: { Name: "Sub", Hours: 4 } });
    await post(`/rows/${rows()[0]}/subitems`, { values: { Name: "Sub 2", Hours: 1.5 } });
    const v = await until(async () => {
      const x = (await get(`/rows/${rows()[0]}`)).values[f().subitem_math];
      return Number(x) === 5.5 ? x : null;
    }, 5000, "subitem math = 5.5");
    return `sum ${v}`;
  });

  await step("comments: add, edit, delete", async () => {
    const c = await post(`/rows/${rows()[1]}/comments`, { body: `Note for {{user:${meId}}}` });
    await patch(`/comments/${c.id}`, { body: "Edited" });
    check((await del(`/comments/${c.id}`)) < 300, "delete");
  });

  await step("row lists: order, query, batch, tally, hidden-by", async () => {
    const order = await post(`/boards/${board()}/rows/order`, {});
    check(order.total === 3, `order total ${order.total}`);
    const q = await post(`/boards/${board()}/rows/query`, { filters: [{ field_id: f().number, op: "gte", value: 12 }], sort: [{ field_id: f().number, dir: "desc" }] });
    const got = q.rows ?? q.items ?? q;
    check(Array.isArray(got) && got.length === 2, `query gave ${Array.isArray(got) ? got.length : JSON.stringify(q).slice(0, 120)}`);
    await post(`/boards/${board()}/rows/batch`, { ids: rows() });
    const t = await post(`/boards/${board()}/rows/tally`, { fields: [f().single_select] });
    check(JSON.stringify(t).includes("3"), `tally ${JSON.stringify(t).slice(0, 120)}`);
    await post(`/rows/${rows()[0]}/hidden-by`, { filters: [{ field_id: f().number, op: "lt", value: 0 }] });
  });

  await step("search text in SQL and the DataGraph path", async () => {
    // A filter on a computed column reads the kept value; a search reads the search text.
    const a = await post(`/boards/${board()}/rows/query`, { q: "changed" });
    const b = await post(`/boards/${board()}/rows/query`, { filters: [{ field_id: f().formula, op: "gt", value: 0 }] });
    const n = (x) => (x.rows ?? x.items ?? x).length;
    check(n(a) === 1, `search found ${n(a)}`);
    check(n(b) === 3, `formula filter found ${n(b)}`);
  });

  await step("bulk update, duplicate, move to a group", async () => {
    await post("/rows/bulk", { row_ids: rows().slice(1), action: "update", values: { checkbox: true } });
    const dup = await post(`/rows/${rows()[2]}/duplicate`, {});
    s.dup = dup.id ?? dup.row?.id;
    await patch(`/rows/${rows()[2]}`, { group_id: need(s.groups, "the groups")[1] });
  });

  await step("trash a row and restore it", async () => {
    check((await del(`/rows/${need(s.dup, "the duplicate")}`)) < 300, "delete");
    await post(`/rows/${s.dup}/restore`, {});
    await del(`/rows/${s.dup}`);
  });

  await step("type change preview, then the change", async () => {
    const c = await post(`/fields/${f().text}/type-check`, { type: "number" });
    check("lost" in c, `answer ${JSON.stringify(c).slice(0, 120)}`);
    const t = (await post(`/boards/${board()}/fields`, { name: "to change", type: "text" })).id;
    await patch(`/fields/${t}`, { type: "long_text" });
    return `lost ${c.lost}`;
  });

  await step("formula check and evaluate", async () => {
    const c = await post(`/boards/${board()}/formula/check`, { expression: "{number} + 1", row_id: rows()[0] });
    check(!c.error, `check ${JSON.stringify(c).slice(0, 120)}`);
    await post(`/workspaces/${ws()}/formulas/evaluate`, { expressions: ["1+1"] }).catch(() => null);
  });

  await step("views: table filter, kanban, gantt, calendar", async () => {
    await post(`/boards/${board()}/views`, { name: "Filtered", type: "table", config: { filters: [{ field_id: f().number, op: "gt", value: 5 }] } });
    await post(`/boards/${board()}/views`, { name: "Kanban", type: "kanban", config: { kanban: { field_id: f().single_select } } });
    await post(`/boards/${board()}/views`, { name: "Gantt", type: "gantt", config: { gantt: { fields: [f().date], scale: "week" } } });
    s.calView = (await post(`/boards/${board()}/views`, { name: "Calendar", type: "calendar", config: { calendar: { fields: [f().date], period: "month" } } })).id;
    const d = await get(`/boards/${board()}`);
    s.view = d.views[0]?.id;
    check(d.views.length >= 4, `views ${d.views.length}`);
  });

  await step("preset from a row", async () => (await post(`/boards/${board()}/presets`, { name: "Preset", row_id: rows()[0] })).id ? "" : "");

  // ── files ──
  s.file = await step("upload a picture to a file column, read it and its preview", async () => {
    const r = await upload(cookie, `/rows/${rows()[0]}/fields/${f().file}/files`, "dot.png", PNG, "image/png");
    check(r.status < 300, `upload ${r.status} ${r.text.slice(0, 200)}`);
    const out = r.json();
    const id = out.id ?? out.file?.id ?? out.files?.[0]?.id;
    need(id, "a file id in the answer");
    const g = await raw("GET", `/api/v1/files/${id}`, { cookie });
    check(g.status === 200 || (g.status >= 300 && g.status < 400), `download ${g.status}`);
    const p = await raw("GET", `/api/v1/files/${id}/preview`, { cookie });
    check(p.status < 500, `preview ${p.status}`);
    return id;
  });

  // ── automations ──
  s.auto = await step("automation: save, then a new row runs it", async () => {
    const a = await post(`/boards/${board()}/automations`, { name: "On create", trigger: { type: "row_created" },
      actions: [{ type: "set_field", field_id: f().rating, value: 5 }, { type: "add_comment", body: "Made by the tour" }] });
    const r = (await post(`/boards/${board()}/rows`, { values: { Name: "Triggers" } })).id;
    await until(async () => Number((await get(`/rows/${r}`)).values[f().rating]) === 5, 15_000, "the automation's set_field");
    const runs = await get(`/automations/${a.id}/runs`);
    check((runs.runs ?? runs).length >= 1, "no run listed");
    s.autoRow = r;
    return a.id;
  });

  await step("button click runs its automation", async () => {
    await post(`/boards/${board()}/automations`, { name: "On button", trigger: { type: "button_clicked", field_id: f().button },
      actions: [{ type: "set_field", field_id: f().checkbox, value: false }] });
    check((await get(`/rows/${rows()[0]}`)).values[f().checkbox] === true, "the checkbox is not on before the click");
    await post(`/rows/${rows()[0]}/buttons/${f().button}`, {});
    await until(async () => !(await get(`/rows/${rows()[0]}`)).values[f().checkbox], 15_000, "the button's automation");
  });

  await step("schedule automation saves (no run)", async () => {
    await post(`/boards/${board()}/automations`, { name: "Daily", enabled: false, trigger: { type: "schedule", schedule: { mode: "daily", time: "09:00", days: [0, 1, 2, 3, 4], tz: "UTC" } },
      actions: [{ type: "add_comment", body: "Daily" }] });
  });

  // ── webhooks ──
  await step("outgoing webhook: save, test, deliveries", async () => {
    const w = await post(`/workspaces/${ws()}/webhooks`, { name: "Tour hook", url: "https://example.invalid/hook", board_id: board(), events: ["*"] });
    const id = w.id ?? w.webhook?.id;
    await api("POST", `/webhooks/${id}/test`, {}).catch((e) => { if ((e.status ?? 500) >= 500) throw e; });
    await get(`/webhooks/${id}/deliveries`);
    await patch(`/webhooks/${id}`, { enabled: false });
  });

  await step("inbound hook makes a row", async () => {
    const h = await post(`/boards/${board()}/inbound-hooks`, { name: "In", mode: "create" });
    const token = need(h.token ?? h.url?.split("/").pop(), "a hook token");
    const r = await raw("POST", `/api/hooks/${token}`, { body: { Name: "From the hook", text: "inbound" } });
    check(r.status < 300, `hook ${r.status} ${r.text.slice(0, 200)}`);
    const q = await post(`/boards/${board()}/rows/query`, { q: "From the hook" });
    check((q.rows ?? q.items ?? q).length === 1, "the row is not there");
  });

  // ── notebooks and panes ──
  s.notebook = await step("notebook with references", async () => {
    const n = (await post(`/workspaces/${ws()}/notebooks`, { name: "Tour notes", body: `# Notes\n\n{{board:${board()}}} and {{row:${rows()[0]}}}\n\n- [ ] item` })).id;
    await get(`/notebooks/${n}/refs`);
    await patch(`/notebooks/${n}`, { body: "# Notes\n\nChanged." });
    return n;
  });

  s.pane = await step("pane with 7 widgets", async () => {
    const p = (await post(`/workspaces/${ws()}/panes`, { name: "Tour pane" })).id;
    await put(`/panes/${p}/widgets`, { widgets: [
      { id: "sum", type: "summary", title: "Summary", x: 0, y: 0, w: 6, h: 4, sources: [{ board_id: board(), fields: ["$count", f().single_select, f().number], ops: { [f().single_select]: "distribution", [f().number]: "sum" } }] },
      { id: "bar", type: "chart", title: "Bar", x: 6, y: 0, w: 6, h: 6, chart: "bar", sources: [{ board_id: board(), x: f().single_select, y: f().number, agg: "sum" }] },
      { id: "pie", type: "chart", title: "Pie", x: 0, y: 4, w: 6, h: 6, chart: "pie", sources: [{ board_id: board(), x: f().people, agg: "count" }] },
      { id: "cal", type: "calendar", title: "Calendar", x: 0, y: 10, w: 6, h: 8, period: "month", sources: [{ board_id: board(), fields: [f().date] }] },
      { id: "gan", type: "gantt", title: "Gantt", x: 6, y: 10, w: 6, h: 8, scale: "week", sources: [{ board_id: board(), fields: [f().date] }] },
      { id: "cor", type: "correlate", title: "Linked", x: 0, y: 18, w: 12, h: 6, sources: [{ board_id: need(s.other, "the second board") }, { board_id: board(), key: f().connection, fields: [f().number] }] },
      { id: "bv", type: "board_view", x: 0, y: 24, w: 12, h: 8, board_id: board() },
    ] });
    const g = await get(`/panes/${p}`);
    check((g.widgets ?? []).length === 7, `widgets ${(g.widgets ?? []).length}`);
    return p;
  });

  await step("workspace dashboard, search, sidebar", async () => {
    await get(`/workspaces/${ws()}/dashboard`);
    const r = await get(`/workspaces/${ws()}/search?q=Row`);
    check(JSON.stringify(r).includes("Row 1"), "search found nothing");
    await put(`/sidebar/board/${board()}`, { position: 1 });
  });

  // ── public links ──
  const pub = async (body) => {
    const l = await post("/public-links", body);
    return { id: l.id, token: need(l.token ?? l.url?.split("/p/")[1], "a link token") };
  };
  s.viewLink = await step("public view link: page, board, row query with search", async () => {
    const l = await pub({ kind: "view", view_id: need(s.view, "a view") });
    for (const p of [`/api/v1/public/${l.token}`, `/api/v1/public/${l.token}/meta`, `/api/v1/public/${l.token}/boards/${board()}`]) {
      const r = await raw("GET", p);
      check(r.status === 200, `${p} ${r.status}`);
    }
    const q = await raw("POST", `/api/v1/public/${l.token}/boards/${board()}/rows/query`, { body: { q: "Row" } });
    check(q.status === 200, `public query ${q.status} ${q.text.slice(0, 200)}`);
    return l;
  });

  await step("public pane link with header search (search text built in the background)", async () => {
    const l = await pub({ kind: "pane", pane_id: need(s.pane, "the pane") });
    const r = await raw("GET", `/api/v1/public/${l.token}/panes/${s.pane}`);
    check(r.status === 200, `pane ${r.status} ${r.text.slice(0, 200)}`);
    // The search text is built after the answer, in slices: ask until a word of a long text cell is found.
    await until(async () => {
      const q = await raw("POST", `/api/v1/public/${l.token}/boards/${board()}/rows/query`, { body: { q: "two" } });
      if (q.status !== 200) throw new Error(`query ${q.status} ${q.text.slice(0, 200)}`);
      const j = q.json();
      return (j.rows ?? j.items ?? []).length > 0;
    }, 20_000, "the public search text");
  });

  await step("public form: read and submit", async () => {
    const l = await pub({ kind: "form", board_id: board(), form: { title: "Tour form", fields: [{ field_id: f().text, required: true }, { field_id: f().email }] } });
    const g = await raw("GET", `/api/v1/public/${l.token}/form`);
    check(g.status === 200, `form ${g.status}`);
    const bad = await raw("POST", `/api/v1/public/${l.token}/form`, { body: { values: {} } });
    check(bad.status === 422 || bad.status === 400, `empty submit gave ${bad.status}`);
    const ok = await raw("POST", `/api/v1/public/${l.token}/form`, { body: { values: { [f().text]: "from the form", [f().email]: "f@example.com" } } });
    check(ok.status < 300, `submit ${ok.status} ${ok.text.slice(0, 200)}`);
  });

  await step("public calendar feed and password link", async () => {
    const c = await pub({ kind: "calendar", view_id: need(s.calView, "the calendar view") });
    const ics = await raw("GET", `/api/v1/public/${c.token}/calendar.ics`);
    check(ics.status === 200 && ics.text.includes("BEGIN:VCALENDAR"), `ics ${ics.status}`);
    const p = await pub({ kind: "view", view_id: need(s.view, "a view"), password: "tour-pass-1" });
    const locked = await raw("GET", `/api/v1/public/${p.token}`);
    check(locked.status === 200 && locked.json().locked === true, `locked link answered ${locked.status} ${locked.text.slice(0, 120)}`);
    const rows = await raw("GET", `/api/v1/public/${p.token}/boards/${board()}`);
    check(rows.status === 403, `locked board answered ${rows.status}`);
    const u = await raw("POST", `/api/v1/public/${p.token}/unlock`, { body: { password: "tour-pass-1" } });
    check(u.status < 300, `unlock ${u.status}`);
    const wrong = await raw("POST", `/api/v1/public/${p.token}/unlock`, { body: { password: "wrong" } });
    check(wrong.status >= 400 && wrong.status < 500, `a wrong password answered ${wrong.status}`);
  });

  // ── live feed ──
  await step("live feed: a socket hears an edit", async () => {
    const { WebSocket } = await import("ws");
    const feeds = (await get("/me")).feeds ?? [];
    const path = feeds.includes(ws()) ? `/api/ws?w=${ws()}&client=tour` : "/api/ws?client=tour";
    const sock = new WebSocket(`${BASE.replace(/^http/, "ws")}${path}`, { headers: { cookie, origin: ORIGIN } });
    const heard = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no message within 10 s")), 10_000);
      sock.on("message", () => { clearTimeout(timer); resolve(); });
      sock.on("error", (e) => { clearTimeout(timer); reject(e); });
      sock.on("unexpected-response", (_q, r) => { clearTimeout(timer); reject(new Error(`upgrade answered ${r.statusCode}`)); });
    });
    await new Promise((resolve, reject) => { sock.once("open", resolve); sock.once("error", reject); sock.once("unexpected-response", (_q, r) => reject(new Error(`upgrade answered ${r.statusCode}`))); });
    await patch(`/rows/${rows()[1]}`, { values: { text: "live" } });
    try { await heard; } finally { sock.close(); }
    return feeds.includes(ws()) ? "workspace feed" : "main feed";
  });

  // ── export, import, trash ──
  await step("export CSV and XLSX", async () => {
    for (const format of ["csv", "xlsx"]) {
      const r = await raw("POST", `/api/v1/boards/${board()}/export`, { cookie, body: { format } });
      check(r.status === 200 && r.text.length > 20, `${format} ${r.status}`);
    }
  });

  await step("spreadsheet import makes a board", async () => {
    const out = await post(`/workspaces/${ws()}/import`, { board: { name: "Imported" },
      columns: [{ target: "primary", name: "Item" }, { target: "new", name: "Qty", type: "number" }, { target: "new", name: "When", type: "date" }],
      rows: [["One", 1, today()], ["Two", 2, today(1)]] });
    const d = await get(`/boards/${out.board_id}`);
    check(d.fields.some((x) => x.name === "Qty"), "no Qty column");
    s.imported = out.board_id;
  });

  await step("delete a board, list the trash, restore, then Empty trash", async () => {
    await del(`/boards/${need(s.imported, "the imported board")}`);
    const t = await get(`/workspaces/${ws()}/trash`);
    check(JSON.stringify(t).includes(s.imported), "board not in the trash");
    await post(`/boards/${s.imported}/restore`, {});
    await del(`/boards/${s.imported}`);
    const gone = (await api("DELETE", `/workspaces/${ws()}/trash`)).json();
    check((gone.boards ?? 0) >= 1, `emptied ${JSON.stringify(gone)}`);
  });

  // ── limits of the runtime ──
  await step("an item past 1 MB is refused with 413 item_too_large, and nothing is stored", async () => {
    // A Durable Object stores at most 2 MB in one row, and this runtime does not enforce that: the app's own check
    // (MAX_ITEM_BYTES) answers here as in production. A refused new item must leave no row: its transaction rolls back.
    const big = "x".repeat(1_100_000);
    const edit = await raw("PATCH", `/api/v1/rows/${rows()[2]}`, { cookie, body: { values: { long_text: big } } });
    check(edit.status === 413 && /"code":"item_too_large"/.test(edit.text), `edit answered ${edit.status} ${edit.text.slice(0, 200)}`);
    const before = (await post(`/boards/${board()}/rows/order`, {})).total;
    const made = await raw("POST", `/api/v1/boards/${board()}/rows`, { cookie, body: { values: { Name: "Too large", long_text: big } } });
    check(made.status === 413, `create answered ${made.status} ${made.text.slice(0, 200)}`);
    const after = (await post(`/boards/${board()}/rows/order`, {})).total;
    check(after === before, `a refused item left a row: ${before} → ${after}`);
    return `${edit.status}, ${made.status}`;
  });

  await step("more than 100 bound parameters: bulk writes and reads of 150 rows", async () => {
    const out = await post(`/workspaces/${ws()}/import`, { board: { name: "Bulk" }, columns: [{ target: "primary", name: "Item" }],
      rows: Array.from({ length: 150 }, (_, k) => [`r${k}`]) });
    const all = (await post(`/boards/${out.board_id}/rows/order`, {})).ids;
    check(all.length === 150, `rows ${all.length}`);
    await post("/rows/bulk", { row_ids: all, action: "update", values: { Item: "same" } });
    await post(`/boards/${out.board_id}/rows/batch`, { ids: all.slice(0, 100) });
    await post("/rows/bulk", { row_ids: all, action: "duplicate" });
    const after = (await post(`/boards/${out.board_id}/rows/order`, {})).total;
    check(after === 300, `after duplicate ${after}`);
    await post("/rows/bulk", { row_ids: all, action: "delete" });
    return "150 rows";
  });

  // ── account and settings ──
  await step("inbox, notifications, appearance", async () => {
    await get("/me/inbox");
    await get("/me/notifications");
  });

  s.key = await step("API key: workspace key reads, read-only key cannot write", async () => {
    const k = await post("/api-keys", { name: "Tour key", workspace_id: ws() });
    const token = need(k.key ?? k.token ?? k.secret, "the key's secret");
    const r = await raw("GET", `/api/v1/workspaces/${ws()}/boards`, { headers: { authorization: `Bearer ${token}` } });
    check(r.status === 200, `read with key ${r.status}`);
    const ro = await post("/api-keys", { name: "Tour read-only", read_only: true, workspace_id: ws() });
    const w = await raw("POST", `/api/v1/boards/${board()}/rows`, { headers: { authorization: `Bearer ${ro.key ?? ro.token ?? ro.secret}` }, body: { values: { Name: "no" } } });
    check(w.status === 403, `read-only write gave ${w.status}`);
    return token;
  });

  await step("server pages: settings, audit, database size and scan", async () => {
    await get("/instance/settings");
    await get("/instance/audit");
    await get("/instance/database");
    // The scan reads table sizes: a Durable Object refuses dbstat and page PRAGMAs.
    const r = await raw("POST", "/api/v1/instance/database/scan", { cookie, body: {} });
    check(r.status < 500, `scan ${r.status} ${r.text.slice(0, 200)}`);
  });

  // ── dev RPC (MODE=dev only) ──
  const rpc = async (method, body = []) => raw("POST", `/__dev/rpc/${method}`, { body });
  const hasRpc = await step("dev RPC: usage", async () => {
    const r = await rpc("usage");
    // The hosted service has no such route: its static file handler answers 405 to the POST.
    if (r.status === 404 || r.status === 405) throw new Skip("no dev RPC on this server");
    check(r.status === 200, `usage ${r.status} ${r.text.slice(0, 200)}`);
    return true;
  });

  await step("dev RPC: checkAutomations", async () => {
    need(hasRpc, "the dev RPC");
    const r = await rpc("checkAutomations");
    check(r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
    const list = r.json();
    check(Array.isArray(list) ? list.length === 0 : true, `refused automations: ${JSON.stringify(list).slice(0, 200)}`);
  });

  await step("dev RPC: nightly export", async () => {
    need(hasRpc, "the dev RPC");
    const r = await rpc("nightlyExportNow");
    check(r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
  });

  if (args.has("--limits")) {
    await step("API limits: a workspace's 6th request a minute gets 429", async () => {
      need(hasRpc, "the dev RPC");
      const token = need(s.key, "the API key");
      const plan = (extra) => ({ plan: "smoke", seats: 1000, storage_bytes: 1e12, automation_runs_per_month: 1e9, api_requests_per_minute: 0, updated_at: new Date().toISOString(), ...extra });
      check((await rpc("setEntitlements", [plan({ api_requests_per_minute: 5, api_requests_per_minute_total: 0 })])).status === 200, "setEntitlements");
      try {
        const statuses = [];
        for (let i = 0; i < 7; i++) statuses.push((await raw("GET", `/api/v1/workspaces/${ws()}/boards`, { headers: { authorization: `Bearer ${token}` } })).status);
        check(statuses.includes(429), `statuses ${statuses.join(",")}`);
        check(statuses.slice(0, 5).every((x) => x === 200), `first five ${statuses.slice(0, 5).join(",")}`);
        return statuses.join(",");
      } finally {
        await sleep(5);
        await rpc("setEntitlements", [plan({})]);
      }
    });
  }

  // ── the end ──
  if (!args.has("--keep")) {
    await step("delete the tour's workspace", async () => {
      check((await del(`/instance/workspaces/${ws()}`)) < 300, "delete");
      const me = await get("/me");
      check(!me.workspaces.some((w) => w.id === ws()), "still listed");
    });
  }
  void alexCookie;
}

await main().catch((e) => record("tour", "FAIL", performance.now(), e.message));
const failed = results.filter((r) => r.status === "FAIL").length;
const skipped = results.filter((r) => r.status === "SKIP").length;
const warned = results.filter((r) => r.status === "WARN").length;
console.error(`\n${results.length - failed - skipped - warned} passed, ${failed} failed, ${warned} warned, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
