#!/usr/bin/env bash
# Run the app for load tests: `wrangler dev` in MODE=dev, with its data in RAM (/dev/shm), observability off, on port
# 8797. It runs in the foreground; Ctrl-C stops it. The data stays for the next start, until `serve-dev.sh clean`.
#   app/bench/load/serve-dev.sh            start (PORT, default 8797; INSPECTOR_PORT, default wrangler's 9229)
#   app/bench/load/serve-dev.sh clean      remove the data and the config copy
# It reads app/wrangler.jsonc and writes a copy with absolute paths and `observability.enabled = false` into the state
# folder. It never changes app/wrangler.jsonc. Without that file (the self-hosted edition), it uses
# app/wrangler.selfhost.jsonc with DEV_SEED=true. The web app is served from web/dist when it is built (npm run
# build:web); the load tests need only /api.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app=$(cd "$here/../.." && pwd)
root=$(cd "$app/.." && pwd)
port=${PORT:-8797}
shm=/dev/shm
[[ -d $shm && -w $shm ]] || shm=${TMPDIR:-/tmp}
state=${STATE_DIR:-$shm/plugboard-load-$port}

if [[ "${1:-}" == "clean" ]]; then
  rm -rf "$state"
  echo "removed $state"
  exit 0
fi

if [[ -f "$app/wrangler.jsonc" ]]; then
  source_config=$app/wrangler.jsonc
  vars=(--var MODE:dev)
else
  source_config=$app/wrangler.selfhost.jsonc
  vars=(--var DEV_SEED:true)
fi
mkdir -p "$state/data" "$state/assets"
assets=$root/web/dist
if [[ ! -f "$assets/index.html" ]]; then
  assets=$state/assets
  echo '<!doctype html><title>Plugboard load test</title><p>The web app is not built (npm run build:web).' > "$assets/index.html"
fi

node - "$source_config" "$state/wrangler.jsonc" "$app" "$assets" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const [src, dest, appDir, assets] = process.argv.slice(2);
// JSONC to JSON: drop comments outside strings, then trailing commas.
const text = fs.readFileSync(src, "utf8");
let out = "";
for (let i = 0; i < text.length; i++) {
  const c = text[i];
  if (c === '"') {
    let j = i + 1;
    while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
    out += text.slice(i, j + 1);
    i = j;
  } else if (c === "/" && text[i + 1] === "/") {
    while (i < text.length && text[i] !== "\n") i++;
    out += "\n";
  } else if (c === "/" && text[i + 1] === "*") {
    i = text.indexOf("*/", i + 2) + 1;
  } else out += c;
}
const config = JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
const abs = (p) => path.resolve(appDir, p);
delete config.$schema;
config.main = abs(config.main);
for (const k of Object.keys(config.alias ?? {})) config.alias[k] = abs(config.alias[k]);
if (config.assets) config.assets.directory = assets;
config.observability = { enabled: false };
delete config.env;
fs.writeFileSync(dest, JSON.stringify(config, null, 2));
JS

# wrangler's local tools, telemetry and request log are off: they cost CPU and are not part of the server.
# LOG_LEVEL=info shows each request again.
export X_LOCAL_EXPLORER=false X_LOCAL_OBSERVABILITY=false CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false
echo "load-test server: http://localhost:$port (data in $state)" >&2
cd "$state"
exec "$root/node_modules/.bin/wrangler" dev -c "$state/wrangler.jsonc" --ip 127.0.0.1 --port "$port" --local-upstream localhost \
  --persist-to "$state/data" "${vars[@]}" --log-level "${LOG_LEVEL:-warn}" --show-interactive-dev-session=false --live-reload=false \
  ${INSPECTOR_PORT:+--inspector-port "$INSPECTOR_PORT"}
