#!/usr/bin/env bash
# The `app` container (Dockerfile, docker-compose.yml): Plugboard's app Worker run by `wrangler dev` (workerd), with its
# database, files and settings under $DATA_DIR/state (the plugboard-data volume).
#
# It is also a small supervisor for full-server restores (docker/backup): the backup container restores a snapshot
# into $DATA_DIR/next and writes $DATA_DIR/control/swap ("restore" or "rollback"). This script stops workerd, swaps
# the folders (restore: state → prev, next → state; rollback: state ⇄ prev), writes control/swapped, and starts again.
#
#   entrypoint.sh          the self-hosted server (MODE=selfhost)
#   entrypoint.sh --dev    the self-hosted dev stack (docker-compose.dev.yml): installs packages when the lock file
#                          changed, and wrangler rebuilds when the code changes
set -euo pipefail
cd /app

data=${DATA_DIR:-/data}
mkdir -p "$data/state" "$data/control"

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
  MAILER_TOKEN BACKUP_URL BACKUP_TOKEN DEV_SEED GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET
  QUICKBOOKS_CLIENT_ID QUICKBOOKS_CLIENT_SECRET DROPBOX_CLIENT_ID DROPBOX_CLIENT_SECRET GDRIVE_CLIENT_ID GDRIVE_CLIENT_SECRET)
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

swap() {
  local action
  action=$(cat "$data/control/swap")
  echo "plugboard: $action: stopping the app"
  stop
  case "$action" in
    restore)
      rm -rf "$data/prev"
      mv "$data/state" "$data/prev"
      mv "$data/next" "$data/state"
      ;;
    rollback)
      mv "$data/state" "$data/swapping"
      mv "$data/prev" "$data/state"
      mv "$data/swapping" "$data/prev"
      ;;
    *) echo "plugboard: unknown swap request: $action" >&2 ;;
  esac
  printf '{"action":"%s","at":"%s"}\n' "$action" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$data/control/swapped"
  rm -f "$data/control/swap"
  echo "plugboard: $action: starting the app"
  start
}

start
while true; do
  if [[ -f "$data/control/swap" ]]; then swap; fi
  if ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid" 2>/dev/null && code=0 || code=$?
    echo "plugboard: wrangler stopped (exit $code)" >&2
    exit "$code"
  fi
  sleep 2
done
