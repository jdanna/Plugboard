#!/usr/bin/env bash
# Make the first account of a self-hosted Plugboard: it owns the server (superadmin) and gets the starter workspace.
# Works only while the server has no account. Run it from the folder with docker-compose.yml, with the stack up.
#   ./scripts/create-owner.sh                       asks for everything
#   ./scripts/create-owner.sh you@example.com "Your Name" "Acme"
# The password is asked for and sent to the app container on stdin: it never appears in a command line.
set -euo pipefail
cd "$(dirname "$0")/.."

dc() { docker compose "$@"; }
if ! dc exec -T app true </dev/null 2>/dev/null; then
  echo "The app container isn't running. Start the stack first: docker compose up -d" >&2
  exit 1
fi

email=${1:-}
name=${2:-}
workspace=${3:-}
[[ -n "$email" ]] || read -rp "Email: " email
[[ -n "$name" ]] || read -rp "Name: " name
[[ -n "$workspace" ]] || read -rp "Workspace name [Plugboard]: " workspace
while true; do
  read -rsp "Password (8+ characters): " password; echo
  read -rsp "Password again: " again; echo
  [[ "$password" == "$again" && ${#password} -ge 8 ]] && break
  echo "The passwords differ or are shorter than 8 characters. Try again." >&2
done

# A control character (one that a paste can bring) is refused here with a clear message: the app would else refuse
# the request with a message that does not name the cause.
for what in email name workspace password; do
  if [[ "${!what}" =~ [[:cntrl:]] ]]; then
    echo "The $what holds a control character (for example a tab from a paste). Type it again without it." >&2
    exit 1
  fi
done

# Inside the container: the app on its own port (Caddy refuses /__setup from outside), with SETUP_TOKEN from its
# environment. The server image (workerd) has curl and no Node; the dev image (`node`) has Node and no curl.
if dc exec -T app sh -c 'command -v curl' </dev/null >/dev/null 2>&1; then
  # The values arrive on stdin, one per line. The token goes to curl in a header file, never in a command line.
  printf '%s\n%s\n%s\n%s\n' "$email" "$name" "$workspace" "$password" | dc exec -T app bash -c '
    set -euo pipefail
    IFS= read -r email; IFS= read -r name; IFS= read -r workspace; IFS= read -r password
    if [[ -z "${SETUP_TOKEN:-}" ]]; then
      echo "SETUP_TOKEN is not set in .env: run scripts/setup.sh, or add it and run docker compose up -d." >&2
      exit 1
    fi
    esc() { local s=$1; s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'"'"'\t'"'"'/\\t}; s=${s//$'"'"'\r'"'"'/\\r}; printf "%s" "$s"; }
    body=$(printf "{\"email\":\"%s\",\"name\":\"%s\",\"workspace\":\"%s\",\"password\":\"%s\"}" \
      "$(esc "$email")" "$(esc "$name")" "$(esc "$workspace")" "$(esc "$password")")
    if ! out=$(printf "%s" "$body" | curl -sS -w "\n%{http_code}" -X POST -H "content-type: application/json" \
      -H @<(printf "authorization: Bearer %s\n" "$SETUP_TOKEN") --data-binary @- http://127.0.0.1:8787/__setup/owner); then
      echo "The app is not answering." >&2
      exit 1
    fi
    code=${out##*$'"'"'\n'"'"'}
    json=${out%$'"'"'\n'"'"'*}
    field() { printf "%s" "$json" | sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p"; }
    if [[ "$code" == 2* ]]; then
      echo "Created $email, the owner of this server. Sign in at $(field url)"
    else
      detail=$(field detail)
      echo "${detail:-The app answered $code}" >&2
      exit 1
    fi
  '
  exit
fi

printf '%s\n%s\n%s\n%s\n' "$email" "$name" "$workspace" "$password" | dc exec -T app node -e '
  const [email, name, workspace, password] = require("fs").readFileSync(0, "utf8").split("\n");
  if (!process.env.SETUP_TOKEN) {
    console.error("SETUP_TOKEN is not set in .env: run scripts/setup.sh, or add it and run docker compose up -d.");
    process.exit(1);
  }
  fetch("http://127.0.0.1:8787/__setup/owner", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.SETUP_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ email, name, workspace, password }),
  }).then(async (r) => {
    const b = await r.json().catch(() => ({}));
    if (r.ok) { console.log(`Created ${email}, the owner of this server. Sign in at ${b.url}`); return; }
    console.error(b.detail || `The app answered ${r.status}`);
    process.exit(1);
  }, (e) => { console.error(`The app is not answering: ${e.message}`); process.exit(1); });
'
