# Installing and running Plugboard yourself

Plugboard is a hosted service at [plugboard.cc](https://plugboard.cc). This page covers running one Plugboard server
on your own machine with Docker. A self-hosted server is one installation: its own accounts, workspaces, files and
settings. It has no billing, no plan limits and no admin dashboard.

The server runs the same code as the hosted service, in Cloudflare's open-source runtime
([workerd](https://github.com/cloudflare/workerd), started by `wrangler dev`). Its database, files and settings live
in a Docker volume on your machine. Nothing is sent to Cloudflare.

## Install

Needs Docker with Compose, and `openssl` for the setup script.

```bash
./scripts/setup.sh            # writes .env with fresh secrets (once)
docker compose up -d --build
./scripts/create-owner.sh     # the first account (see below)
open http://localhost:8080
```

The first build takes a few minutes. `docker compose logs -f app` shows the server starting.

## Accounts

Plugboard has no public sign-up page. An administrator adds every account.

### The first account

The first account owns the server (an *owner*) and gets a starter workspace with example boards.

1. Start the stack: `docker compose up -d`.
2. Run the script, and answer its questions (email, name, workspace name, password):
   ```bash
   ./scripts/create-owner.sh
   ```
   You can also give the first three on the command line: `./scripts/create-owner.sh you@example.com "Your Name" "Acme"`.
   The script always asks for the password, so it never appears in your shell history.
3. Sign in at `PUBLIC_URL`.

The script works only while the server has no account. A second run is refused. It talks to the app inside its
container with `SETUP_TOKEN` from `.env`, so it never goes through the public address.

### More people

Sign in as an owner, then do one of these:

- **Invite by email** (needs email, see `SMTP_HOST`): *Settings → Workspace → Members* or *Settings → Organization →
  Users*. The person gets a link, picks a name and a password, and joins the workspace with the role you chose.
- **Create the account yourself** (no email needed): *Settings → Organization → Users → Create account*. Give the
  person the email and password you set. They can change the password under *Settings → Security*.

To make someone else an owner, open their menu under *Settings → Organization → Users* and choose *Make owner*.

## Configuration

`scripts/setup.sh` writes `.env`. After a change, run `docker compose up -d`.

| Variable | Default | |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:8080` | The address people use. Links in email and sign-in use it. |
| `TRUSTED_ORIGINS` | | More addresses that may sign in and call the API, comma-separated (e.g. `http://192.168.1.20:8080`) |
| `SITE_ADDRESS` | `:80` | A domain enables HTTPS (see below) |
| `HTTP_PORT`, `HTTPS_PORT` | `8080`, `443` | Ports on this machine |
| `MAIL_FROM` | `Plugboard <plugboard@example.com>` | The sender of every email |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_SECURITY` | , `587`, , , `starttls` | Email: invites, password reset links, notifications. Empty `SMTP_HOST`: no email (create accounts yourself). `SMTP_SECURITY`: `starttls`, `ssl` or `none` |
| `GITHUB_*`, `GOOGLE_*` | | Sign-in with GitHub or Google for existing accounts; callback `$PUBLIC_URL/api/auth/callback/<provider>` |
| `QUICKBOOKS_*`, `DROPBOX_*`, `GDRIVE_*` | | OAuth apps for integrations; redirect `$PUBLIC_URL/integrations/callback`. Empty: each connection gives its own |
| `SECRETS_KEY` | generated | Seals integration credentials and backup destination secrets. Keep it with your backups. |
| `MAILER_TOKEN`, `BACKUP_TOKEN` | generated | Between the app and its mailer and backup containers |
| `SETUP_TOKEN` | generated | Lets `scripts/create-owner.sh` make the first account |

## HTTPS

Caddy (the `web` container) gets a certificate from Let's Encrypt when `SITE_ADDRESS` is a domain that points at this
machine, with ports 80 and 443 open:

```
SITE_ADDRESS=plugboard.example.com
PUBLIC_URL=https://plugboard.example.com
HTTP_PORT=80
HTTPS_PORT=443
```

Behind a proxy of your own, keep `SITE_ADDRESS=:80`, point the proxy at `HTTP_PORT`, and set `PUBLIC_URL` to the
address the proxy serves.

## Updating

```bash
git pull
docker compose up -d --build
```

Database changes apply on their own when the server starts using the new version. Back up first (below).

## Containers and data

| Container | |
|---|---|
| `app` | The server: API, sign-in, automations, the live feed and the web app (`wrangler dev` on port 8787 inside the network) |
| `mailer` | Sends the app's email through your SMTP server |
| `web` | Caddy: the public address, HTTPS |

| Volume | |
|---|---|
| `plugboard-data` | Everything the server keeps: the database, uploaded files, settings |
| `caddy-data` | Caddy's certificates |

## Limits

- No preview pictures for uploaded images and PDFs (they need Cloudflare Images). Files open as usual.
- One server, one machine: it does not scale out across several containers.

## Development

Needs only Docker.

```bash
scripts/dev.sh                # build, start → http://localhost:5173 (dev@plugboard.local / plugboard-dev)
scripts/dev.sh logs app       # follow a container's logs
scripts/dev.sh down           # stop; `reset` removes the dev data
```

The dev stack runs the self-hosted server with seeded accounts. Vite serves the web app with hot reload, wrangler
rebuilds the server when `app/src` changes, and [Mailpit](http://localhost:8025) catches every email.
[CLAUDE.md](CLAUDE.md) describes the code and its rules.
