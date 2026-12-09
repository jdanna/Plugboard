// CPU time of the server's workerd processes, from /proc (Linux only). A container's processes are in the host's
// process table too, so this also measures the self-hosted server in Docker.
//
// The main measure is thread time: a Durable Object runs on one thread, so the busiest thread of the app process
// limits the requests a second of one customer. `thread_ms_per_req` is that thread's CPU ms divided by the HTTP
// requests that ended in the same window.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { counter } from "./client.mjs";

const HZ = (() => {
  try {
    return Number(execFileSync("getconf", ["CLK_TCK"]).toString().trim()) || 100;
  } catch {
    return 100;
  }
})();

function read(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** `/proc/<pid>/stat` (or a task's): the name and the fields after it. */
function stat(path) {
  const s = read(path);
  if (!s) return null;
  const close = s.lastIndexOf(")");
  return { comm: s.slice(s.indexOf("(") + 1, close), f: s.slice(close + 2).split(" ") };
}

/** Every process: pid → {comm, ppid}. */
function processes() {
  const out = new Map();
  for (const p of readdirSync("/proc")) {
    if (!/^\d+$/.test(p)) continue;
    const s = stat(`/proc/${p}/stat`);
    if (s) out.set(Number(p), { comm: s.comm, ppid: Number(s.f[1]) });
  }
  return out;
}

/** The inodes of the sockets that listen on `port` (TCP, IPv4 and IPv6). */
function listenInodes(port) {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  const out = new Set();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    for (const line of (read(file) ?? "").split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length > 9 && c[3] === "0A" && c[1].endsWith(`:${hex}`)) out.add(c[9]);
    }
  }
  return out;
}

/** The process that holds one of these sockets. Only processes of this user can be read. */
function socketOwner(inodes, procs) {
  if (!inodes.size) return null;
  for (const pid of procs.keys()) {
    let fds;
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (m && inodes.has(m[1])) return pid;
      } catch {
        /* the fd closed */
      }
    }
  }
  return null;
}

function descendants(root, procs) {
  const out = [root];
  for (let i = 0; i < out.length; i++) for (const [pid, p] of procs) if (p.ppid === out[i]) out.push(pid);
  return out;
}

function docker(args) {
  return execFileSync("docker", args, { stdio: ["ignore", "pipe", "ignore"] }).toString().split("\n").map((s) => s.trim()).filter(Boolean);
}

/** The workerd processes of the containers of the compose project that publishes `port`. */
function dockerWorkerd(port, procs) {
  let ids;
  try {
    const published = docker(["ps", "-q", "--no-trunc", "--filter", `publish=${port}`]);
    if (!published.length) return null;
    const project = docker(["inspect", "-f", '{{index .Config.Labels "com.docker.compose.project"}}', published[0]])[0];
    ids = project && project !== "<no value>"
      ? docker(["ps", "-q", "--no-trunc", "--filter", `label=com.docker.compose.project=${project}`])
      : published;
  } catch {
    return null;
  }
  const pids = [...procs].filter(([pid, p]) => p.comm === "workerd" && ids.some((id) => (read(`/proc/${pid}/cgroup`) ?? "").includes(id))).map(([pid]) => pid);
  return pids.length ? pids : null;
}

/** The workerd processes that serve `base`:
 *  1. `CPU_PIDS` (comma-separated), when set;
 *  2. the process that listens on the port, and every workerd process of the tool that started it (`wrangler dev` runs
 *     its proxy and the app in two workerd processes; the proxy is the `front`);
 *  3. the workerd processes of the Docker compose project that publishes the port;
 *  4. else every workerd process of the machine (`scope: "all"`: other servers count too). */
export function findServer(base) {
  const procs = processes();
  if (process.env.CPU_PIDS) return { scope: "CPU_PIDS", pids: process.env.CPU_PIDS.split(",").map(Number), front: null };
  const u = new URL(base);
  const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  const owner = socketOwner(listenInodes(port), procs);
  if (owner) {
    let top = owner;
    const tool = /^(node|workerd|npm|npx|MainThread|wrangler)/i;
    while (procs.has(procs.get(top).ppid) && tool.test(procs.get(procs.get(top).ppid).comm)) top = procs.get(top).ppid;
    const pids = descendants(top, procs).filter((pid) => procs.get(pid)?.comm === "workerd");
    if (pids.length) return { scope: "listener", pids, front: pids.length > 1 && procs.get(owner).comm === "workerd" ? owner : null };
  }
  const inDocker = dockerWorkerd(port, procs);
  if (inDocker) return { scope: "docker", pids: inDocker, front: null };
  return { scope: "all", pids: [...procs].filter(([, p]) => p.comm === "workerd").map(([pid]) => pid), front: null };
}

/** CPU ticks per process: the process total and each thread. */
function snapshot(pids) {
  const out = new Map();
  for (const pid of pids) {
    const s = stat(`/proc/${pid}/stat`);
    if (!s) continue;
    const threads = new Map();
    let tasks = [];
    try {
      tasks = readdirSync(`/proc/${pid}/task`);
    } catch {
      /* the process ended */
    }
    for (const t of tasks) {
      const ts = stat(`/proc/${pid}/task/${t}/stat`);
      if (ts) threads.set(t, Number(ts.f[11]) + Number(ts.f[12]));
    }
    out.set(pid, { total: Number(s.f[11]) + Number(s.f[12]), threads });
  }
  return out;
}

const round = (x, d = 1) => (Number.isFinite(x) ? +x.toFixed(d) : null);

/** Sample the server between `startMs` and `endMs` after now. Resolves to the `cpu` part of a result line. */
export function cpuWindow(server, startMs, endMs) {
  return new Promise((resolve) => {
    let a, ra, ta;
    setTimeout(() => {
      a = snapshot(server.pids);
      ra = counter.requests;
      ta = performance.now();
    }, startMs);
    setTimeout(() => {
      const b = snapshot(server.pids);
      const wall = performance.now() - ta;
      const requests = counter.requests - ra;
      const ms = (ticks) => (ticks / HZ) * 1000;
      const processes = [];
      for (const [pid, after] of b) {
        const before = a.get(pid);
        if (!before) continue;
        let busiest = 0;
        for (const [t, v] of after.threads) busiest = Math.max(busiest, v - (before.threads.get(t) ?? 0));
        // The process and its threads count in ticks that round apart: the total is at least the busiest thread.
        const thread = ms(busiest), total = Math.max(ms(after.total - before.total), thread);
        processes.push({ pid, role: pid === server.front ? "front" : "app", cpu_pct: round((100 * total) / wall),
          thread_pct: round((100 * thread) / wall), ms_per_req: round(total / requests, 2), thread_ms_per_req: round(thread / requests, 2),
          _total: total });
      }
      processes.sort((x, y) => y._total - x._total);
      const app = processes.find((p) => p.role === "app") ?? null;
      for (const p of processes) if (p !== app && p.role === "app") p.role = "other";
      const other = processes.filter((p) => p !== app).reduce((s, p) => s + p._total, 0);
      for (const p of processes) delete p._total;
      resolve({ scope: server.scope, window_s: round(wall / 1000, 2), requests,
        app_pid: app?.pid ?? null, app_cpu_pct: app?.cpu_pct ?? null, app_thread_pct: app?.thread_pct ?? null,
        app_ms_per_req: app?.ms_per_req ?? null, app_thread_ms_per_req: app?.thread_ms_per_req ?? null,
        other_ms_per_req: round(other / requests, 2), processes });
    }, endMs);
  });
}

/** The sample window of a run of `seconds`: it leaves out the start (sign-in, first loads) and the last second. */
export function windowOf(seconds) {
  const warm = Math.min(3, seconds * 0.2), cool = Math.min(1, seconds * 0.1);
  return [warm * 1000, (seconds - cool) * 1000];
}
