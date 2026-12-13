#!/usr/bin/env bash
# Start a fresh app server in wrangler dev (its own data folder, a free port from 8798), run the route tour against it
# with --limits, then stop the server. The exit code is the tour's.
#   app/bench/smoke/serve-and-run.sh            the tour (extra arguments go to run.mjs, for example --json)
# Build the web app first (npm run build:web) only to see pages; the tour needs only /api.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# The first free port from 8798, and a free debugger port from 9239, so the tour never takes the port of another
# server on this machine (another wrangler dev uses 9229 for its debugger).
free() {
  local p=$1
  while ss -ltn 2>/dev/null | grep -q ":$p "; do p=$((p + 1)); done
  echo "$p"
}
port=${PORT:-$(free 8798)}
inspector=${INSPECTOR_PORT:-$(free 9239)}
shm=/dev/shm
[[ -d $shm && -w $shm ]] || shm=${TMPDIR:-/tmp}
state=$shm/plugboard-smoke-$port
rm -rf "$state"
log=$state.log

PORT=$port INSPECTOR_PORT=$inspector STATE_DIR=$state bash "$here/../load/serve-dev.sh" > "$log" 2>&1 &
server=$!
stop() {
  kill "$server" 2>/dev/null || true
  wait "$server" 2>/dev/null || true
  rm -rf "$state" "$log"
}
trap stop EXIT

for _ in $(seq 1 120); do
  if curl -fs "http://localhost:$port/api/health" > /dev/null 2>&1; then break; fi
  if ! kill -0 "$server" 2>/dev/null; then echo "the server stopped; its log:" >&2; cat "$log" >&2; exit 1; fi
  sleep 0.5
done
curl -fs "http://localhost:$port/api/health" > /dev/null || { echo "the server did not answer in 60 s; its log:" >&2; cat "$log" >&2; exit 1; }

echo "tour server: http://localhost:$port (debugger $inspector)" >&2
status=0
BASE="http://localhost:$port" node "$here/run.mjs" --limits "$@" || status=$?
exit "$status"
