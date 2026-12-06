# Plugboard

Plugboard is a work-management server: boards of rows and columns, notebooks, files, automations, integrations,
webhooks and a live feed. This repository is the self-hosted edition. One server holds one organization: its accounts,
workspaces, files and data.

Plugboard runs on Cloudflare's open-source runtime, [workerd](https://github.com/cloudflare/workerd), on your own
machine in Docker. It needs no Cloudflare account.

## Install

[INSTALL.md](INSTALL.md) has the full guide. The short version:

```sh
./scripts/setup.sh               # writes .env with fresh secrets
docker compose up -d --build     # starts the server at http://localhost:8080
./scripts/create-owner.sh        # makes the first account
```

## Develop

1. Run `scripts/dev.sh` to start the development stack (web app with hot reload at `http://localhost:5173`, Mailpit at
   `http://localhost:8025`).
2. Sign in as `dev@plugboard.local` with the password `plugboard-dev`.
3. Run the checks before you send a change: `npm ci`, `npm run typecheck`, `npm test`, and in `web/`: `npm ci`,
   `npm run typecheck`, `npm test`.

[CLAUDE.md](CLAUDE.md) describes the code and its rules. [CONTRIBUTING.md](CONTRIBUTING.md) describes how changes are
taken in.

## License

Plugboard is free software under the GNU Affero General Public License, version 3 ([LICENSE](LICENSE)). If you run a
changed version for other people over a network, you must offer them its source.
