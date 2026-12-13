# Contributing

Thank you for your help. Plugboard takes pull requests in this repository.

## How a change gets in

This repository is generated from a larger private repository, which also holds the hosted service. A maintainer
applies each accepted pull request there by hand, and the next export brings it back here. So:

- Your commit can appear here again as a part of an export commit, with you as co-author.
- A file can change between an export and your pull request. Rebase on the latest `main` before you ask for a review.
- GitHub runs the checks of `.github/workflows/ci.yml` on every pull request: the typechecks and the tests of `app/`
  and `web/`. A maintainer applies a pull request only after these checks pass.
- A pull request changes only files of this repository. A change under `.claude/` is not applied.

## Before you send a change

1. Run `npm ci`, `npm run typecheck` and `npm test` in the repository root.
2. Run `npm ci`, `npm run typecheck` and `npm test` in `web/`.
3. Start the server with `scripts/dev.sh` and check the change in the browser.
4. Follow the rules in [CLAUDE.md](CLAUDE.md). The most important ones:
   - Never edit an existing database migration. Append a new one.
   - Keep the JSON shapes of the API (`shared-cases/openapi.json`).
   - Write comments and documentation in short, plain sentences.

## Security problems

Do not send a security problem as a public issue or pull request. [SECURITY.md](SECURITY.md) has the private way.

## License of your change

By sending a pull request, you agree to these terms:

1. You wrote the change, or you have the right to send it under these terms.
2. You keep the copyright of your change.
3. Your change is published under the GNU Affero General Public License, version 3, like the rest of Plugboard.
4. You also give the maintainers of Plugboard a perpetual, worldwide, non-exclusive, royalty-free and irrevocable
   license to use, change, sublicense and distribute your change under other license terms. The maintainers need this
   license because the hosted service combines this code with code that is not public.
5. You give the same parties a license to the patent claims that you own and that your change needs.

The pull request template has a box for this agreement. A pull request without the agreement is not merged.

## The name

The license covers the code, not the name. A changed copy that you publish or run for others needs its own name and
logo ([README.md](README.md), "Trademarks").
