#!/usr/bin/env bash
# Self-hosted development stack: Vite (web) and wrangler (app) with live reload, seeded accounts, and Mailpit.
#   scripts/dev.sh up       build, start; prints the URL (default)
#   scripts/dev.sh down     stop (data kept)
#   scripts/dev.sh reset    remove the dev data and start fresh
#   scripts/dev.sh logs [service…]   follow logs
#   scripts/dev.sh ps | build
# Anything else is passed to docker compose with the dev files, e.g. `scripts/dev.sh exec app sh`.
# dev/local.env (gitignored, optional) overrides dev/dev.env for this machine, e.g. DEV_BIND=0.0.0.0, PUBLIC_URL and
# TRUSTED_ORIGINS to open the stack from the LAN. Without DEV_BIND the ports listen on 127.0.0.1 only.
# The stack mounts the whole repository. Secret files in it (.env, .env.*, .dev.vars*, .cloudflare*.env, the names that
# .gitignore keeps out) are covered with an empty, read-only file in the containers, so code that runs there cannot
# read them. This is not a sandbox: the containers still reach the network and the rest of the repository.
set -euo pipefail
cd "$(dirname "$0")/.."

env_files=(--env-file dev/dev.env)
[[ -f dev/local.env ]] && env_files+=(--env-file dev/local.env)

# The cover: a compose file of its own (.wrangler/ is gitignored), written again at each run.
hide=.wrangler/dev-hide.yml
mkdir -p .wrangler
: > .wrangler/dev-empty
mapfile -t secrets < <(find . -maxdepth 3 -path ./node_modules -prune -o -path '*/node_modules' -prune -o -type f \
  \( -name .env -o -name '.env.*' -o -name .dev.vars -o -name '.dev.vars.*' -o -name '.cloudflare*.env' \) \
  ! -name .env.example -print | sed 's|^\./||' | sort)
{
  echo "# Written by scripts/dev.sh: secret files of the repository, covered in the containers."
  if (( ${#secrets[@]} )); then
    echo "services:"
    for service in app vite; do
      echo "  $service:"
      echo "    volumes:"
      for f in "${secrets[@]}"; do echo "      - ./.wrangler/dev-empty:/app/$f:ro"; done
    done
  else
    echo "services: {}"
  fi
} > "$hide"
dc() { docker compose "${env_files[@]}" -f docker-compose.yml -f docker-compose.dev.yml -f "$hide" "$@"; }
port() { grep -hE "^$1=" dev/dev.env dev/local.env 2>/dev/null | tail -1 | cut -d= -f2; }

cmd="${1:-up}"
[[ $# -gt 0 ]] && shift
case "$cmd" in
  up)
    dc up -d --build --remove-orphans "$@"
    echo
    echo "Plugboard dev: http://localhost:$(port DEV_PORT)  (dev@plugboard.local / plugboard-dev; also alex@, sam@, priya@)"
    echo "Email: http://localhost:$(port MAILPIT_PORT)   Code changes reload on their own. Logs: scripts/dev.sh logs"
    ;;
  down) dc down "$@" ;;
  reset)
    dc down -v --remove-orphans
    "$0" up
    ;;
  logs) dc logs -f --tail 100 "$@" ;;
  ps) dc ps "$@" ;;
  build) dc build "$@" ;;
  *) dc "$cmd" "$@" ;;
esac
