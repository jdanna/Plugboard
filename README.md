<p align="center">
  <img src="brand/plugboard-180.png" width="96" alt="Plugboard icon" />
</p>

# Plugboard

Website: [plugboard.cc](https://plugboard.cc)

A self-hosted, open-source alternative to monday, notion, shared spreadsheets, and more. A work manager of boards, automations and notebooks.

![Board](docs/screenshots/board.png)

Plugboard runs on Cloudflare's open-source runtime, [workerd](https://github.com/cloudflare/workerd), on your own
machine in Docker. It needs no Cloudflare account. One server holds one organization: its accounts, workspaces, files
and data.

## Install

[INSTALL.md](INSTALL.md) has the full guide. The short version:

```sh
./scripts/setup.sh               # writes .env with fresh secrets
docker compose up -d --build     # starts the server at http://localhost:8080
./scripts/create-owner.sh        # makes the first account
```

## Features

### Boards

Typed columns, colored groups, subitems, drag and drop, bulk edits, and saved table, Kanban, calendar, Gantt and files views.

![Kanban view](docs/screenshots/kanban.png)

### Gantt charts

Bars from a date range or start and end columns, milestones, dependencies drawn from one bar to the next,
and colors by any column; drag to reschedule. As a widget, one chart plans across several boards.

![Gantt view](docs/screenshots/gantt.png)

### Files

A board's files as cards on their items, a gallery or a list, narrowed to the types you choose. Pictures, PDFs, text,
video and audio open full screen, from here and from any cell. Files in Dropbox and Google Drive show their
thumbnails. A self-hosted server draws no preview pictures of uploaded files (see *Limits* in [INSTALL.md](INSTALL.md)).

### Columns

Text, numbers, dates, selects, people, files, links, ratings, formulas, connections between boards and
references to their values, buttons, auto IDs and more.

### Time tracking

A column of hours and minutes with a start/stop timer on every item. Timers keep running for everyone
until stopped, any time can be typed over, and totals add up in the summary row, subitem rollups and formulas.

![Time tracking](docs/screenshots/time-tracking.png)

### Items

Details, subitems, threaded comments and a full change history.

![Item history](docs/screenshots/item.png)

### Mentions and notifications

`@` people in comments, notebooks and long text; mentions, assignments and replies land in the bell and,
optionally, by email.

![Mentioning someone](docs/screenshots/mention.png)

![Notifications](docs/screenshots/inbox.png)

### Panes and home

Shared dashboards of widgets: board views, notebooks, summaries, charts, calendars, Gantt charts and tables that
correlate boards (a board's items beside up to three others' matching ones) or combine them. Panes and home can have tabs, each a
layout of its own, and can size its layout to the window ("Window height").

![Pane](docs/screenshots/pane.png)

![Widgets](docs/screenshots/widgets.png)

![Add widget](docs/screenshots/add-widget.png)

### Notebooks

Shared, live Markdown documents that mention people and link to items, boards and pages. Long text columns use the same editor:
formatting, images, files and links to items and pages, opened large from any cell.

![Notebook](docs/screenshots/notebook.png)

### Automations

A trigger, conditions and steps, with branches that send items down different paths. Schedules (every few
minutes or hours, or at a time on chosen days) run the steps on each item a filter picks, such as every item due before today. Comments they post can `@` the item's owners or whoever set them off.

![Automations](docs/screenshots/automations.png)

### Forms and public links

Public forms that add items, and read-only links to views, panes and notebooks; both embed.

![Public form](docs/screenshots/form.png)

### Integrations

Link items to records in other services: QuickBooks Online (customers, invoices, estimates and bills),
Paddle Billing (customers, subscriptions, transactions and products) and [Scope](https://graviton.tools) (proposals, their schedules and payment
milestones, contacts and invoices), with their status, amounts and balances as columns that stay in sync. Automations can
create and send invoices, cancel or pause subscriptions, add contacts and draft proposals to Scope, and act when an invoice is paid, a
subscription renews, a payment fails or a proposal is signed. Import a connection's records as a board, kept current. A connection can
be read-only, so Plugboard never changes anything in the service. Connect a Slack app and automations post messages to its
channels. Connect servers over SSH (a password or a private key, each host's key pinned) and automations run commands on them.

![QuickBooks invoices on a board](docs/screenshots/quickbooks.png)

<img src="docs/screenshots/quickbooks-automation.png" alt="Creating an invoice from an automation" width="415">

### Storage integrations

Connect Dropbox or Google Drive and an item can link a file there. Its folder, size, type and dates show as columns, and
renames and moves in the service follow it. The Files view shows these files beside the board's own, with thumbnails, and
its "Upload to…" button sends new files to a folder you choose in that service. Import a folder as a board, an item for each
file, kept current.

A Files column can keep its files in Dropbox or Google Drive rather than in Plugboard, in a folder you choose. Uploads go
straight there; files already in the column stay where they are. Plugboard never deletes anything in the service unless you
turn that on for the column. Public links never show these files.

![Dropbox files in a Files view](docs/screenshots/storage-files.png)

<img src="docs/screenshots/storage-column.png" alt="A Files column that keeps its files in Dropbox" width="780">

### Import and export

CSV and Excel in and out, whole boards from monday.com, boards from a connected service's records,
and PDFs of boards and notebooks.

![Import](docs/screenshots/import.png)

### API and webhooks

A REST API with keys, outgoing webhooks on item, comment and button events, and incoming webhooks
that create or update items, so other tools can work with your boards. n8n gets nodes of its own
([Plugboard-n8n](https://github.com/jdanna/Plugboard-n8n)): a Plugboard node for boards, items, subitems, comments and
files, and a trigger on signed webhooks.

### Theming

Light, dark or follow the device, with a color scheme for each: Plugboard's own, Quiet Day and Quiet Night, and ports of
popular editor themes (GitHub, Nord, Solarized, Tokyo Night and more). Make your own from any scheme: set the background,
surface, text, accent and status colors and the label colors, preview it on the whole app, and see warnings when contrast
is too low. Your choice is saved to your account, so every device you sign in on looks the same.

![Dark color schemes](docs/screenshots/themes.png)

<img src="docs/screenshots/theme-editor.png" alt="Making a color scheme" width="520">

### Roles

Owners run the server, admins manage a workspace, members edit and viewers read.

### Your data

A Docker volume (`plugboard-data`) holds the database and the settings. The uploaded files are in
[Garage](https://garagehq.deuxfleurs.fr), an S3-compatible file store in its own container, or in an S3-compatible
store of your choice. Nothing goes to a service that you did not connect.

The server backs itself up to storage that you add: S3-compatible storage (Amazon S3, Cloudflare R2, Backblaze B2,
MinIO) or a folder over SFTP. It writes a snapshot every night, keeps snapshots by day, week and month, and encrypts
them when you give a passphrase. From any snapshot, restore one board, one workspace (as a copy or in place) or the
whole server. [INSTALL.md](INSTALL.md) has the steps.

**Also:** any page as your home, your own sidebar order, private pages and folders, per-board and per-view access, trash,
invites, accounts made by an owner (no public sign-up), password reset by email, GitHub and Google sign-in, live updates.

## Develop

1. Run `scripts/dev.sh` to start the development stack (web app with hot reload at `http://localhost:5173`, Mailpit at
   `http://localhost:8025`).
2. Sign in as `dev@plugboard.local` with the password `plugboard-dev`.
3. Run the checks before you send a change: `npm ci`, `npm run typecheck`, `npm test`, and in `web/`: `npm ci`,
   `npm run typecheck`, `npm test`.

[ARCHITECTURE.md](ARCHITECTURE.md) describes the parts of the server and how they work together. [CLAUDE.md](CLAUDE.md)
describes the code and its rules. [CONTRIBUTING.md](CONTRIBUTING.md) describes how changes are taken in.

## License

Plugboard is free software under the [GNU Affero General Public License v3.0](LICENSE). You may use, change and
share it, also commercially. If you run a changed copy for other people over a network, you must offer them its source.

## Security

Report a security problem in private: [SECURITY.md](SECURITY.md). To hear of security fixes, select **Watch**,
**Custom**, then **Releases** and **Security alerts** on this repository.

## Trademarks

The name Plugboard and the Plugboard logo are not part of the license of the code. You may run this software under its
name. If you publish a changed copy, or run one as a service for other people, give it another name and logo. You may
say that it is based on Plugboard.

Plugboard is an independent project, not affiliated with, endorsed by or sponsored by monday.com Ltd., Notion Labs, Inc.,
Cloudflare, Inc., Intuit, Paddle, Scope, Slack Technologies, Dropbox, Inc. or Google LLC. monday.com, Notion, Cloudflare,
QuickBooks, Paddle, Scope, Slack, Dropbox and Google Drive are trademarks of their owners; they are named here only to
describe what Plugboard imports from, runs on, connects to and compares with.
