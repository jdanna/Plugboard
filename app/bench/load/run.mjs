#!/usr/bin/env node
// The load harness of the app (README.md in this folder). Prints one JSON line per result on stdout; notes go to stderr.
//   node app/bench/load/run.mjs <command> [args] [--cpu] [--fresh]
// Environment: BASE (default http://localhost:8797), SECONDS (default 15), SIZES, ALL, XL, RUNS, CPU_PIDS, PASSWORD.
import { BASE, client, loadBoards, log, sessions } from "./client.mjs";
import { findServer } from "./cpu.mjs";
import { scenarios } from "./scenarios.mjs";
import { seed } from "./seed.mjs";

const USAGE = `usage: node run.mjs <command> [args] [--cpu]
  seed [--fresh]                      boards "Load 25" ... "Load 10000" (SIZES), reused when they exist
  single                              one client, each request kind on each board (RUNS times)
  task <name> <board size> <conc>     closed loop of one request kind (me, edit, edit1, load, order, search,
                                      orderSearch, head, openItem, boardMeta)
  people <users...>                   open loop: each person does one mixed action, then waits 2-6 s (ALL, XL)
  mixed <conc...>                     closed loop of the mixed actions (ALL, XL)
  edits <conc...>                     closed loop of one-cell edits on the 200 board
  me <conc...>                        closed loop of GET /me
  load <size> <conc...>               closed loop of whole-board loads
  editsUnderLoad <size> <conc...>     edits on the 200 board while <conc> clients load the <size> board
  live <sockets...>                   live feed delivery to <sockets> WebSockets
--cpu adds the server's CPU time (task, people, mixed, edits, me, load). --fresh replaces the seeded boards.`;

// A reader that stops early (`| head`) ends the run without a stack trace.
process.stdout.on("error", (e) => process.exit(e.code === "EPIPE" ? 0 : 1));

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const [command, ...args] = argv.filter((a) => !a.startsWith("--"));
const S = Number(process.env.SECONDS ?? 15);
const nums = (xs) => {
  const out = xs.map(Number);
  if (!out.length || out.some((x) => !Number.isInteger(x) || x <= 0)) throw new Error(`expected positive numbers, got "${xs.join(" ")}"\n${USAGE}`);
  return out;
};

async function main() {
  if (!command || command === "help" || flags.has("--help")) {
    console.error(USAGE);
    return;
  }
  const cookies = await sessions();
  const apis = cookies.map(client);
  if (command === "seed") return seed(apis[0], { fresh: flags.has("--fresh") });

  const boards = await loadBoards(apis[0]);
  let server = null;
  if (flags.has("--cpu")) {
    server = findServer(BASE);
    log(`cpu: ${server.scope}, workerd pids ${server.pids.join(", ") || "none"}${server.front ? `, front ${server.front}` : ""}`);
    if (server.scope === "all") log("cpu: the server's processes were not found; every workerd process of this machine counts (set CPU_PIDS)");
  }
  const sc = scenarios({ apis, cookies, boards, server });
  const xl = Number(process.env.XL ?? 5000);

  switch (command) {
    case "single":
      return sc.single();
    case "task": {
      const [name, n, c] = [args[0], Number(args[1]), Number(args[2])];
      if (!sc.tasks[name]) throw new Error(`unknown task "${name}": ${Object.keys(sc.tasks).join(", ")}`);
      nums(args.slice(1, 3));
      return sc.closed(`${name}-${n}-c${c}`, c, S, (api) => [name, sc.tasks[name](api, n)]);
    }
    case "people":
      for (const u of nums(args)) await sc.people(u, S, xl);
      return;
    case "mixed":
      for (const c of nums(args)) await sc.closed(`mixed-c${c}`, c, S, (api) => sc.mixed(api, xl));
      return;
    case "edits":
      for (const c of nums(args)) await sc.closed(`edits-c${c}`, c, S, (api) => ["edit", sc.tasks.edit1(api, 200)]);
      return;
    case "me":
      for (const c of nums(args)) await sc.closed(`me-c${c}`, c, S, (api) => ["me", sc.tasks.me(api)]);
      return;
    case "load": {
      const [n, ...cs] = nums(args);
      for (const c of nums(cs)) await sc.closed(`load${n}-c${c}`, c, S, (api) => ["load", sc.tasks.load(api, n)]);
      return;
    }
    case "editsUnderLoad": {
      const [n, ...cs] = nums(args);
      for (const c of nums(cs)) await sc.editsUnderLoad(n, c, S);
      return;
    }
    case "live":
      for (const k of nums(args)) await sc.live(k, S);
      return;
    default:
      throw new Error(`unknown command "${command}"\n${USAGE}`);
  }
}

try {
  await main();
  process.exit(0);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
