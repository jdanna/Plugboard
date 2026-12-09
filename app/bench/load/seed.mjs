// Seed the boards "Load 25" … "Load 10000" through the spreadsheet import (POST /workspaces/:id/import), with 21
// imported columns and 2 formula columns. A board of that name that exists is reused, unless `--fresh` is given.
import { readBoardsState, saveBoards } from "./client.mjs";
import { emit, rng } from "./stats.mjs";

export const SIZES = (process.env.SIZES ?? "25,200,1000,5000,10000").split(",").map(Number);

const STATUS = ["Working on it", "Stuck", "Done", "Not started"];
const PRIO = ["Low", "Medium", "High", "Critical"];
const WORDS = "call the client about the contract and send the revised quote before the meeting next week then update the forecast".split(" ");

/** The import's column targets (api/routes/transfer.ts `ImportColumnIn`), in the order of the cells of each row. */
const COLUMNS = [
  { target: "primary", name: "Item" },
  { target: "group" },
  { target: "new", name: "Status", type: "single_select" },
  { target: "new", name: "Priority", type: "single_select" },
  { target: "new", name: "Stage", type: "single_select" },
  { target: "new", name: "Region", type: "single_select" },
  { target: "new", name: "Kind", type: "single_select" },
  ...[1, 2, 3, 4].map((i) => ({ target: "new", name: `Text ${i}`, type: "text" })),
  ...[1, 2, 3, 4, 5].map((i) => ({ target: "new", name: `Score ${i}`, type: "number" })),
  { target: "new", name: "Start", type: "date" },
  { target: "new", name: "Due", type: "date" },
  { target: "new", name: "Done?", type: "checkbox" },
  { target: "new", name: "Notes", type: "long_text" },
  { target: "new", name: "Email", type: "email" },
  { target: "new", name: "Link", type: "url" },
];

const FORMULAS = [["Total", "{Score 1} + {Score 2} * 2"], ["Label", 'CONCAT({Status}, " / ", {Priority})']];

/** `n` rows of cells; the same `seed` gives the same rows. About one group per 125 rows, at least 3. */
function rows(n, seed) {
  const r = rng(seed);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const words = (k) => Array.from({ length: k }, () => pick(WORDS)).join(" ");
  const groups = Math.max(3, Math.round(n / 125));
  const day = (d) => new Date(Date.UTC(2026, 0, 1) + d * 86400000).toISOString().slice(0, 10);
  return Array.from({ length: n }, (_, i) => [
    `Item ${i + 1} ${words(2)}`, `Group ${1 + (i % groups)}`, pick(STATUS), pick(PRIO), pick(["Lead", "Qualified", "Won", "Lost"]),
    pick(["North", "South", "East", "West"]), pick(["A", "B", "C"]), words(3), words(4), words(2), words(5),
    Math.floor(r() * 1000), Math.floor(r() * 100), Math.round(r() * 10000) / 100, Math.floor(r() * 50), Math.floor(r() * 7),
    day(Math.floor(r() * 300)), day(Math.floor(r() * 300) + 30), r() < 0.5, words(12), `p${i}@example.com`, `https://example.com/${i}`,
  ]);
}

export async function seed(api, { fresh = false, sizes = SIZES } = {}) {
  const me = (await api("GET", "/me")).json();
  const ws = me.workspaces?.[0]?.id;
  if (!ws) throw new Error(`the first account has no workspace: ${JSON.stringify(me).slice(0, 300)}`);
  const existing = (await api("GET", `/workspaces/${ws}/boards`)).json();
  const old = readBoardsState();
  const boards = old?.workspace === ws ? old.boards : {};
  for (const n of sizes) {
    const t0 = performance.now();
    let found = existing.filter((b) => b.name === `Load ${n}`);
    if (fresh) {
      for (const b of found) await api("DELETE", `/boards/${b.id}`);
      found = [];
    }
    let boardId = found[0]?.id;
    const reused = Boolean(boardId);
    if (!boardId) {
      const out = (await api("POST", `/workspaces/${ws}/import`, { board: { name: `Load ${n}` }, columns: COLUMNS, rows: rows(n, n) })).json();
      boardId = out.board_id;
      if (out.problem_count) emit({ name: "seed-problems", size: n, problems: out.problems });
    }
    const fields = (await api("GET", `/boards/${boardId}`)).json().fields.map((f) => f.name);
    for (const [name, expression] of FORMULAS) {
      if (!fields.includes(name)) await api("POST", `/boards/${boardId}/fields`, { name, type: "formula", config: { expression } });
    }
    const { ids, total } = (await api("POST", `/boards/${boardId}/rows/order`, {})).json();
    boards[n] = { id: boardId, rowIds: ids.slice(0, 500), count: total };
    emit({ name: "seed", size: n, board_id: boardId, rows: total, reused, ms: Math.round(performance.now() - t0) });
  }
  saveBoards({ workspace: ws, boards });
}
