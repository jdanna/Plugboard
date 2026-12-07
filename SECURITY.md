# Security

## Report a vulnerability

Do not open a public issue or a public pull request for a security problem.

1. Open the **Security** tab of this repository.
2. Select **Report a vulnerability**.
3. Describe the problem, the version (the commit of `main` that you run) and the steps that show it.

Only the maintainers can read the report. You get an answer within 7 days.

## What happens next

1. The maintainers confirm the problem and write a fix.
2. The hosted service gets the fix first.
3. This repository gets the fix with the next export, as a release. The release notes start with **Security**.
4. A security advisory in this repository names the problem, the fixed release and the reporter (if you agree).

Please keep the details private until the advisory is public.

## Supported versions

Only the latest release of `main` gets security fixes. An older installation gets them by an update
([INSTALL.md](INSTALL.md), "Updating").

## In scope

- The server (`app/`), the web app (`web/`) and the Docker stack of this repository.
- The hosted service, when the problem is in code that this repository holds.

## Not in scope

- A problem that needs an owner account of the same server. An owner controls the whole server by design.
- A server that is installed against [INSTALL.md](INSTALL.md): no HTTPS, a public `/__setup/` path, default secrets.
- Reports from automatic scanners without steps that show a real effect.
