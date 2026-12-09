#!/usr/bin/env bash
# Run the self-hosted server (docker-compose.yml: plain workerd, Garage, Caddy) for load tests, from a copy of this
# repo, as its own compose project. It has the seeded dev accounts (DEV_SEED=true) and keeps its data in RAM (tmpfs
# volumes). It never touches another install of this machine: own project name, own image names, own .env, own port.
#   app/bench/load/serve-selfhost.sh up        copy the working tree, build, start, wait, check a sign-in
#   app/bench/load/serve-selfhost.sh down      stop, remove the volumes and the copy (--images: also the images)
#   app/bench/load/serve-selfhost.sh logs      the app's last log lines
#   app/bench/load/serve-selfhost.sh status    docker compose ps
# Environment: PORT (default 8798), COMPOSE_PROJECT_NAME (default plugboard-bench), DISK=1 (volumes on disk).
# Then: BASE=http://localhost:8798 node app/bench/load/run.mjs seed
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
port=${PORT:-8798}
export COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-plugboard-bench}
shm=/dev/shm
[[ -d $shm && -w $shm ]] || shm=${TMPDIR:-/tmp}
work=${WORK_DIR:-$shm/$COMPOSE_PROJECT_NAME}
base="http://localhost:$port"

compose() { (cd "$work" && docker compose -f docker-compose.yml -f docker-compose.bench.yml "$@"); }

# The files of the working tree that git does not ignore: never .env, .dev.vars, node_modules or other local state.
copy_tree() {
  mkdir -p "$work"
  if git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git -C "$root" ls-files -z --cached --others --exclude-standard \
      | rsync -a --from0 --files-from=- --ignore-missing-args "$root/" "$work/"
  else
    rsync -a --exclude .git --exclude node_modules --exclude .wrangler --exclude dist --exclude .env --exclude '.dev.vars*' \
      --exclude '.cloudflare*.env' --exclude dev/local.env --exclude .claude --exclude .worktrees --exclude app/bench/load/state \
      "$root/" "$work/"
  fi
}

write_override() {
  cat > "$work/docker-compose.bench.yml" <<YAML
# Load tests (app/bench/load/serve-selfhost.sh): the seeded dev accounts and own image names.
services:
  app:
    image: $COMPOSE_PROJECT_NAME-app:latest
    environment:
      DEV_SEED: "true"
  mailer:
    image: $COMPOSE_PROJECT_NAME-mailer:latest
YAML
  # tmpfs volumes: on disk, each write of the database waits for an fsync of this machine's disk.
  [[ "${DISK:-}" == "1" ]] || cat >> "$work/docker-compose.bench.yml" <<'YAML'
volumes:
  plugboard-data:
    driver_opts: { type: tmpfs, device: tmpfs, o: "size=4g,uid=1000,gid=1000,mode=0700" }
  garage-meta:
    driver_opts: { type: tmpfs, device: tmpfs, o: "size=1g" }
  garage-data:
    driver_opts: { type: tmpfs, device: tmpfs, o: "size=4g" }
YAML
}

case "${1:-}" in
  up)
    copy_tree
    if [[ ! -f "$work/.env" ]]; then
      (cd "$work" && PUBLIC_URL="$base" ./scripts/setup.sh >/dev/null)
      sed -i "s|^HTTP_PORT=.*|HTTP_PORT=$port|; s|^HTTPS_PORT=.*|HTTPS_PORT=$((port + 1000))|; s|^TRUSTED_ORIGINS=.*|TRUSTED_ORIGINS=http://127.0.0.1:$port|" "$work/.env"
    fi
    write_override
    compose up -d --build
    for _ in $(seq 1 90); do curl -sf "$base/api/health" >/dev/null && break; sleep 2; done
    curl -sf "$base/api/health" >/dev/null || { compose logs app | tail -40; echo "the server did not start" >&2; exit 1; }
    code=$(curl -s -o /dev/null -w '%{http_code}' -H "Origin: $base" -H "Content-Type: application/json" -X POST \
      "$base/api/auth/sign-in/email" -d '{"email":"dev@plugboard.local","password":"plugboard-dev"}')
    [[ "$code" == "200" ]] || { compose logs app | tail -40; echo "the seeded account dev@plugboard.local cannot sign in ($code)" >&2; exit 1; }
    echo "self-hosted server: $base (project $COMPOSE_PROJECT_NAME, copy in $work)"
    echo "next: BASE=$base node app/bench/load/run.mjs seed"
    ;;
  down)
    if [[ -f "$work/docker-compose.bench.yml" ]]; then
      compose down -v --remove-orphans
    else
      docker compose -p "$COMPOSE_PROJECT_NAME" down -v --remove-orphans
    fi
    [[ "${2:-}" == "--images" ]] && docker image rm "$COMPOSE_PROJECT_NAME-app:latest" "$COMPOSE_PROJECT_NAME-mailer:latest" 2>/dev/null || true
    rm -rf "$work"
    echo "removed project $COMPOSE_PROJECT_NAME and $work"
    ;;
  logs) compose logs --tail "${TAIL:-100}" app ;;
  status) compose ps ;;
  *)
    sed -n '2,10p' "$0" >&2
    exit 2
    ;;
esac
