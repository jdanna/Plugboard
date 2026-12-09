#!/usr/bin/env bash
# The `app` container (Dockerfile, docker-compose.yml): Plugboard's app Worker, with its databases under
# $DATA_DIR/state (the plugboard-data volume).
#
# Backups and restores run inside the Worker (app/src/selfhost/backups/): this script only starts it.
#
#   entrypoint.sh          the self-hosted server (MODE=selfhost). In the runtime image: plain workerd
#                          (docker/workerd/config.capnp.in), with the files in the S3 store of FILES_S3_*. In the `node`
#                          image, which has no workerd of its own: `wrangler dev`, with the files in its local R2.
#   entrypoint.sh --dev    the self-hosted dev stack (docker-compose.dev.yml): `wrangler dev`, which installs packages
#                          when the lock file changed and rebuilds when the code changes
set -euo pipefail
cd /app

data=${DATA_DIR:-/data}

# The image runs as the user `node`. When the container starts as root (`user: root` in a compose file), the production
# server gives the data to `node` and continues as `node`. The dev stack (--dev) stays root: its volumes are root's.
if [[ "$(id -u)" == "0" && "${1:-}" != "--dev" ]]; then
  mkdir -p "$data/state"
  chown -R node:node "$data" 2>/dev/null || true
  [[ -d /app/app/.wrangler ]] && chown -R node:node /app/app/.wrangler 2>/dev/null || true
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
fi

if ! mkdir -p "$data/state" 2>/dev/null || [[ ! -w "$data/state" ]]; then
  echo "plugboard: the user $(id -un) cannot write to $data. A volume made by an older image belongs to root." >&2
  echo "plugboard: run once: docker compose run --rm --user root --entrypoint chown app -R node:node $data" >&2
  exit 1
fi

# Only these reach the Worker (never the whole environment). An unset or empty one is left out.
names=(PUBLIC_URL TRUSTED_ORIGINS SETUP_TOKEN SECRETS_KEY MAIL_FROM SMTP_RELAY_URL SMTP_HOST
  MAILER_TOKEN DEV_SEED GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET
  QUICKBOOKS_CLIENT_ID QUICKBOOKS_CLIENT_SECRET DROPBOX_CLIENT_ID DROPBOX_CLIENT_SECRET GDRIVE_CLIENT_ID GDRIVE_CLIENT_SECRET
  GDRIVE_APP_ID GDRIVE_API_KEY
  FILES_S3_ENDPOINT FILES_S3_BUCKET FILES_S3_REGION FILES_S3_ACCESS_KEY_ID FILES_S3_SECRET_ACCESS_KEY)

# ── the server on plain workerd ──
if [[ "${1:-}" != "--dev" ]] && command -v workerd >/dev/null 2>&1 && [[ -f /app/workerd/config.capnp.in ]]; then
  # The config reads each variable with `fromEnvironment`. An empty one must be unset, so that the Worker sees null.
  for name in "${names[@]}"; do
    [[ -z "${!name:-}" ]] && unset "$name"
  done
  export MAIL_FROM="${MAIL_FROM:-Plugboard <plugboard@localhost>}"
  if [[ -z "${FILES_S3_ENDPOINT:-}" ]]; then
    echo "plugboard: FILES_S3_ENDPOINT is not set. The server keeps its files in an S3 store (docker-compose.yml sets" >&2
    echo "plugboard: it to the garage container). Run scripts/setup.sh to add the missing keys to .env." >&2
    exit 1
  fi
  for name in FILES_S3_BUCKET FILES_S3_ACCESS_KEY_ID FILES_S3_SECRET_ACCESS_KEY; do
    if [[ -z "${!name:-}" ]]; then
      echo "plugboard: $name is not set. Run scripts/setup.sh to add the missing keys to .env." >&2
      exit 1
    fi
  done
  # Files that an earlier image kept in wrangler's local R2 must move to the S3 store first (INSTALL.md, "Updating").
  # The server waits for the move (docker/migrate-files.mjs writes MOVED), and then starts.
  waited=0
  while [[ -d "$data/state/v3/r2/plugboard-files" && ! -f "$data/state/v3/r2/MOVED" && "${PLUGBOARD_SKIP_FILE_CHECK:-}" != "true" ]]; do
    if (( waited % 60 == 0 )); then
      echo "plugboard: $data/state/v3/r2 holds files of an earlier version that are not in the S3 store yet." >&2
      echo "plugboard: run once: docker compose --profile migrate run --rm migrate-files   (INSTALL.md, \"Updating\")" >&2
      echo "plugboard: the server starts when the move is done." >&2
    fi
    sleep 5
    waited=$((waited + 5))
  done
  mkdir -p "$data/state/v3/do"
  config=/tmp/plugboard-workerd.capnp
  umask 077
  sed -e "s|@DATA@|$data|g; s|@APP@|/app|g" /app/workerd/config.capnp.in > "$config"
  echo "plugboard: starting workerd $(workerd --version 2>/dev/null | cut -d' ' -f2) on port 8787" >&2
  exec workerd serve "$config" --import-path=/
fi

# ── wrangler dev: the dev stack, or the `node` image ──

# `wrangler dev` has local tools under /cdn-cgi/ that read the database and the files (the Local Explorer). They are
# off here, also when the image's ENV was changed. The third value stops miniflare's request for cf.json at start.
export X_LOCAL_EXPLORER=false X_LOCAL_OBSERVABILITY=false CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false

if [[ "${1:-}" == "--dev" ]]; then
  # node_modules is a volume (Linux builds of workerd and esbuild); reinstalled when package-lock.json changes.
  # --include=dev: the image sets NODE_ENV=production, and wrangler is a dev dependency.
  lock="$(md5sum package-lock.json | cut -d' ' -f1)+dev"
  if [[ "$(cat node_modules/.lock-hash 2>/dev/null)" != "$lock" ]]; then
    npm ci --include=dev --no-audit --no-fund && echo "$lock" > node_modules/.lock-hash
  fi
  # The web app comes from Vite in development; wrangler only needs the assets folder to exist.
  mkdir -p web/dist
fi

vars=/tmp/plugboard.vars
umask 077
: > "$vars"
for name in "${names[@]}"; do
  value="${!name:-}"
  [[ -z "$value" ]] && continue
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  printf '%s="%s"\n' "$name" "$value" >> "$vars"
done

pid=
start() {
  npx --no-install wrangler dev -c app/wrangler.selfhost.jsonc --ip 0.0.0.0 --port 8787 --persist-to "$data/state" \
    --env-file "$vars" --show-interactive-dev-session=false --live-reload=false &
  pid=$!
}
stop() {
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  pid=
}
trap 'stop; exit 0' TERM INT

start
while true; do
  if ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid" 2>/dev/null && code=0 || code=$?
    echo "plugboard: wrangler stopped (exit $code)" >&2
    exit "$code"
  fi
  sleep 2
done
