#!/usr/bin/env bash
# The `app` container (Dockerfile, docker-compose.yml): Plugboard's app Worker run by `wrangler dev` (workerd), with its
# database, files and settings under $DATA_DIR/state (the plugboard-data volume).
#
# Backups and restores run inside the Worker (app/src/selfhost/backups/): this script only starts it.
#
#   entrypoint.sh          the self-hosted server (MODE=selfhost)
#   entrypoint.sh --dev    the self-hosted dev stack (docker-compose.dev.yml): installs packages when the lock file
#                          changed, and wrangler rebuilds when the code changes
set -euo pipefail
cd /app

# `wrangler dev` has local tools under /cdn-cgi/ that read the database and the files (the Local Explorer). They are
# off here, also when the image's ENV was changed. The third value stops miniflare's request for cf.json at start.
export X_LOCAL_EXPLORER=false X_LOCAL_OBSERVABILITY=false CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false

data=${DATA_DIR:-/data}

# The image runs as the user `node`. When the container starts as root (`user: root` in a compose file), the production
# server gives the data to `node` and continues as `node`. The dev stack (--dev) stays root: its volumes are root's.
if [[ "$(id -u)" == "0" && "${1:-}" != "--dev" ]]; then
  mkdir -p "$data/state"
  chown -R node:node "$data" /app/app/.wrangler 2>/dev/null || true
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
fi

if ! mkdir -p "$data/state" 2>/dev/null || [[ ! -w "$data/state" ]]; then
  echo "plugboard: the user $(id -un) cannot write to $data. A volume made by an older image belongs to root." >&2
  echo "plugboard: run once: docker compose run --rm --user root --entrypoint chown app -R node:node $data" >&2
  exit 1
fi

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

# Only these reach the Worker (never the whole environment). An unset or empty one is left out.
names=(PUBLIC_URL TRUSTED_ORIGINS SETUP_TOKEN SECRETS_KEY MAIL_FROM SMTP_RELAY_URL SMTP_HOST
  MAILER_TOKEN DEV_SEED GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET
  QUICKBOOKS_CLIENT_ID QUICKBOOKS_CLIENT_SECRET DROPBOX_CLIENT_ID DROPBOX_CLIENT_SECRET GDRIVE_CLIENT_ID GDRIVE_CLIENT_SECRET
  GDRIVE_APP_ID GDRIVE_API_KEY)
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
