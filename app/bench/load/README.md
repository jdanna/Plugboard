# Load tests of the app

This folder holds a load harness for the app Worker. It sends real HTTP requests to a running server and measures
latency, throughput and the server's CPU time. It needs Node 22 and no package other than `ws` (already in the root
`node_modules`). The row-query benchmark of `npm run bench -w app` is a different tool: it calls the services in
Node, without a server.

| File | Content |
| --- | --- |
| `run.mjs` | The entry: every command below |
| `client.mjs` | The target (`BASE`), sign-in, the cookie cache, the API client |
| `seed.mjs` | The boards `Load 25` … `Load 10000` |
| `scenarios.mjs` | The request kinds, the action mix and the scenarios |
| `cpu.mjs` | CPU time of the server's `workerd` processes, from `/proc` |
| `stats.mjs` | Percentiles, the seeded random generator, the result line |
| `serve-dev.sh` | Starts the app in `wrangler dev` (MODE=dev) for load tests |
| `serve-selfhost.sh` | Starts the self-hosted server (Docker: workerd, Garage, Caddy) for load tests |
| `state/` | Generated, git-ignored: cookies and seeded boards, one folder per target |

## Method

- **Data in RAM.** On disk, each write of the database waits for an fsync of this machine's disk. That time belongs
  to the local disk, not to the code. Both server scripts keep the data in RAM: `serve-dev.sh` gives `wrangler dev`
  `--persist-to` a folder in `/dev/shm`, and `serve-selfhost.sh` puts the Docker volumes on tmpfs.
- **Thread time is the main cost.** A customer's `TenantDO` runs on one thread. The busiest thread of the app process
  sets the most requests a second that one customer can get. Latency on a shared machine changes with other work,
  but CPU ms per request changes less. Use `--cpu`, and compare `app_thread_ms_per_req` between two versions.
- **Sign in once.** Better Auth allows 10 sign-ins a minute. The harness signs in each seeded account once and keeps the
  cookies in `state/<host>_<port>/cookies.json`. It checks each cached cookie with `GET /me` and signs in again only
  when the server refuses it.
- **No other load.** Other processes on the machine take CPU from the server. Run important measurements on a quiet
  machine, and repeat each one.
- **Observability off.** `serve-dev.sh` turns off `observability` and the request log of `wrangler dev`. They cost CPU
  in the local runtime and are not part of the server's work.
- **Two kinds of loop.** A closed loop (`task`, `mixed`, `edits`, `me`, `load`) sends the next request when the last one
  ends: it finds the maximum throughput. An open loop (`people`) simulates people who wait between actions: it shows
  the latency at a given number of active people.

## Start a target

The default target is `BASE=http://localhost:8797`. The seeded accounts are `dev@`, `alex@`, `sam@` and
`priya@plugboard.local`, with the password `plugboard-dev` (`PASSWORD` changes it). The first one is the owner.

### The hosted code in `wrangler dev`

1. Run `npm install` in the repo root.
2. Run `app/bench/load/serve-dev.sh` in a separate terminal. It serves `http://localhost:8797` (`PORT` changes it).
3. Run `node app/bench/load/run.mjs seed`.
4. Run a scenario, for example `npm run load -w app -- people 50 --cpu`.
5. Stop the server with Ctrl-C. The data stays in `/dev/shm/plugboard-load-<port>` for the next start.
6. Run `app/bench/load/serve-dev.sh clean` to remove the data.

The script copies `app/wrangler.jsonc` into the state folder, with absolute paths and `observability.enabled = false`.
It does not change `app/wrangler.jsonc`. It passes `--var MODE:dev`, as `npm run dev` does. Without
`app/wrangler.jsonc` (the self-hosted edition), it uses `app/wrangler.selfhost.jsonc` with `DEV_SEED=true`. It serves
`web/dist` when the web app is built; the load tests use only `/api`. `LOG_LEVEL=info` shows each request again.

### The self-hosted server in Docker

1. Run `app/bench/load/serve-selfhost.sh up`. The first build takes some minutes.
2. Run `BASE=http://localhost:8798 node app/bench/load/run.mjs seed`.
3. Run a scenario with the same `BASE`, for example `BASE=http://localhost:8798 SECONDS=60 node app/bench/load/run.mjs people 50 --cpu`.
4. Run `app/bench/load/serve-selfhost.sh down` to remove the containers, the volumes and the copy. Add `--images` to
   remove the two images too.

`up` copies the files of the working tree that git does not ignore into `/dev/shm/plugboard-bench`. It makes a new
`.env` there with `scripts/setup.sh`, and adds `docker-compose.bench.yml`:

- the compose project `plugboard-bench` and the images `plugboard-bench-app` and `plugboard-bench-mailer`, so an
  install of Plugboard on this machine does not change;
- `DEV_SEED=true`: the first request seeds the four accounts (`selfhost/router.ts`, `TenantDO.devSeed`);
- the volumes on tmpfs (`DISK=1` keeps them on disk);
- `PUBLIC_URL=http://localhost:<port>` and `TRUSTED_ORIGINS=http://127.0.0.1:<port>`.

Caddy serves the port (default 8798: `PORT` changes it). `up` waits for `/api/health`, then checks that `dev@` can sign
in. `up` again copies the code again and rebuilds; the data stays. `logs` and `status` show the app's log and the
containers.

## Commands

`node app/bench/load/run.mjs <command> [args] [--cpu]`, or `npm run load -w app -- <command> [args] [--cpu]`.

| Command | What it does |
| --- | --- |
| `seed [--fresh]` | Makes the boards `Load 25`, `Load 200`, `Load 1000`, `Load 5000` and `Load 10000` in the first workspace, through the spreadsheet import (`POST /workspaces/:id/import`). Each board has 21 imported columns and 2 formula columns. A board of that name that exists is used again. `--fresh` moves the old boards to the trash and makes new ones. `SIZES=25,200` seeds only these sizes. |
| `single` | One client, one request at a time: each request kind on each board, `RUNS` times (default 10) after one warm-up. |
| `task <name> <size> <conc>` | A closed loop of one request kind on the board of `<size>` items with `<conc>` clients. |
| `people <users...>` | An open loop: each person waits 0–4 s, then does one mixed action and waits 2–6 s. |
| `mixed <conc...>` | A closed loop of the mixed actions. |
| `edits <conc...>` | A closed loop of one-cell edits on the 200 board. |
| `me <conc...>` | A closed loop of `GET /me`. |
| `load <size> <conc...>` | A closed loop of whole-board loads. |
| `editsUnderLoad <size> <conc...>` | One client edits the 200 board every 200 ms while `<conc>` clients load the `<size>` board. |
| `live <sockets...>` | `<sockets>` WebSockets subscribe to the 200 board. One client edits a row every 500 ms. It measures the time from the edit to each message. |

A list of numbers runs the scenario once for each number. The clients use the four accounts in turn.

The request kinds of `task`: `me`, `edit` (an empty edit, then a real one), `edit1` (one cell), `load` (the whole
board), `order` (a sort, ids only), `search` (a search with rows), `orderSearch` (a search, ids only), `head` (the
first 200 rows), `openItem` (the item and its comments), `boardMeta` (the board's columns, groups and views).

The mixed action of `people` and `mixed`:

- Board: 25 items 30 %, 200 items 35 %, 1,000 items 25 %, `XL` items 10 % (`XL` default 5000). `ALL=<size>` uses
  only that board.
- Action: `edit1` 40 %, `openItem` 15 %, `load` 15 %, `orderSearch` 10 %, `order` 5 %, `boardMeta` 5 %, `me` 10 %.

The random generator has a fixed seed, so two runs do the same actions in the same order.

Environment:

| Variable | Default | Use |
| --- | --- | --- |
| `BASE` | `http://localhost:8797` | The target |
| `SECONDS` | 15 | The length of each run |
| `SIZES` | `25,200,1000,5000,10000` | The boards that `seed` makes |
| `ALL`, `XL` | none, 5000 | The boards of the mixed action |
| `RUNS` | 10 | The repeats of each case of `single` |
| `CPU_PIDS` | none | The processes that `--cpu` measures (comma-separated pids) |
| `PASSWORD` | `plugboard-dev` | The password of the seeded accounts |

Examples:

```sh
node app/bench/load/run.mjs seed
RUNS=5 node app/bench/load/run.mjs single
SECONDS=30 node app/bench/load/run.mjs task load 5000 4 --cpu
SECONDS=60 node app/bench/load/run.mjs people 10 50 100 --cpu
SECONDS=60 XL=10000 node app/bench/load/run.mjs people 50
SECONDS=30 node app/bench/load/run.mjs mixed 1 4 8 --cpu
SECONDS=30 node app/bench/load/run.mjs edits 1 4
SECONDS=30 node app/bench/load/run.mjs load 1000 1 4 --cpu
SECONDS=30 node app/bench/load/run.mjs editsUnderLoad 10000 2 4
SECONDS=20 node app/bench/load/run.mjs live 10 100
```

## Output

Each result is one JSON line on stdout. Notes and errors go to stderr. Write the lines to a file for a later
comparison: `node app/bench/load/run.mjs people 50 --cpu >> results.jsonl`.

A closed or open loop (`task`, `people`, `mixed`, `edits`, `me`, `load`):

| Field | Meaning |
| --- | --- |
| `name` | The scenario and its parameters, for example `load1000-c4` or `people-50-xl10k` |
| `rps` | Completed actions a second (an `openItem` is one action of two requests) |
| `n` | Completed actions |
| `p50`, `p95`, `p99` | Latency of an action in ms |
| `errors` | Failed actions by HTTP status (`net`: no answer). A closed loop adds the text `overloaded` when the server sent it |
| `by` | `n` and the percentiles per action kind |
| `conc` or `users` | The clients or people |
| `cpu` | With `--cpu` only, see below |

`single`: one line per case, with `case` (for example `load-5000`), `p50`, `min`, `max` in ms and `kb` (the size of the
answer). `editsUnderLoad`: `edits`, and `p50`, `p95` and `max` of the edits in ms. `live`: `sockets` (opened),
`openMs`, `edits`, `editP50`/`editP95` (the edit request), `deliverP50`/`deliverP95` (each message),
`allSocketsP50`/`allSocketsP95` (the last socket of each edit) and `complete` (edits that reached every socket).
`seed`: one line per board, with `rows` and `reused`.

### CPU (`--cpu`)

`--cpu` reads `/proc/<pid>/stat` and `/proc/<pid>/task/*/stat` of the server's `workerd` processes at the start and at
the end of a window. The window leaves out the first 20 % of the run (at most 3 s) and the last 10 % (at most 1 s). It
works on Linux only. A container's processes are in the host's process table, so it also measures the server in
Docker.

The harness finds the processes like this:

1. `CPU_PIDS`, when it is set.
2. The process that listens on the port of `BASE`, and every `workerd` process of the tool that started it.
   `wrangler dev` runs two: a proxy on the port (`front`) and the app.
3. The `workerd` processes of the Docker compose project that publishes the port.
4. Else every `workerd` process of the machine (`scope: "all"`): then other servers count too, and the harness writes a
   warning.

| Field of `cpu` | Meaning |
| --- | --- |
| `scope` | How the processes were found: `CPU_PIDS`, `listener`, `docker` or `all` |
| `window_s` | The length of the window |
| `requests` | HTTP requests that ended in the window |
| `app_pid` | The busiest process that is not the `front` |
| `app_cpu_pct` | Its CPU time as a percentage of one core (more than 100 % is possible) |
| `app_thread_pct` | Its busiest thread, as a percentage of one core. Near 100 %, the server is at its limit |
| `app_ms_per_req` | Its CPU ms per request |
| `app_thread_ms_per_req` | Its busiest thread's CPU ms per request: **the main measure** |
| `other_ms_per_req` | The CPU ms per request of all other processes (in `wrangler dev`: mostly the proxy, which production does not have) |
| `processes` | The same numbers for each process, with its `role` (`app`, `front` or `other`) |

The requests a second that one customer can get is about `1000 / app_thread_ms_per_req` for that mix.
