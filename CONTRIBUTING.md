# Contributing

Thanks for helping build open-source gym software. This guide covers licensing, the Contributor License Agreement, and what a pull request needs before it can be merged.

## License

Application code is licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`).

We commit to keeping the application open source under AGPL-3.0-only.

## Contributor License Agreement (CLA)

Before your first pull request can be merged, you sign our [Contributor License Agreement](CLA.md) once, by replying to the CLA check's comment on the pull request. Everyone whose GitHub account authored a commit in the pull request signs the same way. It covers all of your past and future contributions.

* **You keep the copyright** to your work. The CLA is a license grant, not a copyright assignment.
* It gives the maintainer a broad license to your contribution, including the right to offer the project under other licenses alongside the AGPL (for example, a commercial license for an organization that can't use the AGPL).
* **Every version published under AGPL-3.0-only stays available under it.**
* It includes a patent license, and you confirm that you have the right to contribute what you submit (including your employer's permission, if needed).

## Bugs and Feedback

* **Bugs:** open an issue with the bug report form. It asks for the version (on the admin's **System health** page, or from `/healthz`), how PlainGym is running, and steps to reproduce.
* **Feedback, ideas and questions:** start a thread in [Discussions](https://github.com/plaingym/plaingym/discussions).
* **Security problems:** report them privately, never in an issue or discussion ([`SECURITY.md`](SECURITY.md)).

## Branches and Pull Requests

* Changes land on `next` first. `main` moves only when the maintainer promotes a `next` commit to it, after every check passed on that commit. Fork the repository, branch from `next`, and open your pull request against `next`.
* Keep each pull request small and focused on one change.
* Pull requests are squash-merged, so the PR title becomes the commit message on `next`. Write it as a conventional commit (`feat: …`, `fix: …`).

## Before You Open a Pull Request

Every new commit uses `type(scope)!: subject` (scope and `!` are optional), following
[Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/).
Allowed types are `feat`, `fix`, `refactor`, `docs`, `chore`, `build`, `ci`, `test`,
`perf`, `style`, and `revert`. Use `!` or a `BREAKING CHANGE:` footer for an incompatible
change. Repo compliance checks only new commits, including squash and integration
commits, and rejects a leading UTF-8 byte-order mark, carriage returns, AI session trailers or attribution links. Existing migrations
are immutable; their journal may only append entries. See [versioning](docs/versioning.md)
for how these commits determine release versions and upgrade notes.

* Read [`AGENTS.md`](AGENTS.md). It holds the project's engineering rules (authorization, schema, billing safety, vendor modules, discipline-agnostic core) and applies to human and AI contributors alike.
* Set up a local checkout as described in [development](docs/development.md).
* Use conventional commit prefixes (`feat:`, `fix:`, `refactor:`, `docs:`, `chore:`) with a concise body, in commit messages and PR titles. Don't add AI session trailers or attribution links.
* Make sure strict type checking, lint, tests, and compliance pass: `pnpm verify` runs all four, with the tests your changes affect (`pnpm verify --full` runs every test). CI runs the full suite on your pull request.
  Verification generates inputs once and shares `test:run` and `compliance:run` with `pnpm test` and `pnpm compliance`; add test or compliance steps to those shared bodies.
* For deployment shell changes, run `node scripts/release/shellcheck.mjs` with Docker available. This uses the same digest-pinned ShellCheck 0.11.0 image as Image checks on both CPU architectures.
* Server modules that import each other in a loop may use those imports only once something is called, not while they load: depending on which module loads first, the value can be unset. `apps/server/test/import-loops.test.ts` fails on such a read and names the file, the import and the loop, though it can't follow every call (`scripts/import-loops.ts` says which). Read the value inside a function or getter, or move it to a module outside the loop.
* Start every new source file with an SPDX header: `// SPDX-License-Identifier: AGPL-3.0-only`.
* New dependencies must use a license on the allowlist in `AGENTS.md`. The CI license check blocks anything else.
* Workflows use only GitHub-owned actions and three others: `pnpm/action-setup`, `docker/setup-buildx-action` and `docker/build-push-action`. Pin each one to a full commit SHA, with its version in a comment. The repository's Actions settings enforce both, so a workflow that uses another action fails to start until a maintainer allows it.
* Every new member-facing route needs a cross-member access test (member A gets 403/404 on member B's data).
* Update the documentation your change affects in the same pull request: the pages in [`docs/`](docs/README.md), the root `README.md`, `deploy/README.md`, and the README next to the code you changed.
* **Never report security issues in public issues or pull requests.** See [`SECURITY.md`](SECURITY.md).

## Translations

The app's text lives in `locales/<language>/`, with English as the source. The Brazilian Portuguese was machine
translated and hasn't been reviewed: a better word or message is welcome as a pull request, under the CLA like any
other change. A new language is a folder, a glossary and one line in `locales/languages.json`, with no code changes.
[`locales/README.md`](locales/README.md) explains fixing a translation, adding a language and the checks they pass.

When you add or change an English message, or add an English file, add or change the same key or file in every
language marked `maintained` in `locales/languages.json`, following its `GLOSSARY.md`; the parity and completeness
tests fail otherwise. A language
that isn't maintained may lag: leave new keys out (they show in English), and change or remove only a key whose
English meaning you changed.

## Using AI Tools

AI-assisted contributions are welcome. You are responsible for what you submit, and the CLA applies exactly as it does to code you typed yourself: only submit changes you understand and have the right to contribute. Don't submit code copied from proprietary sources.

## Code of Conduct

Participation is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).
