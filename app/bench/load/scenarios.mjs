// The load scenarios. Each one prints one JSON line per result (stats.mjs `emit`).
import WebSocket from "ws";
import { BASE, ORIGIN } from "./client.mjs";
import { cpuWindow, windowOf } from "./cpu.mjs";
import { emit, pct, rng, summarize } from "./stats.mjs";

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/** `env`: {apis, cookies, boards, server (cpu.mjs findServer, or null without --cpu)}. */
export function scenarios({ apis, cookies, boards, server }) {
  const r = rng(42);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const board = (n) => {
    const b = boards[String(n)];
    if (!b) throw new Error(`no seeded board of ${n} items: run \`run.mjs seed\` (SIZES=${n})`);
    return b;
  };
  /** A new value of the "Text 1" column. */
  const editValues = (n = 200) => ({ [board(n).textField]: `Edited ${Math.floor(r() * 1e9)}` });
  const startCpu = (seconds) => (server ? cpuWindow(server, ...windowOf(seconds)) : null);

  const tasks = {
    /** The session check of every page. */
    me: (api) => api("GET", "/me"),
    /** An empty edit, then a real one. */
    edit: (api, n = 200) => api("PATCH", `/rows/${pick(board(n).rowIds)}`, { values: {} }).then(() =>
      api("PATCH", `/rows/${pick(board(n).rowIds)}`, { values: editValues(n) })),
    /** One edit of one cell. */
    edit1: (api, n = 200) => api("PATCH", `/rows/${pick(board(n).rowIds)}`, { values: editValues(n) }),
    /** The whole board, as the board page loads it. */
    load: (api, n) => api("POST", `/boards/${board(n).id}/rows/query`, {}),
    /** A sort: only the order of the ids. */
    order: (api, n) => api("POST", `/boards/${board(n).id}/rows/order`, { sort: [{ field_id: "title", direction: "desc" }] }),
    /** A search that returns the rows. */
    search: (api, n) => api("POST", `/boards/${board(n).id}/rows/query`, { q: pick(["quote", "forecast", "Item 12", "legal"]) }),
    /** A search that returns only the ids (the board page holds the rows). */
    orderSearch: (api, n) => api("POST", `/boards/${board(n).id}/rows/order`, { q: pick(["quote", "forecast", "Item 12", "legal"]) }),
    /** The first 200 rows. */
    head: (api, n) => api("POST", `/boards/${board(n).id}/rows/query`, { limit: 200 }),
    /** The item panel: the item and its comments. */
    openItem: async (api, n) => {
      const id = pick(board(n).rowIds);
      const a = await api("GET", `/rows/${id}`);
      await api("GET", `/rows/${id}/comments`);
      return a;
    },
    /** The board's columns, groups and views. */
    boardMeta: (api, n) => api("GET", `/boards/${board(n).id}`),
  };

  /** One action of a person. Board: S (25) 30 %, M (200) 35 %, L (1,000) 25 %, XL (`xl`) 10 %, or always `ALL`.
   *  Action: edit 40 %, open item 15 %, board load 15 %, search 10 %, sort 5 %, board meta 5 %, session check 10 %. */
  function mixed(api, xl = 5000) {
    const x = r();
    const n = process.env.ALL ? Number(process.env.ALL) : x < 0.3 ? 25 : x < 0.65 ? 200 : x < 0.9 ? 1000 : xl;
    const y = r();
    if (y < 0.4) return ["edit", tasks.edit1(api, n)];
    if (y < 0.55) return ["openItem", tasks.openItem(api, n)];
    if (y < 0.7) return ["load", tasks.load(api, n)];
    if (y < 0.8) return ["search", tasks.orderSearch(api, n)];
    if (y < 0.85) return ["sort", tasks.order(api, n)];
    if (y < 0.9) return ["boardMeta", tasks.boardMeta(api, n)];
    return ["me", tasks.me(api)];
  }

  /** Closed loop: `conc` clients; each sends its next request when the last one ends, for `seconds`. */
  async function closed(name, conc, seconds, fn) {
    const cpu = startCpu(seconds);
    const lat = {};
    const errors = {};
    const end = performance.now() + seconds * 1000;
    await Promise.all(Array.from({ length: conc }, async (_, i) => {
      const api = apis[i % apis.length];
      while (performance.now() < end) {
        const t0 = performance.now();
        const [kind, p] = fn(api);
        try {
          await p;
          (lat[kind] ??= []).push(performance.now() - t0);
        } catch (e) {
          const k = `${e.status ?? "net"}:${String(e.message).match(/overloaded[^"]*/)?.[0] ?? ""}`;
          errors[k] = (errors[k] ?? 0) + 1;
        }
      }
    }));
    const out = summarize(name, lat, errors, seconds, { conc });
    if (cpu) out.cpu = await cpu;
    return emit(out);
  }

  /** Open loop: `users` people. Each waits 0–4 s, then does one mixed action and waits 2–6 s, until `seconds` end. */
  async function people(users, seconds, xl) {
    const cpu = startCpu(seconds);
    const lat = {};
    const errors = {};
    const end = performance.now() + seconds * 1000;
    await Promise.all(Array.from({ length: users }, async (_, i) => {
      const api = apis[i % apis.length];
      await sleep(r() * 4000);
      while (performance.now() < end) {
        const t0 = performance.now();
        const [kind, p] = mixed(api, xl);
        try {
          await p;
          (lat[kind] ??= []).push(performance.now() - t0);
        } catch (e) {
          const k = `${e.status ?? "net"}`;
          errors[k] = (errors[k] ?? 0) + 1;
        }
        await sleep(2000 + r() * 4000);
      }
    }));
    const out = summarize(`people-${users}${xl === 10000 ? "-xl10k" : ""}`, lat, errors, seconds, { users });
    if (cpu) out.cpu = await cpu;
    return emit(out);
  }

  /** Edits by one client (one every 200 ms on the 200 board) while `conc` clients load the `n` board. */
  async function editsUnderLoad(n, conc, seconds) {
    const lat = [];
    const end = performance.now() + seconds * 1000;
    const loaders = Array.from({ length: conc }, async (_, i) => {
      while (performance.now() < end) await tasks.load(apis[(i + 1) % apis.length], n).catch(() => {});
    });
    const editor = (async () => {
      while (performance.now() < end) {
        const t = performance.now();
        await tasks.edit1(apis[0], 200);
        lat.push(performance.now() - t);
        await sleep(200);
      }
    })();
    await Promise.all([...loaders, editor]);
    return emit({ name: `editsUnder-load${n}-c${conc}`, edits: lat.length, p50: Math.round(pct(lat, 50)), p95: Math.round(pct(lat, 95)), max: Math.round(Math.max(...lat)) });
  }

  /** Live feed: `k` sockets subscribe to the 200 board; one client edits every 500 ms. Measures the time from the
   *  edit's send to the message at each socket. */
  async function live(k, seconds) {
    const b = board(200).id;
    const sockets = [];
    let opened = 0;
    const t0 = performance.now();
    await Promise.all(Array.from({ length: k }, (_, i) => new Promise((res) => {
      const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/ws`, { headers: { cookie: cookies[i % cookies.length], origin: ORIGIN } });
      ws.on("open", () => {
        opened++;
        ws.send(JSON.stringify({ subscribe: [b] }));
        sockets.push(ws);
        res();
      });
      ws.on("error", () => res());
      ws.on("unexpected-response", (_q, resp) => {
        console.error("ws refused", resp.statusCode);
        res();
      });
    })));
    const openMs = performance.now() - t0;
    const pending = new Map();
    const arrivals = [];
    const lastArrival = [];
    for (const ws of sockets) {
      ws.on("message", (data) => {
        let m;
        try {
          m = JSON.parse(String(data));
        } catch {
          return;
        }
        const p = m.r && pending.get(m.r);
        if (p) {
          const d = performance.now() - p.t;
          arrivals.push(d);
          p.got++;
          if (p.got === sockets.length) lastArrival.push(d);
        }
      });
    }
    await sleep(500);
    const editLat = [];
    const end = performance.now() + seconds * 1000;
    let i = 0;
    const ids = board(200).rowIds;
    while (performance.now() < end) {
      const rowId = ids[i++ % Math.min(200, ids.length)];
      pending.set(rowId, { t: performance.now(), got: 0 });
      const res = await apis[0]("PATCH", `/rows/${rowId}`, { values: editValues(200) });
      editLat.push(res.ms);
      await sleep(500);
    }
    await sleep(1000);
    for (const ws of sockets) ws.terminate();
    return emit({ name: `live-${k}`, sockets: opened, openMs: Math.round(openMs), edits: editLat.length,
      editP50: Math.round(pct(editLat, 50)), editP95: Math.round(pct(editLat, 95)),
      deliverP50: Math.round(pct(arrivals, 50)), deliverP95: Math.round(pct(arrivals, 95)),
      allSocketsP50: Math.round(pct(lastArrival, 50)), allSocketsP95: Math.round(pct(lastArrival, 95)),
      complete: lastArrival.length });
  }

  /** One client, one request at a time: each request kind on each board, `RUNS` times after one warm-up. */
  async function single() {
    const api = apis[0];
    const runs = Number(process.env.RUNS ?? 10);
    const time = async (name, f) => {
      const ms = [];
      let bytes = 0;
      await f();
      for (let i = 0; i < runs; i++) {
        const x = await f();
        ms.push(x.ms);
        bytes = x.bytes;
      }
      emit({ name: "single", case: name, runs, p50: Math.round(pct(ms, 50)), min: Math.round(Math.min(...ms)), max: Math.round(Math.max(...ms)), kb: Math.round(bytes / 1024) });
    };
    await time("me", () => tasks.me(api));
    for (const n of Object.keys(boards).map(Number).sort((a, b) => a - b)) {
      await time(`edit-${n}`, () => tasks.edit1(api, n));
      await time(`load-${n}`, () => tasks.load(api, n));
      await time(`order-${n}`, () => tasks.order(api, n));
      await time(`search-${n}`, () => tasks.search(api, n));
      await time(`openItem-${n}`, () => tasks.openItem(api, n));
    }
  }

  return { tasks, mixed, closed, people, editsUnderLoad, live, single };
}
