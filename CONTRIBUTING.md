# Contributing

Thank you for your help. Plugboard takes pull requests in this repository.

## How a change gets in

This repository is generated from a larger private repository, which also holds the hosted service. A maintainer
applies each accepted pull request there by hand, and the next export brings it back here. So:

- Your commit can appear here again as a part of an export commit, with you as co-author.
- A file can change between an export and your pull request. Rebase on the latest `main` before you ask for a review.

## Before you send a change

1. Run `npm ci`, `npm run typecheck` and `npm test` in the repository root.
2. Run `npm ci`, `npm run typecheck` and `npm test` in `web/`.
3. Start the server with `scripts/dev.sh` and check the change in the browser.
4. Follow the rules in [CLAUDE.md](CLAUDE.md). The most important ones:
   - Never edit an existing database migration. Append a new one.
   - Keep the JSON shapes of the API (`shared-cases/openapi.json`).
   - Write comments and documentation in short, plain sentences.

## License

By sending a pull request, you agree that your change is published under the GNU Affero General Public License,
version 3, like the rest of Plugboard.
